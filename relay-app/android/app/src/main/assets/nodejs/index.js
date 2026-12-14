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

// Relay Chromium on a phone is Android's own System WebView, lent to the relay
// by the app over a loopback bridge. When the app has written that bridge into
// the config, the relay is told where it is and is allowed a browser; with no
// bridge (an older build, or a phone whose WebView will not start) it keeps
// reporting exactly what it can do without one.
const render = config.render && config.render.url && config.render.token ? config.render : null;

const env = {
  VEYRA_RELAY_CODE: config.code || "",
  VEYRA_RELAY_SECRET: config.secret || "",
  VEYRA_RELAY_SERVER: config.server || "https://veyraserver-xscy.onrender.com",
  VEYRA_DOWNLOAD_DIR: config.downloads || path.join(__dirname, "..", "Downloads"),
  // A phone cannot start a desktop browser as a child process. `auto` lets the
  // relay use the embedded bridge below when it exists, and find nothing when
  // it does not, rather than claiming a browser it cannot run.
  VEYRA_RELAY_BROWSER: render ? "auto" : "0",
  VEYRA_ANDROID_OPEN: "http://127.0.0.1:4788/api/open"
};

if (render) {
  env.VEYRA_RELAY_RENDER_URL = render.url;
  env.VEYRA_RELAY_RENDER_TOKEN = render.token;
}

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
