// Wi-Fi setup from a phone, like setting up a smart speaker.
//
// With no saved Wi-Fi (or when the saved one can't be reached, or after holding the BOOT
// button for 3 seconds), the robot opens its own Wi-Fi network "RoboSketch-Setup". Join it
// from a phone: a setup page opens by itself (or browse to http://192.168.4.1), pick your
// home Wi-Fi, type its password, and save. The robot remembers it and restarts.
#pragma once

#include <DNSServer.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WiFi.h>

#ifndef SETUP_AP_NAME
#define SETUP_AP_NAME "RoboSketch-Setup"
#endif
#ifndef SETUP_AP_PASSWORD
#define SETUP_AP_PASSWORD "robosketch"  // at least 8 characters; print it on the robot
#endif
#ifndef SETUP_BUTTON_PIN
#define SETUP_BUTTON_PIN 0  // BOOT button
#endif
#ifndef SERVER_URL
#define SERVER_URL "http://robosketch.local:8787"
#endif

struct RobotSettings {
  String ssid;
  String password;
  String server;  // e.g. http://192.168.1.20:8787 or http://my-mac.local:8787
};

static RobotSettings settings;

static void loadSettings() {
  Preferences prefs;
  prefs.begin("robosketch", true);
  settings.ssid = prefs.getString("ssid", "");
  settings.password = prefs.getString("pass", "");
  settings.server = prefs.getString("server", SERVER_URL);
  prefs.end();
#ifdef WIFI_SSID
  // Wi-Fi written in config.h is used until a phone saves another.
  if (!settings.ssid.length()) {
    settings.ssid = WIFI_SSID;
    settings.password = WIFI_PASSWORD;
  }
#endif
}

static void saveSettings(const RobotSettings &s) {
  Preferences prefs;
  prefs.begin("robosketch", false);
  prefs.putString("ssid", s.ssid);
  prefs.putString("pass", s.password);
  prefs.putString("server", s.server);
  prefs.end();
}

static void forgetWifi() {
  Preferences prefs;
  prefs.begin("robosketch", false);
  prefs.remove("ssid");
  prefs.remove("pass");
  prefs.end();
}

/** Connects with the saved Wi-Fi. */
static bool connectSaved(uint32_t timeoutMs) {
  if (WiFi.status() == WL_CONNECTED) return true;
  if (!settings.ssid.length()) return false;
  WiFi.mode(WIFI_STA);
  WiFi.setHostname("robosketch");
  WiFi.begin(settings.ssid.c_str(), settings.password.c_str());
  Serial.printf("Wi-Fi \"%s\"", settings.ssid.c_str());
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs) {
    delay(250);
    Serial.print('.');
  }
  bool ok = WiFi.status() == WL_CONNECTED;
  Serial.println(ok ? " connected " + WiFi.localIP().toString() : " not connected");
  if (ok) MDNS.begin("robosketch");
  return ok;
}

/** True while BOOT has been held for 3 s. */
static bool setupButtonHeld() {
  if (digitalRead(SETUP_BUTTON_PIN) != LOW) return false;
  uint32_t start = millis();
  while (digitalRead(SETUP_BUTTON_PIN) == LOW) {
    if (millis() - start > 3000) return true;
    delay(20);
  }
  return false;
}

/** Network names can contain anything: escape them before putting them in the page. */
static String htmlEscape(const String &s) {
  String out;
  for (char c : s) {
    if (c == '&') out += "&amp;";
    else if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '"') out += "&quot;";
    else if (c == '\'') out += "&#39;";
    else out += c;
  }
  return out;
}

static const char SETUP_STYLE[] =
    "<meta name=viewport content='width=device-width,initial-scale=1'>"
    "<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:24px auto;"
    "padding:0 16px;color:#222}h1{font-size:24px}label{display:block;margin:16px 0 6px;"
    "font-weight:600}input,select{width:100%;box-sizing:border-box;font-size:17px;"
    "padding:12px;border:1px solid #bbb;border-radius:10px}button{margin-top:24px;"
    "width:100%;font-size:18px;padding:14px;border:0;border-radius:12px;background:#3b6cff;"
    "color:#fff}small{color:#666}</style>";

/**
 * Runs the setup network and page until the phone saves settings (then restarts) or
 * `timeoutMs` passes with nobody connected (then returns, so a robot whose router was only
 * off for a while carries on by itself).
 */
static void runSetupPortal(uint32_t timeoutMs) {
  Serial.println("Wi-Fi setup: join \"" SETUP_AP_NAME "\" (password \"" SETUP_AP_PASSWORD
                 "\") from a phone.");
  WiFi.disconnect(true);
  WiFi.mode(WIFI_AP_STA);
  int found = WiFi.scanNetworks();
  String options;
  for (int i = 0; i < found; i++) {
    String name = WiFi.SSID(i);
    if (!name.length() || options.indexOf(">" + htmlEscape(name) + "<") >= 0) continue;
    options += "<option value=\"" + htmlEscape(name) + "\">" + htmlEscape(name) + "</option>";
  }
  WiFi.softAP(SETUP_AP_NAME, SETUP_AP_PASSWORD);
  IPAddress ip = WiFi.softAPIP();

  DNSServer dns;
  dns.start(53, "*", ip);  // every name leads here, so phones open the page by themselves
  WebServer web(80);
  bool saved = false;

  web.on("/", HTTP_GET, [&]() {
    String page = String("<!doctype html><html><head><title>RoboSketch setup</title>") +
                  SETUP_STYLE + "</head><body><h1>Set up RoboSketch</h1>" +
                  "<form method=post action=/save>" +
                  "<label>Wi-Fi network</label><select name=ssid>" + options +
                  "</select><small>Not listed? Type it here:</small>" +
                  "<input name=other placeholder='Network name'>" +
                  "<label>Wi-Fi password</label><input name=pass type=password>" +
                  "<label>Server</label><input name=server value=\"" +
                  htmlEscape(settings.server) + "\">" +
                  "<small>Leave as it is unless you were told otherwise.</small>" +
                  "<button>Save and connect</button></form></body></html>";
    web.send(200, "text/html", page);
  });
  web.on("/save", HTTP_POST, [&]() {
    RobotSettings next = settings;
    next.ssid = web.arg("other").length() ? web.arg("other") : web.arg("ssid");
    next.password = web.arg("pass");
    if (web.arg("server").length()) next.server = web.arg("server");
    if (!next.ssid.length()) {
      web.send(400, "text/html", String(SETUP_STYLE) + "<p>Pick a network. <a href=/>Back</a>");
      return;
    }
    saveSettings(next);
    web.send(200, "text/html",
             String(SETUP_STYLE) + "<h1>Saved!</h1><p>RoboSketch is connecting to " +
                 htmlEscape(next.ssid) +
                 ". You can close this page and rejoin your home Wi-Fi.</p>");
    saved = true;
  });
  // Phones probe odd addresses to find a sign-in page: send them all to the form.
  web.onNotFound([&]() {
    web.sendHeader("Location", "http://" + ip.toString() + "/");
    web.send(302, "text/plain", "");
  });
  web.begin();

  uint32_t lastClient = millis();
  while (!saved) {
    dns.processNextRequest();
    web.handleClient();
    if (WiFi.softAPgetStationNum() > 0) lastClient = millis();
    if (millis() - lastClient > timeoutMs) {
      Serial.println("Wi-Fi setup: nobody came, trying the saved Wi-Fi again.");
      break;
    }
    delay(2);
  }
  if (saved) {
    delay(1500);  // let the "Saved" page reach the phone
    ESP.restart();
  }
  web.stop();
  dns.stop();
  WiFi.softAPdisconnect(true);
  WiFi.mode(WIFI_STA);
}

/** Connects, falling back to phone setup whenever the saved Wi-Fi doesn't work. */
static void ensureWifi() {
  while (!connectSaved(20000)) runSetupPortal(5 * 60 * 1000);
}

static String resolvedServer;  // settings.server with a ".local" name looked up

/**
 * The server address with a ".local" name (a computer on the same Wi-Fi, e.g. a Mac) turned
 * into its IP address: the ESP32's web client can't look those names up by itself.
 */
static String serverBase() {
  if (resolvedServer.length()) return resolvedServer;
  String url = settings.server;
  while (url.endsWith("/")) url.remove(url.length() - 1);
  int hostStart = url.indexOf("://") + 3;
  int hostEnd = hostStart;
  while (hostEnd < (int)url.length() && url[hostEnd] != ':' && url[hostEnd] != '/') hostEnd++;
  String host = url.substring(hostStart, hostEnd);
  if (host.endsWith(".local")) {
    IPAddress ip = MDNS.queryHost(host.substring(0, host.length() - 6), 3000);
    if (ip == IPAddress()) {
      Serial.println("Can't find " + host + " on this Wi-Fi. Is the server's computer on?");
      return url;
    }
    url = url.substring(0, hostStart) + ip.toString() + url.substring(hostEnd);
    Serial.println(host + " is " + ip.toString());
  }
  resolvedServer = url;
  return url;
}

/** After a request fails: look the name up again next time (the computer's IP may change). */
static void forgetServerAddress() { resolvedServer = ""; }
