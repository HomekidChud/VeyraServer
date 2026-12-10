"use strict";

/**
 * Veyra Relay — the desktop app.
 *
 * The relay used to be a console program: one window of scrolling text, no way
 * to see whether it was working, no way to keep it running without leaving the
 * terminal open, and nothing to do with the files it fetched. This is the same
 * relay with a home. It starts with Windows, lives in the tray, shows what it is
 * doing, and hands back the things it downloaded so they can be opened.
 *
 * The relay itself is not reimplemented here. The app copies the relay script
 * out of its own resources into the user's data folder and runs it as a child
 * process, so the relay keeps updating itself the way it always has, without
 * writing into the installed app.
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage, session, Notification, dialog } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");

const APP_NAME = "Veyra";
const DEFAULT_SERVER = "https://veyraserver-xscy.onrender.com";
const WEB_APP = "https://homekidchud.github.io/VeyraBrowser/web/browse";
const MAX_LOG_LINES = 800;
// Where a new build of this app comes from. The release keeps one tag and one
// file name, so "the newest Veyra" is a fixed address instead of a page of
// versioned downloads.
const UPDATE_REPO = "HomekidChud/VeyraServer";
const UPDATE_TAG = "relay-app-latest";
const UPDATE_ASSET = "Veyra-Setup.exe";
const UPDATE_MANIFEST = "latest.json";
const UPDATE_BASE = process.env.VEYRA_UPDATE_BASE || `https://github.com/${UPDATE_REPO}/releases/download/${UPDATE_TAG}`;

let mainWindow = null;
let tray = null;
let quitting = false;
let relay = null;          // the child process, when running
let relayStartedAt = 0;
let lastExit = null;

// ── settings ────────────────────────────────────────────────────────────────
// Everything the app needs to come back the same after a restart lives in one
// JSON file: no registry, no database, and a user can read or delete it.
const defaultConfig = {
  code: "",
  secret: "",
  server: DEFAULT_SERVER,
  startWithWindows: true,
  startHidden: true,
  browserWindow: false,      // show the relay's browser window while it works
  saveDownloads: true,
  browserPath: ""            // Chrome/Edge/Chromium used for challenged pages
};

function configPath() { return path.join(app.getPath("userData"), "config.json"); }

function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    return { ...defaultConfig, ...parsed };
  } catch {
    return { ...defaultConfig };
  }
}

function writeConfig(next) {
  const merged = { ...readConfig(), ...next };
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2));
  } catch (error) {
    log(`!   could not save settings: ${error.message}`);
  }
  return merged;
}

// ── state broadcast ─────────────────────────────────────────────────────────
const state = {
  config: defaultConfig,
  running: false,
  ready: false,
  tunnel: "closed",
  paired: false,
  waitingForSession: false,
  jobs: 0,
  renders: 0,
  drops: 0,
  recoveries: 0,
  bytes: 0,
  lastJob: "",
  lastJobAt: 0,
  startedAt: 0,
  link: "",
  browser: { found: "", path: "", configured: false },
  logs: [],
  downloads: [],
  machines: [],
  // The app updates itself: a build that has to be found and downloaded by hand
  // is a build most people never take, and the relay only works as well as the
  // version running on the visitor's computer.
  update: { version: "", available: false, downloading: false, progress: 0, ready: false, error: "", checkedAt: 0, notes: "", installing: false }
};

// The log is also written beside the settings: a relay problem is usually
// reported after the fact, and a window that was closed cannot be asked.
function logFile(line) {
  try {
    const target = path.join(app.getPath("userData"), "relay-app.log");
    fs.appendFileSync(target, `${new Date().toISOString()}  ${line}\n`);
  } catch {}
}

function push(kind, line) {
  logFile(line);
  const entry = { at: Date.now(), kind, line };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_LINES) state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
  mainWindow?.webContents.send("relay:log", entry);
}

function log(line) {
  const kind = /^\s*!/.test(line) ? "warn" : /^\s*✓/.test(line) ? "good" : "info";
  push(kind, line);
}

function broadcast() {
  const payload = { ...state, logs: undefined, downloads: undefined };
  mainWindow?.webContents.send("relay:state", payload);
  updateTray();
}

// ── the browser the relay drives ───────────────────────────────────────────
// A page behind a security check is solved in a real browser, and the browser
// has to be one on this computer: the relay cannot ask Veyra's hosted browser to
// prove it is this connection. Chrome and Edge are both found without asking.
function browserCandidates() {
  const list = [];
  if (process.env.VEYRA_RELAY_CHROME) list.push(process.env.VEYRA_RELAY_CHROME);
  if (process.platform === "win32") {
    for (const root of [process.env["PROGRAMFILES"], process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      list.push(
        path.join(root, "Google/Chrome/Application/chrome.exe"),
        path.join(root, "Microsoft/Edge/Application/msedge.exe"),
        path.join(root, "Chromium/Application/chrome.exe")
      );
    }
  } else if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    list.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge");
  }
  return list;
}

function detectBrowser(config) {
  const candidates = [config?.browserPath, ...browserCandidates()].filter(Boolean);
  const found = candidates.find(candidate => { try { return fs.existsSync(candidate); } catch { return false; } }) || "";
  state.browser = { found, path: found, configured: Boolean(config?.browserPath) };
  return found;
}

// ── the relay child process ────────────────────────────────────────────────
// The script is copied out of the app into user data on every version change:
// the relay replaces its own file when Veyra publishes a new one, and it cannot
// do that inside an installed application folder.
function relayScriptPath() {
  const target = path.join(app.getPath("userData"), "relay", "veyra-relay.js");
  const candidates = [
    path.join(process.resourcesPath || "", "relay", "veyra-relay.js"),
    path.join(__dirname, "..", "..", "relay", "veyra-relay.js")
  ];
  const source = candidates.find(candidate => candidate && fs.existsSync(candidate));
  if (source) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const fresh = fs.readFileSync(source);
      const existing = fs.existsSync(target) ? fs.readFileSync(target) : null;
      // Only overwrite when the shipped copy differs: a relay that updated
      // itself to a newer script must not be rolled back on every launch.
      if (!existing || existing.length !== fresh.length) fs.writeFileSync(target, fresh);
    } catch (error) {
      log(`!   could not prepare the relay script: ${error.message}`);
    }
  }
  return target;
}

function relayArgs(config) {
  const args = ["--code", config.code, "--secret", config.secret, "--server", config.server || DEFAULT_SERVER];
  if (config.browserWindow) args.push("--browser-window", "1");
  return args;
}

function parseLine(line) {
  const text = String(line || "").replace(/\u001b\[[0-9;]*m/g, "");
  const stamp = text.match(/^\s*\d{1,2}:\d{2}:\d{2}\s*(?:AM|PM)?\s*(.*)$/i);
  const body = stamp ? stamp[1] : text;
  if (/tunnel open/i.test(body)) { state.tunnel = "open"; state.paired = true; broadcast(); }
  else if (/tunnel closed after (\d+)s/i.test(body)) {
    state.drops += 1;
    state.tunnel = "closed";
    broadcast();
  }
  else if (/ready — sites that refused Veyra/i.test(body)) { state.ready = true; broadcast(); }
  else if (/no live session behind this code/i.test(body)) { state.waitingForSession = true; broadcast(); }
  else if (/a session picked this relay up again/i.test(body)) { state.waitingForSession = false; broadcast(); }
  else if (/^→\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(kB|MB)\s+(\d+)\s+ms/i.test(body)) {
    const m = body.match(/^→\s+(\d+)\s+(\S+)\s+([\d.]+)\s+(kB|MB)\s+(\d+)\s+ms/i);
    state.jobs += 1;
    state.bytes += Math.round(Number(m[3]) * (m[4] === "MB" ? 1024 * 1024 : 1024));
    state.lastJob = `${m[1]} · ${m[2]} · ${m[3]} ${m[4]} · ${m[5]} ms`;
    state.lastJobAt = Date.now();
    broadcast();
  }
  else if (/✓\s+rendered/i.test(body)) { state.renders += 1; broadcast(); }
  else if (/dropped \d+ stale clearance/i.test(body)) { state.recoveries += 1; broadcast(); }
  else if (/✓\s+.*loaded (after dropping|in a clean browser profile)/i.test(body)) { state.recoveries += 1; broadcast(); }
  else if (/sites that refused Veyra will now come through/i.test(body)) { state.paired = true; broadcast(); }
  const link = body.match(/https?:\/\/\S+relay#code=\S+/);
  if (link) { state.link = link[0]; broadcast(); }
}

function startRelay() {
  if (relay) return { ok: true, already: true };
  const config = readConfig();
  if (!config.code || !config.secret) {
    return { ok: false, error: "Paste the command from Veyra first — it carries the code and secret this computer pairs with." };
  }
  const script = relayScriptPath();
  if (!fs.existsSync(script)) {
    return { ok: false, error: "The relay script is missing from this install. Reinstall Veyra." };
  }
  // ELECTRON_RUN_AS_NODE turns the app's own binary into the Node runtime that
  // runs the relay, so a machine with Veyra installed needs no second install.
  const browser = detectBrowser(config);
  relay = spawn(process.execPath, [script, ...relayArgs(config)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...(browser ? { VEYRA_RELAY_CHROME: browser } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  relayStartedAt = Date.now();
  state.running = true;
  state.startedAt = relayStartedAt;
  state.waitingForSession = false;
  broadcast();

  const onData = buffer => {
    for (const line of String(buffer).split(/\r?\n/)) {
      if (!line.trim()) continue;
      log(line);
      parseLine(line);
    }
  };
  relay.stdout.on("data", onData);
  relay.stderr.on("data", onData);
  relay.on("exit", (code, signal) => {
    const ran = Date.now() - relayStartedAt;
    relay = null;
    state.running = false;
    state.tunnel = "closed";
    lastExit = { code, signal, ran, at: Date.now() };
    log(`!   the relay stopped${code != null ? ` (exit ${code})` : ""} after ${Math.round(ran / 1000)}s`);
    broadcast();
    // A relay is meant to keep running. Unless the visitor stopped it, bring it
    // back — a crash at three in the morning should not mean a dead relay until
    // someone notices.
    if (!quitting && readConfig().startWithWindows && ran > 5000) {
      setTimeout(() => { if (!relay && !quitting) startRelay(); }, 4000);
    }
  });
  if (Notification.isSupported()) {
    // One notification per start, not per event: a relay that reconnects every
    // half minute must not become a notification machine.
    new Notification({ title: "Veyra Relay is running", body: "Pages that refuse Veyra now come through this computer." }).show();
  }
  return { ok: true };
}

function stopRelay() {
  if (!relay) return { ok: true };
  const child = relay;
  relay = null;
  state.running = false;
  state.tunnel = "closed";
  broadcast();
  try { child.kill(); } catch {}
  return { ok: true };
}

// ── downloads ──────────────────────────────────────────────────────────────
// Anything the app's session downloads — a file opened from a relayed page, a
// game the visitor saved — lands in a Veyra folder and shows up in the window,
// so "download it through Veyra" ends with a file the visitor can open.
// A relay claims it can render before it has rendered anything, so a machine
// whose browser cannot start answers every page with an instant failure — and
// when two computers share one relay code, it answers for the good one. This
// launches the chosen browser for real and says what happened, so "it does not
// work" becomes a sentence the visitor can act on.
function testBrowser() {
  const config = readConfig();
  const binary = detectBrowser(config);
  if (!binary) return Promise.resolve({ ok: false, error: "No Chrome, Edge or Chromium was found on this computer." });
  return new Promise(resolve => {
    const started = Date.now();
    let output = "";
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(result);
    };
    const child = spawn(binary, [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--user-data-dir=" + path.join(app.getPath("userData"), "browser-test"),
      "--dump-dom",
      "https://example.com/"
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => finish({ ok: false, error: "The browser did not open a page within 25 seconds." }), 25000);
    child.stdout.on("data", chunk => { output += chunk.toString(); });
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    child.on("error", error => finish({ ok: false, error: `The browser could not be started: ${error.message}` }));
    child.on("exit", () => {
      const ms = Date.now() - started;
      const passed = /Example Domain/i.test(output);
      if (passed) log(`✓   browser test passed in ${(ms / 1000).toFixed(1)}s (${path.basename(binary)})`);
      else log(`!   browser test failed — ${path.basename(binary)} did not load a page`);
      const answer = passed ? { ok: true, ms, browser: binary } : { ok: false, error: "The browser started but could not load a page. Try another browser in Settings.", browser: binary };
      reportBrowserTest(answer);
      finish(answer);
    });
  });
}

// A relay only finds out its browser cannot render when a page needs one, and
// with two computers on one code the failing page may be the other machine's.
// Sending the result up means the status page can name the computer instead of
// leaving the visitor with "every page fails".
function reportBrowserTest(result) {
  const config = readConfig();
  if (!config.code || !config.secret) return;
  const body = JSON.stringify({
    id: os.hostname(),
    ok: !!result.ok,
    ms: Number(result.ms) || 0,
    error: result.error || "",
    browser: result.browser ? path.basename(result.browser) : ""
  });
  fetch(`${String(config.server || DEFAULT_SERVER).replace(/\/+$/, "")}/api/relay/browser-test?code=${encodeURIComponent(config.code)}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-veyra-relay-secret": config.secret },
    body
  }).then(response => {
    if (response.ok) log(`↑   told Veyra this computer's browser ${result.ok ? "works" : "cannot render"}`);
  }).catch(() => {});
}

function downloadsDir() {
  const dir = path.join(app.getPath("downloads"), "Veyra");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

// ── downloads this computer does the work for ──────────────────────────────
// A file Veyra cannot reach is one this computer can: the same connection that
// carries pages also fetches the file, and it is saved where the app can show
// it, open it, and hand it on.
let lastDownloadTick = 0;
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function safeFileName(raw) {
  const name = String(raw || "").split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, "").trim();
  return name && name !== "." && name !== ".." ? name.slice(0, 160) : `veyra-file-${Date.now()}`;
}

function nameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const last = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
    return safeFileName(last || `${parsed.hostname.replace(/\W+/g, "-")}-${Date.now()}`);
  } catch { return `veyra-file-${Date.now()}`; }
}

function fetchFile(rawUrl) {
  let target;
  try { target = new URL(String(rawUrl || "").trim()); } catch { return { ok: false, error: "That does not look like a link." }; }
  if (!/^https?:$/.test(target.protocol)) return { ok: false, error: "Only http and https links can be fetched." };
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: nameFromUrl(target.href),
    path: "",
    received: 0,
    total: 0,
    state: "starting",
    at: Date.now(),
    requested: target.href
  };
  state.downloads.unshift(entry);
  broadcast();
  log(`↓   fetching ${target.href}`);
  followDownload(target, 0, entry);
  return { ok: true, entry };
}

function followDownload(target, hops, entry) {
  if (hops > 6) { finishDownload(entry, "failed", "too many redirects"); return; }
  const client = target.protocol === "http:" ? require("http") : require("https");
  const request = client.get(target.href, {
    headers: { "user-agent": DESKTOP_UA, accept: "*/*", "accept-encoding": "identity" }
  }, response => {
    const status = response.statusCode || 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      let next;
      try { next = new URL(response.headers.location, target.href); } catch { finishDownload(entry, "failed", "bad redirect"); return; }
      followDownload(next, hops + 1, entry);
      return;
    }
    if (status !== 200) {
      response.resume();
      finishDownload(entry, "failed", `server said ${status}`);
      return;
    }
    const disposition = String(response.headers["content-disposition"] || "");
    const named = /filename\*=UTF-8''([^;]+)/i.exec(disposition) || /filename="?([^";]+)"?/i.exec(disposition);
    if (named && named[1]) {
      try { entry.name = safeFileName(decodeURIComponent(named[1])); } catch { entry.name = safeFileName(named[1]); }
    }
    let finalPath = path.join(downloadsDir(), entry.name);
    if (fs.existsSync(finalPath)) {
      const ext = path.extname(entry.name);
      finalPath = path.join(downloadsDir(), `${path.basename(entry.name, ext)} (${new Date().toISOString().slice(11, 19).replace(/:/g, "")})${ext}`);
    }
    entry.path = finalPath;
    entry.name = path.basename(finalPath);
    entry.total = Number(response.headers["content-length"] || 0);
    entry.state = "downloading";
    broadcast();
    const out = fs.createWriteStream(finalPath);
    response.on("data", chunk => {
      entry.received += chunk.length;
      if (!lastDownloadTick || Date.now() - lastDownloadTick > 250) {
        lastDownloadTick = Date.now();
        mainWindow?.webContents.send("downloads:changed", state.downloads);
      }
    });
    response.pipe(out);
    out.on("finish", () => { finishDownload(entry, "done", ""); });
    out.on("error", error => { finishDownload(entry, "failed", error.message); });
    response.on("error", error => { finishDownload(entry, "failed", error.message); });
  });
  request.on("error", error => { finishDownload(entry, "failed", error.message); });
  request.setTimeout(120000, () => { request.destroy(new Error("the download timed out")); });
}

function finishDownload(entry, status, detail) {
  const already = entry.state === "done" || entry.state === "failed";
  entry.state = status === "done" ? "done" : "failed";
  if (status === "done") {
    entry.total = entry.received;
    log(`✓   saved ${entry.name} (${(entry.received / 1024).toFixed(1)} kB) to the Veyra folder`);
    if (Notification.isSupported()) new Notification({ title: "Downloaded through Veyra", body: entry.name }).show();
  } else if (!already) {
    entry.error = detail || "the download failed";
    log(`!   could not fetch ${entry.requested || entry.name} — ${entry.error}`);
  }
  broadcast();
  mainWindow?.webContents.send("downloads:changed", state.downloads);
}

function watchDownloads() {
  session.defaultSession.on("will-download", (event, item) => {
    if (!readConfig().saveDownloads) return;
    const name = item.getFilename() || `veyra-download-${Date.now()}`;
    const target = path.join(downloadsDir(), name);
    item.setSavePath(target);
    const entry = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, path: target, received: 0, total: item.getTotalBytes(), state: "downloading", at: Date.now() };
    state.downloads.unshift(entry);
    mainWindow?.webContents.send("downloads:changed", state.downloads);
    item.on("updated", () => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      mainWindow?.webContents.send("downloads:changed", state.downloads);
    });
    item.once("done", (_event, status) => {
      entry.state = status === "completed" ? "done" : status;
      entry.received = item.getReceivedBytes();
      mainWindow?.webContents.send("downloads:changed", state.downloads);
      if (status === "completed" && Notification.isSupported()) {
        new Notification({ title: "Downloaded through Veyra", body: name }).show();
      }
    });
  });
}

// ── starting up ────────────────────────────────────────────────────────────
// The window has to read the relay's state, look for a browser and ask whether
// a newer build exists before it can say anything true, and an empty window
// that fills in a second later looks broken. A small splash says what it is
// doing while that happens, then hands over.
let splashWindow = null;

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 420,
    height: 300,
    frame: false,
    resizable: false,
    show: true,
    transparent: false,
    backgroundColor: "#0b1020",
    icon: iconPath("icon.png") || undefined,
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  });
  splashWindow.loadFile(path.join(__dirname, "renderer", "splash.html"));
  splashWindow.on("closed", () => { splashWindow = null; });
}

function closeSplash() {
  if (!splashWindow) return;
  const window = splashWindow;
  splashWindow = null;
  try { window.close(); } catch {}
}

// ── updates ────────────────────────────────────────────────────────────────
// The build number is the only thing that decides whether an update exists, and
// the manifest is written by the same job that builds the installer, so the two
// can never disagree.
function comparesNewer(candidate, current) {
  const left = String(candidate || "").split(".").map(Number);
  const right = String(current || "").split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = Number.isFinite(left[i]) ? left[i] : 0;
    const b = Number.isFinite(right[i]) ? right[i] : 0;
    if (a !== b) return a > b;
  }
  return false;
}

async function checkForUpdate({ quiet = false } = {}) {
  const current = app.getVersion();
  state.update.checkedAt = Date.now();
  try {
    const response = await fetch(`${UPDATE_BASE}/${UPDATE_MANIFEST}?t=${Date.now()}`, {
      headers: { "cache-control": "no-cache", "user-agent": `Veyra/${current}` }
    });
    if (!response.ok) throw new Error(`the update server answered ${response.status}`);
    const manifest = await response.json();
    const version = String(manifest.version || "");
    const available = comparesNewer(version, current);
    state.update = {
      ...state.update,
      version: version || current,
      available,
      notes: String(manifest.notes || "").slice(0, 400),
      error: available ? "" : state.update.error,
      checkedAt: Date.now()
    };
    if (available) log(`↑   Veyra ${version} is available — this is ${current}`);
    else if (!quiet) log(`✓   Veyra ${current} is the newest build`);
    broadcast();
    // A new build downloads on its own; installing is still the visitor's
    // choice, because it closes the window.
    if (available && !state.update.downloading && !state.update.ready) downloadUpdate();
    return { ok: true, ...state.update, current };
  } catch (error) {
    state.update.error = `Could not check for updates: ${error.message}`;
    if (!quiet) log(`!   ${state.update.error}`);
    broadcast();
    return { ok: false, error: state.update.error, current };
  }
}

let updating = false;
async function downloadUpdate() {
  if (updating) return { ok: true, already: true };
  if (!state.update.available && !state.update.version) return { ok: false, error: "No update to download." };
  updating = true;
  state.update.downloading = true;
  state.update.progress = 0;
  state.update.error = "";
  broadcast();
  const target = path.join(app.getPath("temp"), `${UPDATE_ASSET}`);
  try {
    const response = await fetch(`${UPDATE_BASE}/${UPDATE_ASSET}?t=${Date.now()}`, {
      headers: { "user-agent": `Veyra/${app.getVersion()}` }
    });
    if (!response.ok || !response.body) throw new Error(`the download answered ${response.status}`);
    const total = Number(response.headers.get("content-length") || 0);
    const out = fs.createWriteStream(target);
    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      out.write(Buffer.from(value));
      const progress = total ? Math.min(99, Math.round((received / total) * 100)) : 0;
      if (progress !== state.update.progress) {
        state.update.progress = progress;
        state.update.received = received;
        state.update.total = total;
        broadcast();
      }
    }
    await new Promise(resolve => out.end(resolve));
    state.update.ready = true;
    state.update.progress = 100;
    state.update.path = target;
    log(`✓   downloaded Veyra ${state.update.version} (${(received / 1048576).toFixed(1)} MB)`);
    broadcast();
    if (Notification.isSupported()) new Notification({ title: `Veyra ${state.update.version} is ready`, body: "Open Veyra and choose Restart to update." }).show();
    return { ok: true, path: target };
  } catch (error) {
    state.update.error = `Could not download the update: ${error.message}`;
    log(`!   ${state.update.error}`);
    return { ok: false, error: state.update.error };
  } finally {
    updating = false;
    state.update.downloading = false;
    broadcast();
  }
}

function installUpdate() {
  const installer = state.update.path;
  if (!installer || !fs.existsSync(installer)) return { ok: false, error: "The update has not been downloaded yet." };
  state.update.installing = true;
  broadcast();
  log("↑   closing Veyra to install the new build");
  // The installer runs on its own: this process has to exit for it to replace
  // the files it is running from.
  try {
    spawn(installer, [], { detached: true, stdio: "ignore", windowsHide: false }).unref();
  } catch (error) {
    state.update.installing = false;
    return { ok: false, error: `Could not start the installer: ${error.message}` };
  }
  setTimeout(() => { quitting = true; app.quit(); }, 600);
  return { ok: true };
}

// ── which computers are on this relay ──────────────────────────────────────
// One code can be paired on more than one machine, and the machine holding the
// tunnel answers for all of them. When pages fail instantly, this is how the
// visitor can see that it is the other computer doing it — and which one.
async function loadMachines() {
  const config = readConfig();
  if (!config.code || !config.secret) { state.machines = []; return { ok: false, error: "Not paired." }; }
  try {
    const response = await fetch(`${String(config.server || DEFAULT_SERVER).replace(/\/+$/, "")}/api/relay/status?code=${encodeURIComponent(config.code)}`, {
      headers: { "x-veyra-relay-secret": config.secret, accept: "application/json" }
    });
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    const payload = await response.json();
    state.machines = Array.isArray(payload.instances) ? payload.instances : [];
    state.tunnel = payload.tunnel ? "open" : state.tunnel;
    broadcast();
    return { ok: true, machines: state.machines };
  } catch (error) {
    return { ok: false, error: `Could not read this relay's machines: ${error.message}` };
  }
}

// ── window and tray ────────────────────────────────────────────────────────
function iconPath(name) {
  const candidates = [
    path.join(__dirname, "..", "build", name),
    path.join(process.resourcesPath || "", "app.asar.unpacked", "build", name)
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || "";
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1020,
    height: 720,
    minWidth: 860,
    minHeight: 600,
    show: false,
    backgroundColor: "#0b1020",
    title: "Veyra",
    icon: iconPath("icon.png") || undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
  mainWindow.once("ready-to-show", () => {
    setTimeout(closeSplash, 450);
    // Quiet only when Windows started it at login, which is the one launch
    // nobody asked to watch. A window opened by hand always shows itself, and
    // the relay inside it starts on its own because the app is paired.
    const quiet = process.argv.includes("--hidden");
    if (!quiet) mainWindow.show();
  });
  // Closing the window leaves the relay running: that is the point of an app
  // that lives in the tray.
  mainWindow.on("close", event => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!state.hintShown) {
      state.hintShown = true;
      if (Notification.isSupported()) new Notification({ title: "Veyra is still running", body: "The relay stays on in the tray. Right-click the icon to quit." }).show();
    }
  });
}

function trayTooltip() {
  if (!state.running) return "Veyra — relay stopped";
  if (state.waitingForSession) return "Veyra — waiting for a session";
  return `Veyra — ${state.tunnel === "open" ? "connected" : "reconnecting"} · ${state.jobs} job${state.jobs === 1 ? "" : "s"}`;
}

function updateTray() {
  if (!tray) return;
  tray.setToolTip(trayTooltip());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: trayTooltip(), enabled: false },
    { type: "separator" },
    { label: "Open Veyra", click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { label: state.running ? "Stop the relay" : "Start the relay", click: () => (state.running ? stopRelay() : startRelay()) },
    { label: "Copy pairing link", enabled: Boolean(state.link), click: () => { if (state.link) require("electron").clipboard.writeText(state.link); } },
    { label: "Open downloads", click: () => shell.openPath(downloadsDir()) },
    { type: "separator" },
    { label: "Quit", click: () => { quitting = true; stopRelay(); app.quit(); } }
  ]));
}

function createTray() {
  const trayIcon = iconPath("tray.png") || iconPath("icon.png");
  tray = new Tray(trayIcon ? nativeImage.createFromPath(trayIcon) : nativeImage.createEmpty());
  tray.on("click", () => { mainWindow?.show(); mainWindow?.focus(); });
  updateTray();
}

// ── IPC ────────────────────────────────────────────────────────────────────
// One parser for everything a visitor can paste: the command Veyra shows, the
// pairing link, or just the two values. Copying the right parts by hand is the
// step people get wrong.
function parseCredentials(input) {
  const text = String(input || "").trim();
  const code = (text.match(/(?:--code[= ]|code=)([A-Za-z0-9_-]{6,})/) || [])[1] || "";
  const secret = (text.match(/(?:--secret[= ]|secret=)([A-Za-z0-9_-]{16,})/) || [])[1] || "";
  const serverMatch = text.match(/(?:--server[= ]|^)(https?:\/\/[^\s"'`]+)/);
  return { code, secret, server: serverMatch ? serverMatch[1].replace(/\/+$/, "") : "" };
}

function registerIpc() {
  ipcMain.handle("app:state", () => ({ ...state, config: readConfig(), logs: state.logs.slice(-300), downloads: state.downloads }));
  ipcMain.handle("app:logs", () => state.logs.slice(-400));
  ipcMain.handle("config:save", (_event, patch) => {
    const config = writeConfig(patch || {});
    if (patch && patch.startWithWindows !== undefined) applyLoginItem(config);
    state.config = config;
    broadcast();
    return config;
  });
  ipcMain.handle("relay:paste", (_event, text) => {
    const parsed = parseCredentials(text);
    if (!parsed.code || !parsed.secret) return { ok: false, error: "That does not look like the command from Veyra — it should carry --code and --secret." };
    const config = writeConfig({ ...parsed, server: parsed.server || readConfig().server });
    state.config = config;
    broadcast();
    return { ok: true, config };
  });
  ipcMain.handle("relay:start", () => startRelay());
  ipcMain.handle("relay:stop", () => stopRelay());
  ipcMain.handle("relay:restart", () => { stopRelay(); return startRelay(); });
  ipcMain.handle("relay:copy-link", () => {
    if (state.link) require("electron").clipboard.writeText(state.link);
    return { ok: Boolean(state.link), link: state.link };
  });
  ipcMain.handle("shell:open-downloads", () => shell.openPath(downloadsDir()));
  ipcMain.handle("shell:open-path", (_event, target) => {
    if (!target || !fs.existsSync(target)) return { ok: false, error: "That file is no longer there." };
    return { ok: true, error: shell.openPath(target) };
  });
  ipcMain.handle("shell:show-path", (_event, target) => { if (target) shell.showItemInFolder(target); return { ok: true }; });
  ipcMain.handle("browser:choose", async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Choose the browser the relay drives",
      properties: ["openFile"],
      filters: process.platform === "win32" ? [{ name: "Browsers", extensions: ["exe"] }] : []
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false };
    const config = writeConfig({ browserPath: picked.filePaths[0] });
    state.config = config;
    detectBrowser(config);
    broadcast();
    return { ok: true, path: picked.filePaths[0] };
  });
  ipcMain.handle("browser:test", () => testBrowser());
  ipcMain.handle("browser:state", () => ({ ...state.browser, candidates: browserCandidates().filter(candidate => { try { return fs.existsSync(candidate); } catch { return false; } }) }));
  ipcMain.handle("shell:open-web", (_event, url) => { shell.openExternal(url || WEB_APP); return { ok: true }; });
  ipcMain.handle("update:check", () => checkForUpdate());
  ipcMain.handle("update:download", () => downloadUpdate());
  ipcMain.handle("update:install", () => installUpdate());
  ipcMain.handle("update:open-page", () => { shell.openExternal(`https://github.com/${UPDATE_REPO}/releases/tag/${UPDATE_TAG}`); return { ok: true }; });
  ipcMain.handle("relay:machines", () => loadMachines());
  ipcMain.handle("downloads:fetch", (_event, url) => fetchFile(url));
  ipcMain.handle("apps:list", () => {
    const dir = downloadsDir();
    try {
      return fs.readdirSync(dir).map(name => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return { name, path: full, size: stat.size, at: stat.mtimeMs };
      }).sort((a, b) => b.at - a.at).slice(0, 100);
    } catch { return []; }
  });
}

function applyLoginItem(config) {
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(config.startWithWindows),
      openAsHidden: true,
      args: ["--hidden"]
    });
  } catch {}
}

// ── lifecycle ──────────────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => { mainWindow?.show(); mainWindow?.focus(); });

  app.whenReady().then(() => {
    app.setAppUserModelId("com.veyra.relay");
    state.version = app.getVersion();
    state.update.current = app.getVersion();
    const config = readConfig();
    state.config = config;
    detectBrowser(config);
    applyLoginItem(config);
    registerIpc();
    createSplash();
    createWindow();
    createTray();
    watchDownloads();
    if (process.argv.includes("--hidden") || config.startHidden) {
      // Starting with Windows means starting quietly: the tray is the app at that
      // point, and a window at login is a window nobody asked for.
    }
    // Only a configured relay starts on its own; a fresh install opens the
    // window so the visitor can paste the command. Once paired, the relay is
    // running whenever the app is — "start it as soon as Veyra starts" — and it
    // keeps running through every session that ends.
    if (config.code && config.secret) startRelay();
    loadMachines();
    setTimeout(() => checkForUpdate({ quiet: true }), 4000);
    setInterval(() => checkForUpdate({ quiet: true }), 6 * 60 * 60_000).unref?.();
    setInterval(() => loadMachines(), 60_000).unref?.();
  });

  app.on("activate", () => { mainWindow?.show(); });
  app.on("before-quit", () => { quitting = true; stopRelay(); });
  app.on("window-all-closed", () => { /* the tray keeps the app alive */ });
}

module.exports = { parseCredentials, defaultConfig };
