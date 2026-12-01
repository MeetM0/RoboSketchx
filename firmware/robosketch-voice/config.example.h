// Copy this file to config.h and fill it in. config.h is git-ignored: it holds your Wi-Fi
// password and the robot token.
#pragma once

// ---- Network ----------------------------------------------------------------------------
// Wi-Fi is set up from a phone: on first start the robot opens the Wi-Fi network
// "RoboSketch-Setup" (password below). Join it and pick your home Wi-Fi. Hold BOOT for 3 s
// to do it again. Uncomment these only to skip that while developing.
// #define WIFI_SSID "your-wifi"
// #define WIFI_PASSWORD "your-password"
#define SETUP_AP_PASSWORD "robosketch"

// The voice server. A Mac on the same Wi-Fi can be reached by its name: on the Mac, System
// Settings > General > Sharing shows it at the bottom (e.g. "My-MacBook.local"). The
// phone setup page can change this later. For a server on the internet, use https and set
// SERVER_CA below.
#define SERVER_URL "http://My-MacBook.local:8787"
// The same value as ROBOT_TOKEN on the server.
#define ROBOT_TOKEN "change-me"
// For an https SERVER_URL: the PEM certificate of the CA that signed the server's certificate.
// #define SERVER_CA "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n"

// ---- Microphone -------------------------------------------------------------------------
// 1 for an I2S MEMS mic such as the INMP441 (pins SCK, WS, SD), 0 for a PDM mic (CLK, DATA).
#define MIC_I2S_STD 1
#define MIC_SCK_PIN 41  // PDM: CLK
#define MIC_WS_PIN 42   // unused for PDM
#define MIC_SD_PIN 2    // PDM: DATA
// INMP441 samples are 24-bit in a 32-bit slot; shifting by 14 instead of 16 adds 12 dB of gain.
#define MIC_SHIFT 14

// ---- Speaker (I2S amplifier such as the MAX98357A) --------------------------------------
#define SPK_BCLK_PIN 21
#define SPK_LRC_PIN 47
#define SPK_DIN_PIN 14
// 0..256; 256 is full scale.
#define SPK_VOLUME 160

// ---- Plotter controller (GRBL) on a UART ------------------------------------------------
#define PLOTTER_RX_PIN 39
#define PLOTTER_TX_PIN 38
#define PLOTTER_BAUD 115200

// These are examples: check your board's pinout. On ESP32-S3 camera boards GPIO 4-13 and
// 15-18 usually go to the camera, 38-40 often to the SD card slot, 35-37 to the octal PSRAM,
// 19/20 to USB and 43/44 to the USB-serial chip. Avoid the strapping pins 0, 3, 45 and 46.
