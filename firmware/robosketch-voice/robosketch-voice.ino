// RoboSketch voice firmware for an ESP32-S3 (Arduino core 3.x, PSRAM enabled).
//
// Listens all the time. When someone speaks, it records until they pause, posts the
// recording to the voice server (which turns it into text, checks it starts with the wake word
// "RoboSketch", asks the AI what to do and answers in speech), plays the spoken answer, and
// draws: it downloads the G-code and streams it to the GRBL plotter controller on a UART, one
// line per "ok". It keeps listening while it draws, so "stop" works mid-drawing.
//
// Wi-Fi is set up from a phone (see wifi_setup.h): no passwords in the code.
//
// Libraries: ArduinoJson 7 (Library Manager). Board settings: ESP32S3 Dev Module,
// PSRAM "OPI PSRAM" (8 MB boards), Flash Size 16MB.

#include <Arduino.h>
#include <ArduinoJson.h>
#include <ESP_I2S.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>

#include "config.h"
#include "wifi_setup.h"

// ---- Audio ------------------------------------------------------------------------------

static const uint32_t RATE = 16000;            // what the server expects and sends back
static const size_t FRAME = 320;               // 20 ms
static const size_t PRE_ROLL_FRAMES = 15;      // keep 300 ms from before speech started
static const size_t MAX_SECONDS = 10;
static const size_t MAX_SAMPLES = RATE * MAX_SECONDS;
static const int START_FRAMES = 3;             // 60 ms above the threshold starts a recording
static const int END_FRAMES = 40;              // 800 ms of quiet ends it
static const size_t MIN_SAMPLES = RATE * 4 / 10;  // shorter than 0.4 s is a noise, not speech
static const float MIN_LEVEL = 0.01f;          // never trigger below this, however quiet
static const float START_RATIO = 3.0f;         // speech is this much louder than the room
static const float END_RATIO = 2.0f;

I2SClass mic;
I2SClass speaker;

static int16_t *recording;  // PSRAM: 44-byte WAV header + MAX_SAMPLES samples
static int16_t preRoll[PRE_ROLL_FRAMES][FRAME];
static float noiseFloor = 0.005f;

// ---- Plotter ----------------------------------------------------------------------------

HardwareSerial &plotter = Serial1;
static volatile bool stopRequested = false;
static volatile bool plotting = false;
static char *nextJob = nullptr;  // G-code waiting to be drawn (PSRAM, null-terminated)
static portMUX_TYPE jobLock = portMUX_INITIALIZER_UNLOCKED;
static String penUpLine = "G0 Z5.00";
static String robotId;

// ---- Helpers ----------------------------------------------------------------------------

static bool beginRequest(HTTPClient &http, const String &path) {
  static WiFiClient plain;
#ifdef SERVER_CA
  static WiFiClientSecure secure;
  secure.setCACert(SERVER_CA);
  WiFiClient &client = settings.server.startsWith("https") ? secure : plain;
#else
  WiFiClient &client = plain;
#endif
  if (!http.begin(client, serverBase() + path)) return false;
  http.setConnectTimeout(5000);
  http.setTimeout(30000);
  http.addHeader("Authorization", "Bearer " ROBOT_TOKEN);
  http.addHeader("X-Robot-Id", robotId);
  return true;
}

/** Downloads a server file into PSRAM (null-terminated). Caller frees. */
static uint8_t *download(const String &path, size_t &size) {
  HTTPClient http;
  size = 0;
  if (!beginRequest(http, path)) return nullptr;
  uint8_t *body = nullptr;
  if (http.GET() == HTTP_CODE_OK) {
    int length = http.getSize();
    if (length > 0 && length < 8 * 1024 * 1024) {
      body = (uint8_t *)ps_malloc(length + 1);
      WiFiClient *stream = http.getStreamPtr();
      size_t got = 0;
      uint32_t last = millis();
      while (body && got < (size_t)length && millis() - last < 10000) {
        int n = stream->read(body + got, length - got);
        if (n > 0) {
          got += n;
          last = millis();
        } else {
          delay(2);
        }
      }
      if (body && got == (size_t)length) {
        body[length] = 0;
        size = length;
      } else {
        free(body);
        body = nullptr;
      }
    }
  }
  http.end();
  return body;
}

static void writeWavHeader(uint8_t *h, size_t samples) {
  uint32_t data = samples * 2;
  auto u32 = [&](int at, uint32_t v) { memcpy(h + at, &v, 4); };
  auto u16 = [&](int at, uint16_t v) { memcpy(h + at, &v, 2); };
  memcpy(h, "RIFF", 4);
  u32(4, 36 + data);
  memcpy(h + 8, "WAVEfmt ", 8);
  u32(16, 16);
  u16(20, 1);  // PCM
  u16(22, 1);  // mono
  u32(24, RATE);
  u32(28, RATE * 2);
  u16(32, 2);
  u16(34, 16);
  memcpy(h + 36, "data", 4);
  u32(40, data);
}

static float rms(const int16_t *s, size_t n) {
  double sum = 0;
  for (size_t i = 0; i < n; i++) sum += (double)s[i] * s[i];
  return sqrt(sum / n) / 32768.0;
}

/** One 20 ms frame from the microphone, as 16-bit samples. */
static void readFrame(int16_t *out) {
#if MIC_I2S_STD
  static int32_t raw[FRAME];
  size_t got = mic.readBytes((char *)raw, sizeof(raw)) / 4;
  for (size_t i = 0; i < FRAME; i++) {
    int32_t v = i < got ? raw[i] >> MIC_SHIFT : 0;
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
#else
  size_t got = mic.readBytes((char *)out, FRAME * 2) / 2;
  for (size_t i = got; i < FRAME; i++) out[i] = 0;
#endif
}

// ---- Speaking ---------------------------------------------------------------------------

/** Plays a 16-bit mono WAV (the server always sends 16 kHz). */
static void play(const uint8_t *wav, size_t size) {
  size_t at = 12;
  while (at + 8 <= size) {  // find the "data" chunk
    uint32_t len;
    memcpy(&len, wav + at + 4, 4);
    if (!memcmp(wav + at, "data", 4)) {
      const int16_t *samples = (const int16_t *)(wav + at + 8);
      size_t n = min((size_t)len, size - at - 8) / 2;
      static int16_t chunk[256];
      for (size_t i = 0; i < n; i += 256) {
        size_t k = min((size_t)256, n - i);
        for (size_t j = 0; j < k; j++) chunk[j] = (int32_t)samples[i + j] * SPK_VOLUME / 256;
        speaker.write((uint8_t *)chunk, k * 2);
      }
      memset(chunk, 0, sizeof(chunk));
      for (int i = 0; i < 8; i++) speaker.write((uint8_t *)chunk, sizeof(chunk));  // no pop
      return;
    }
    at += 8 + len + (len & 1);
  }
}

// ---- Drawing ----------------------------------------------------------------------------

/** Reads one reply line from the controller, or "" after `ms`. */
static String readReply(uint32_t ms) {
  static String line;
  uint32_t start = millis();
  while (millis() - start < ms) {
    while (plotter.available()) {
      char c = plotter.read();
      if (c == '\n') {
        String done = line;
        line = "";
        done.trim();
        if (done.length()) return done;
      } else if (c != '\r') {
        line += c;
      }
    }
    delay(1);
  }
  return "";
}

/** Same steps as the app's stop (lib/robot/stop.ts): hold, reset, unlock, pen up. */
static void stopPlotter() {
  plotter.write('!');
  delay(100);
  plotter.write(0x18);
  uint32_t start = millis();
  bool banner = false;
  while (!banner && millis() - start < 2000) banner = readReply(100).indexOf("Grbl") >= 0;
  plotter.print("$X\n");
  readReply(500);
  plotter.print(penUpLine + "\n");
  readReply(2000);
  Serial.println(banner ? "Stopped." : "Stopped (no reset banner).");
}

/** Streams G-code one line at a time, each after the controller's "ok". */
static void streamJob(char *gcode) {
  plotting = true;
  int sent = 0, errors = 0;
  char *rest = nullptr;
  for (char *line = strtok_r(gcode, "\n", &rest); line && !stopRequested;
       line = strtok_r(nullptr, "\n", &rest)) {
    char *comment = strchr(line, ';');
    if (comment) *comment = 0;
    String cmd(line);
    cmd.trim();
    if (!cmd.length()) continue;
    while (plotter.available()) plotter.read();
    plotter.print(cmd + "\n");
    sent++;
    for (;;) {
      String reply = readReply(200);
      if (stopRequested) break;
      if (reply == "ok") break;
      // Like the app (lib/robot/job.ts): an error or alarm stops the job and lifts the pen,
      // since the drawing would go on from the wrong place.
      if (reply.startsWith("error") || reply.startsWith("ALARM")) {
        Serial.printf("Line %d (%s): %s\n", sent, cmd.c_str(), reply.c_str());
        errors++;
        stopRequested = true;
        break;
      }
    }
  }
  Serial.printf("Drawing %s: %d lines, %d errors.\n", stopRequested ? "stopped" : "done", sent,
                errors);
  plotting = false;
}

/** Runs on the other core, so listening never waits for the plotter. */
static void plotterTask(void *) {
  for (;;) {
    if (stopRequested) {
      stopPlotter();
      stopRequested = false;
    }
    char *job = nullptr;
    portENTER_CRITICAL(&jobLock);
    job = nextJob;
    nextJob = nullptr;
    portEXIT_CRITICAL(&jobLock);
    if (job) {
      streamJob(job);
      free(job);
    } else {
      delay(20);
    }
  }
}

static void startDrawing(char *gcode) {
  if (plotting) stopRequested = true;  // a new drawing replaces the one in progress
  portENTER_CRITICAL(&jobLock);
  char *old = nextJob;
  nextJob = gcode;
  portEXIT_CRITICAL(&jobLock);
  free(old);
}

// ---- A conversation turn -------------------------------------------------------------------

static void sendTurn(size_t samples) {
  ensureWifi();
  writeWavHeader((uint8_t *)recording, samples);
  HTTPClient http;
  if (!beginRequest(http, "/v1/turn")) return;
  http.addHeader("Content-Type", "audio/wav");
  uint32_t t0 = millis();
  int code = http.POST((uint8_t *)recording, 44 + samples * 2);
  String body = http.getString();
  http.end();
  if (code != HTTP_CODE_OK) {
    Serial.printf("Server: %d %s\n", code, body.c_str());
    if (code < 0) forgetServerAddress();  // couldn't connect: maybe the computer's IP changed
    return;
  }
  JsonDocument doc;
  if (deserializeJson(doc, body)) return;
  if (doc["ignored"] | false) {
    Serial.printf("Heard \"%s\" (not for me: no wake word)\n", doc["heard"] | "");
    return;
  }
  Serial.printf("Heard \"%s\", replied \"%s\" (%lu ms)\n", doc["heard"] | "", doc["reply"] | "",
                millis() - t0);
  if (doc["penUp"].is<const char *>()) penUpLine = doc["penUp"].as<const char *>();
  if (doc["stop"] | false) stopRequested = true;  // first, so speaking doesn't delay it

  if (doc["draw"]["gcode"].is<const char *>()) {
    size_t size;
    char *gcode = (char *)download(doc["draw"]["gcode"].as<const char *>(), size);
    if (gcode) startDrawing(gcode);
  }
  if (doc["speech"].is<const char *>()) {
    size_t size;
    uint8_t *wav = download(doc["speech"].as<const char *>(), size);
    if (wav) {
      play(wav, size);
      free(wav);
    }
  }
}

// ---- Setup and the listening loop ------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  plotter.begin(PLOTTER_BAUD, SERIAL_8N1, PLOTTER_RX_PIN, PLOTTER_TX_PIN);
  recording = (int16_t *)ps_malloc(44 + MAX_SAMPLES * 2);
  if (!recording) {
    Serial.println("No PSRAM: enable it in the board settings.");
    for (;;) delay(1000);
  }

#if MIC_I2S_STD
  mic.setPins(MIC_SCK_PIN, MIC_WS_PIN, -1, MIC_SD_PIN);
  bool micOk = mic.begin(I2S_MODE_STD, RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO,
                         I2S_STD_SLOT_LEFT);
#else
  mic.setPinsPdmRx(MIC_SCK_PIN, MIC_SD_PIN);
  bool micOk = mic.begin(I2S_MODE_PDM_RX, RATE, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
#endif
  speaker.setPins(SPK_BCLK_PIN, SPK_LRC_PIN, SPK_DIN_PIN);
  bool speakerOk = speaker.begin(I2S_MODE_STD, RATE, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
  Serial.printf("Microphone %s, speaker %s\n", micOk ? "ok" : "FAILED", speakerOk ? "ok" : "FAILED");

  pinMode(SETUP_BUTTON_PIN, INPUT_PULLUP);
  loadSettings();
  ensureWifi();
  robotId = WiFi.macAddress();  // one conversation per robot
  xTaskCreatePinnedToCore(plotterTask, "plotter", 8192, nullptr, 2, nullptr, 0);
  Serial.println("Listening.");
}

void loop() {
  // Hold BOOT for 3 s to set up Wi-Fi again (a new home, a new router).
  if (setupButtonHeld()) {
    forgetWifi();
    loadSettings();
    runSetupPortal(5 * 60 * 1000);
    ensureWifi();
  }
  static int16_t frame[FRAME];
  static size_t preRollAt = 0;
  static int loud = 0;

  readFrame(frame);
  float level = rms(frame, FRAME);
  float start = max(MIN_LEVEL, noiseFloor * START_RATIO);
  memcpy(preRoll[preRollAt], frame, sizeof(frame));
  preRollAt = (preRollAt + 1) % PRE_ROLL_FRAMES;
  if (level < start) {
    loud = 0;
    noiseFloor = noiseFloor * 0.98f + level * 0.02f;  // follows the room, e.g. the motors
    return;
  }
  if (++loud < START_FRAMES) return;

  // Speech: the pre-roll, then frames until a pause or the time limit.
  int16_t *samples = recording + 22;  // after the 44-byte header
  size_t n = 0;
  for (size_t i = 0; i < PRE_ROLL_FRAMES; i++, n += FRAME)
    memcpy(samples + n, preRoll[(preRollAt + i) % PRE_ROLL_FRAMES], sizeof(frame));
  float end = max(MIN_LEVEL, noiseFloor * END_RATIO);
  int quiet = 0;
  while (n + FRAME <= MAX_SAMPLES && quiet < END_FRAMES) {
    readFrame(samples + n);
    quiet = rms(samples + n, FRAME) < end ? quiet + 1 : 0;
    n += FRAME;
  }
  loud = 0;
  if (n >= MIN_SAMPLES + PRE_ROLL_FRAMES * FRAME) {
    Serial.printf("Heard %.1f s, asking the server.\n", n / (float)RATE);
    sendTurn(n);
  }
  // Drop what the mic picked up while the robot was talking.
  for (int i = 0; i < 10; i++) readFrame(frame);
}
