# Talking to the robot

The robot listens, understands what you say, answers out loud, and draws when you ask it to.
"Draw a cat", "write happy birthday in cursive", "draw a rocket", "what can you draw?",
"stop".

## How it works

The ESP32-S3 on the robot can't run a language model: it has 8 MB of PSRAM, and even a small
model needs gigabytes. So the robot does the listening, speaking and drawing, and a small
server on your network (or in the cloud) does the thinking.

```
 Robot (ESP32-S3)                         Voice server (npm run voice-server)
 ────────────────                         ───────────────────────────────────
 mic → hears speech, records until
 you pause (energy detector)
        │  POST /v1/turn  (16 kHz WAV)
        └──────────────────────────────▶  1. speech → text      Groq Whisper (whisper-large-v3-turbo)
                                          2. text → decision     a small open model (default) or Claude:
                                               calculate      exact maths (open model)
                                               draw_picture   a built-in gallery picture
                                               draw_sketch    a simple line drawing it invents (SVG paths)
                                               write_text     text in one of the app's fonts
                                               stop_drawing
                                          3. drawing → G-code    the app's own lib/ code, safety-checked
                                          4. reply → speech      text-to-speech, 16 kHz WAV
        ┌──────────────────────────────  JSON: heard, reply, speech URL, drawing URL, stop
        ▼
 GET speech → plays it on the speaker
 GET G-code → streams it to the GRBL
 controller over UART, one line per "ok"
 keeps listening while it draws, so "stop" works mid-drawing
```

- **Two brains.** The default is a small open-source model (Llama 3.1 8B on Groq, or any model
  on your own computer with Ollama), tuned for kids: simple words, maths done exactly by a
  calculator tool, and child-safe rules. Claude (`BRAIN=claude`) is the bigger option for richer
  conversation and better invented drawings.
- **One model call per turn** (the Claude brain) keeps the answer quick: the model speaks and chooses an action in
  the same reply. The action's result (done, or why not) goes to the model with your next
  sentence. Only a failed action (for example a drawing that would leave the paper) gets an
  immediate second call, so the model can fix it or explain.
- **"Stop"** said on its own stops the robot at once, without asking the model. The robot then
  does what the app's Stop button does (`lib/robot/stop.ts`): feed hold, soft reset, unlock,
  pen up.
- **Memory**: each robot has its own conversation. It is forgotten after 5 minutes of quiet or
  30 turns.
- **Safety**: every drawing goes through the same G-code generator as the app and is checked
  against the plotter invariants that keep the machine safe (`lib/plot/validate.ts`: feeds,
  no rapid moves with the pen down, header and footer, everything inside the paper margins).
  Invented drawings are limited to 40 paths and text to 200 characters.
- The camera isn't used yet.

| Code | What it does |
| --- | --- |
| `server/index.ts` | HTTP server: routes, robot token, the "stop" fast path |
| `server/open-brain.ts` | The kids' brain: a small open model through any OpenAI-compatible chat API |
| `server/image-artist.ts` | Best drawings: an image AI paints a colouring page, the app's line-art tracer turns it into pen strokes |
| `server/claude-chat.ts` | Lets a Claude model be the artist, through the Anthropic SDK |
| `server/artist.ts` | Designs new drawings as SVG: strong models (Claude, Gemini) draw freely from a short template; smaller open models get guidance and two worked examples (`ARTIST_STYLE=free` or `guided` overrides). Checked, retried once if poor |
| `server/library.ts` | The drawing library: our own hand-picked drawings plus about 950 OpenMoji outline drawings, looked up by what a child asks for. An exact match of our own is drawn as it is; otherwise the artist is shown the closest ones to build on |
| `server/svg.ts` | Reads any SVG (paths, shapes, groups, transforms) into pen strokes; filled shapes hide what's behind |
| `server/calculate.ts` | Exact arithmetic for the calculator tool (a small parser, never `eval`) |
| `server/brain.ts` | The Claude brain: system prompt, tools, history |
| `server/actions.ts` | The tools: picture, sketch or text → checked G-code |
| `server/speech.ts` | Speech to text and text to speech (any OpenAI-compatible API) |
| `server/audio.ts` | WAV reading and writing, resampling to 16 kHz |
| `server/simulator.html` | The virtual robot page, served at `/robot` |
| `server/wake.ts` | The "RoboSketch" wake word check |
| `firmware/robosketch-voice/` | The ESP32-S3 firmware (Arduino) |
| `tests/voice.test.ts` | Tests with a fake Claude and fake speech services, so no keys are needed |

## Running the server

### The easy way: a settings file

Copy `.env.example` to `.env` (git-ignored, so keys stay out of the repository), fill it in,
and start the server. It reads `.env` every time, so there's nothing to re-type:

```sh
cp .env.example .env
npm run voice-server
```

Anything already set with `export` in the terminal wins over `.env`. The sections below show
the same settings as `export` lines.

### Cheapest: one Groq key does everything but the voice

Groq runs Whisper (speech to text) and the open model, both with `GROQ_API_KEY`. The spoken
reply uses OpenAI's text to speech. Keep keys in environment variables, never in the
repository.

```sh
export GROQ_API_KEY=...
export OPENAI_API_KEY=...
export ROBOT_TOKEN=$(openssl rand -hex 16)
npm run voice-server
```

### Free thinking: a model on your own computer with Ollama

Install Ollama from ollama.com, then:

```sh
ollama pull qwen2.5:3b
export LLM_URL=http://localhost:11434/v1/chat/completions
export LLM_MODEL=qwen2.5:3b
export GROQ_API_KEY=...
export OPENAI_API_KEY=...
export ROBOT_TOKEN=$(openssl rand -hex 16)
npm run voice-server
```

`qwen2.5:3b` (about 2 GB) runs on most laptops; `llama3.2:3b` also works, and `qwen2.5:7b` is
smarter if your computer has 8 GB or more of free memory. The model has to support tool
calling.

### Claude

```sh
export BRAIN=claude
export ANTHROPIC_API_KEY=...
```

Try it without the robot, typing instead of talking:

```sh
curl -s http://localhost:8787/v1/text -H "Authorization: Bearer $ROBOT_TOKEN" -H "Content-Type: application/json" -d '{"text":"draw a cat"}'
```

The answer has the reply text, plus links to the reply audio and the G-code, which you can
fetch the same way:

```sh
curl -s http://localhost:8787/v1/files/<id> -H "Authorization: Bearer $ROBOT_TOKEN" -o reply.wav
```

Or send a recording (16-bit WAV; any sample rate):

```sh
curl -s http://localhost:8787/v1/turn -H "Authorization: Bearer $ROBOT_TOKEN" -H "Content-Type: audio/wav" --data-binary @hello.wav
```

### Settings (environment variables)

| Variable | Default | |
| --- | --- | --- |
| `ROBOT_TOKEN` | (required) | Shared secret the robot sends; set the same in the firmware |
| `PORT` | `8787` | |
| `BRAIN` | `open` | `open` for the small open model, `claude` for Claude |
| `LLM_URL` | Groq's `/openai/v1/chat/completions` | Any OpenAI-compatible chat endpoint (Ollama, LM Studio, vLLM ...) |
| `LLM_MODEL` | `llama-3.1-8b-instant` | Must support tool calling. Providers retire models often: if it's gone, the server lists the ones you can use when it starts |
| `LLM_API_KEY` | `GROQ_API_KEY` | Not needed for Ollama |
| `ARTIST_MODEL` | `claude-haiku-5-5` if `ANTHROPIC_API_KEY` is set; else `gemini-3.5-flash-lite` if `GEMINI_API_KEY` is set; else `openai/gpt-oss-120b` on Groq |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | (unset), `gemini-3.5-flash-lite` | Gemini's free tier draws well; set the model if Google renames it | Designs new drawings; a bigger model draws better (used only for drawings). A `claude-…` model (e.g. `claude-haiku-5-5`, about $0.002 a drawing) uses Anthropic's API and needs `ANTHROPIC_API_KEY` |
| `LIBRARY` | `own` | The drawing library: `own` draws our own drawings as they are and shows the artist related ones; `all` also draws OpenMoji's as they are (free, instant, no AI); `examples` only shows them to the artist; `off` |
| `IMAGE_API_KEY` | (unset) | Turns on the image artist: an image AI paints a colouring page, RoboSketch traces it. The best drawings; a small cost per new drawing |
| `IMAGE_URL` | OpenAI's `/v1/images/generations` | Any OpenAI-style image endpoint, e.g. Together AI |
| `IMAGE_MODEL` | `gpt-image-1-mini` | e.g. `black-forest-labs/FLUX.1-schnell` on Together AI |
| `IMAGE_SIZE`, `IMAGE_PROMPT` | `1024x1024`, a colouring-page prompt | `{subject}` in the prompt is replaced by what to draw |
| `ARTIST_URL`, `ARTIST_API_KEY` | `LLM_URL`, `LLM_API_KEY` | To use another provider for drawings |
| `ANTHROPIC_API_KEY` | (for `BRAIN=claude`) | |
| `CLAUDE_MODEL` | `claude-opus-5-5` | `claude-haiku-5-5` is much cheaper and quicker, with simpler drawings |
| `CLAUDE_EFFORT` | `low` | `low` keeps spoken answers fast; `medium` or `high` for more careful drawings |
| `GROQ_API_KEY` or `STT_API_KEY` | (required) | |
| `STT_URL` | Groq's `/openai/v1/audio/transcriptions` | Any OpenAI-compatible transcription endpoint |
| `STT_MODEL` | `whisper-large-v3-turbo` | |
| `STT_LANGUAGE` | `en` | The children's language; `auto` lets Whisper guess (often wrong on short phrases) |
| `STT_PROMPT` | example sentences with "RoboSketch" | Words to expect; teaches Whisper the robot's name |
| `TTS_ENGINE` | `say` on a Mac with no speech key, else `api` | `say` is the free voice built into macOS; `api` an online speech API |
| `OPENAI_API_KEY` or `TTS_API_KEY` | (for `api`) | |
| `TTS_URL` | OpenAI's `/v1/audio/speech` | Any OpenAI-compatible speech endpoint that can return WAV |
| `TTS_MODEL` | `gpt-4o-mini-tts` | |
| `TTS_VOICE` | `Samantha` (`say`), `alloy` (`api`) | On a Mac, `say -v '?'` lists the voices |

### The virtual robot (no hardware needed)

With the server running, open **http://localhost:8787/robot** in Chrome or Safari on the same
computer. The page is the robot: it uses the computer's microphone and speakers, the same voice
detector and server calls as the firmware, and draws each drawing on paper on screen, pen-up
moves dotted. Enter the robot token under **Settings**, click **Start listening**, and say
"RoboSketch, draw a cat". You can also type, without the wake word.

### Words in, G-code out (for plotting scripts)

From the command line, using the same `.env` settings:

```sh
npm run draw -- "an astronaut"
```

It writes `drawings/an-astronaut--<model>.gcode` (A4, 10 mm margin, safety-checked) and an `.svg`
preview. Or from a running server, for a script on another machine:

```sh
curl -s http://localhost:8787/v1/draw -H "Authorization: Bearer $ROBOT_TOKEN" -d '{"subject":"an astronaut"}' -o astronaut.gcode
```

A text model designs the drawing as shapes (lines and curves in a 100 × 100 box); our code
writes the G-code. Models aren't asked for G-code directly: it is 5–10 times longer for the same
picture, so slower and dearer, with more mistakes (points off the paper, missing pen lifts), and
the drawing is no better. How good the drawing is depends on the model, not the format.

### Comparing models

```sh
npm run compare -- "a dinosaur"
```

Draws the subject with every model you have a key for, at once (Claude Haiku, Sonnet and Opus
5.5; Gemini Flash-Lite and Flash; gpt-oss-120b on Groq; OpenAI models listed in
`OPENAI_MODELS`), and writes `drawings/compare/<subject>/index.html` showing the robot's strokes
side by side. `COMPARE_MODELS=claude:claude-opus-5-5,gemini:gemini-3.5-flash,openai:<model>`
picks the lineup.

Each model draws twice, with and without the drawing library's related drawings, to show what
the library adds (`COMPARE_LIBRARY=on` or `off` for one only). Use a subject the library
doesn't have exactly, like "a dinosaur wearing a party hat".

### The drawing library

`server/library/own.json` holds our own hand-picked drawings (SVG in a 100 x 100 box, with a
name and other words for it). Add the best drawings from `npm run compare` there: when a child
asks for exactly that, the robot draws it straight away, with no AI.

`server/library/openmoji.json` is built from [OpenMoji](https://openmoji.org)'s black outline
emoji (animals, food, vehicles, places, toys, faces; weapons, alcohol and the like left out):

```sh
npm pack openmoji@17.0.0 && tar xzf openmoji-17.0.0.tgz
npm run build-library -- package
```

All emojis designed by [OpenMoji](https://openmoji.org/) – the open-source emoji and icon
project. License: [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). The library
file is shared under the same licence; the app should show this credit too (e.g. in About).

### The wake word

Spoken turns must start with **"RoboSketch"** ("RoboSketch, draw a cat", "Hey RoboSketch, what
is 7 times 8?"). Speech-to-text spells it many ways ("Robo sketch", "robot sketch"), so the
server compares loosely. Anything else is answered with `"ignored": true` and the robot keeps
listening. After the robot answers, the next 20 seconds need no wake word, so a conversation
flows. "Stop" always works, with or without it. Typed turns (`/v1/text`) skip the check.

For now the robot sends everything it hears to the server, which decides; recognising the
name on the robot itself (so nothing leaves it until it's called) is the next step.

### Softer voices for kids

- **Mac Premium voices** (free): System Settings → Accessibility → Spoken Content → System Voice
  → Manage Voices, download e.g. **Zoe (Premium)**, then `export TTS_VOICE="Zoe (Premium)"`.
- **Kokoro** (free, open source, runs on your computer, the most natural): start its
  OpenAI-compatible server with Docker, then point the voice settings at it:

```sh
docker run -d -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
export TTS_ENGINE=api
export TTS_URL=http://localhost:8880/v1/audio/speech
export TTS_MODEL=kokoro
export TTS_VOICE=af_heart
```

If text-to-speech fails, the turn still works: the robot gets the reply text with no audio.

## Setting up the robot

1. Wire an I2S microphone (INMP441, or a PDM mic), an I2S amplifier (MAX98357A) with a speaker,
   and the plotter's GRBL controller (its RX/TX to two free GPIOs, common ground; a 5 V
   controller's TX needs a level shifter or divider to the ESP32's 3.3 V RX).
2. In the Arduino IDE: install the **esp32** boards package (version 3.x) and the
   **ArduinoJson** library (version 7).
3. Copy `firmware/robosketch-voice/config.example.h` to `config.h` (git-ignored). Set
   `ROBOT_TOKEN` (the same as the server's), `SERVER_URL` and your pins. For a Mac server, use
   its local name, shown at the bottom of System Settings → General → Sharing (e.g.
   `http://My-MacBook.local:8787`): it keeps working when the Mac's IP address changes. The
   example pins are a guess: check your board's pinout, especially on camera boards.
4. Board: **ESP32S3 Dev Module**, PSRAM **OPI PSRAM**, Flash Size **16MB**. Upload, then open
   the Serial Monitor at 115200 to watch what it hears and says.

### Connecting it to Wi-Fi (from a phone)

1. On first start the robot opens its own Wi-Fi network, **RoboSketch-Setup** (password
   `robosketch`, set by `SETUP_AP_PASSWORD`).
2. Join it from a phone. A setup page opens by itself; if it doesn't, browse to
   `http://192.168.4.1`.
3. Pick your home Wi-Fi (2.4 GHz), type its password, tap **Save and connect**. The robot
   remembers it and restarts.

It opens the setup network again whenever the saved Wi-Fi can't be reached (and gives up after
5 minutes with nobody joining, to retry the saved one). Hold **BOOT** for 3 seconds to set up a
new Wi-Fi.

The robot sends the server's token over the network. On your own Wi-Fi plain `http` is fine;
for a server on the internet, put it behind `https` and set `SERVER_CA` in `config.h`.

## Not verified yet

- The firmware hasn't been compiled or run on a board: the Arduino and Espressif download hosts
  were blocked where it was written. Expect a round of fixes on first build, mostly pins and
  microphone gain (`MIC_SHIFT`).
- Small models are much less reliable than Claude: they sometimes skip a tool, ignore a rule,
  or invent poor drawings (they do best with the built-in pictures). Maths answers are exact
  only when the model uses the calculator, which the prompt insists on. The kid-safety rules are
  instructions to the model, not a filter: test it with your kids' kind of questions, and an
  adult should be around.
- The Groq and OpenAI endpoints and model names come from their public APIs as last known, not
  from a live call. All are settable with the variables above.
- The server tests use a fake Claude; a real conversation needs the keys above.
