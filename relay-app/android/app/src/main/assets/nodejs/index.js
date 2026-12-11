"use strict";

// The relay on a phone. The script beside this file is the same one the desktop
// app runs, copied in at build time, so there is one relay to fix rather than
// two. All this does is tell it where it is and what it may use.

const fs = require("fs");
const path = require("path");

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

const config = readConfig();

const env = {
  VEYRA_RELAY_CODE: config.code || "",
  VEYRA_RELAY_SECRET: config.secret || "",
  VEYRA_RELAY_SERVER: config.server || "https://veyraserver-xscy.onrender.com",
  VEYRA_DOWNLOAD_DIR: config.downloads || path.join(__dirname, "..", "Downloads"),
  // A phone has no desktop browser to drive and no way to start a process, so
  // the relay reports only what it can actually do: take a download, open a
  // file, hand a file to another app.
  VEYRA_RELAY_BROWSER: "0",
  VEYRA_ANDROID_OPEN: "http://127.0.0.1:4788/api/open"
};

for (const [key, value] of Object.entries(env)) {
  process.env[key] = value;
}

// The desktop relay supervises itself: it downloads a newer script and starts
// it as a child process. Android cannot start a process from app storage, so
// this runs the worker in place. Updates arrive with the app instead, and the
// service installs the new script on first launch after an update.
process.env.VEYRA_RELAY_WORKER = "1";
// Loaded rather than run, so it has to be told that it is the entry point.
process.env.VEYRA_RELAY_EMBED = "1";

fs.mkdirSync(env.VEYRA_DOWNLOAD_DIR, { recursive: true });

require("./relay.js");
