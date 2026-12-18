"use strict";

/**
 * Veyra Relay — the desktop app.
 *
 * The relay used to be a console program: one window of scrolling text, no way
 * to see whether it was working, no way to keep it running without leaving the
 * terminal open, and nothing to do with the files it fetched. This is the same
 * relay with a home. It starts at login, lives in the tray, can disappear
 * from the desktop entirely, shows what it is doing, and hands back the things
 * it downloaded.
 *
 * The relay itself is not reimplemented here. The app copies the relay script
 * out of its own resources into the user's data folder and runs it as a child
 * process, so the relay keeps updating itself the way it always has, without
 * writing into the installed app.
 */

const { app, BrowserWindow, WebContentsView, Tray, Menu, ipcMain, shell, nativeImage, session, Notification, dialog, clipboard, globalShortcut } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { gradeMachine, admitSession, formatBytes } = require("./capability");
const sessionsStore = require("./sessions");
const compatibility = require("./compatibility");
const { normalizeServerText } = require("./server-address.js");

const APP_NAME = "Veyra";
const DEFAULT_SERVER = "https://veyraserver-xscy.onrender.com";
const WEB_APP = "https://homekidchud.github.io/VeyraBrowser/web/browse";
const MAX_LOG_LINES = 800;
const MAX_DOWNLOADS_KEPT = 120;
// Where a new build of this app comes from. The release keeps one tag and one
// file name, so "the newest Veyra" is a fixed address instead of a page of
// versioned downloads.
const UPDATE_REPO = "HomekidChud/VeyraServer";
// Each desktop platform publishes under a channel of its own: the Windows
// release keeps the name it has always had, and macOS and Linux get a tag and
// an asset that describe the machine the build runs on. A Mac asking for a
// .exe would download an installer it cannot run, so the channel is chosen
// from the platform rather than assumed.
const UPDATE_CHANNEL = process.platform === "darwin" ? "macos" : process.platform === "linux" ? "linux" : "windows";
const UPDATE_TAG = UPDATE_CHANNEL === "windows" ? "relay-app-latest" : `relay-app-${UPDATE_CHANNEL}-latest`;
const UPDATE_ASSET =
  process.platform === "darwin" ? `Veyra-${process.arch}.dmg` :
  // electron-builder names an AppImage after the architecture inside it, and
  // for 64-bit Intel Linux that name is x86_64 rather than x64. The app asks
  // for the file it was published as, not for the name Node calls this machine.
  process.platform === "linux" ? `Veyra-${process.arch === "x64" ? "x86_64" : process.arch}.AppImage` :
  "Veyra-Setup.exe";
const UPDATE_MANIFEST = "latest.json";
const UPDATE_BASE = process.env.VEYRA_UPDATE_BASE || `https://github.com/${UPDATE_REPO}/releases/download/${UPDATE_TAG}`;

let mainWindow = null;
let tray = null;
let quitting = false;
let relay = null;          // the child process, when running
let relayStartedAt = 0;
let relayStarting = false;
let lastExit = null;
let renderBridge = null;   // the loopback server that lends this app's Chromium
let renderWindow = null;
let renderQueue = Promise.resolve();
// What compatibility mode has decided for this PC: the choice the person made,
// the failures Chromium has had, and the profile that follows from both. The
// switches themselves were applied at module load, because that is the only
// moment Electron reads them.
let compatibilityPreference = "auto";
let compatibilityFailures = {};
let compatibilityProfile = compatibility.profileFor("normal");
let compatibilityLaunchSwitches = [];
let compatibilityRestartRequired = false;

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
  browserPath: "",           // Chrome/Edge/Chromium used for challenged pages
  downloadConcurrency: 2,
  notifications: true,
  autoUpdate: false,         // install new builds without asking first
  stealth: {
    // "Stealth" is the short name for the setting the app shows as
    // "Background mode": no taskbar button, no Alt-Tab entry, optionally no
    // tray icon — a relay that is running but is not an application on screen.
    enabled: false,
    hideFromTaskbar: true,
    hideFromAltTab: true,
    hideTrayIcon: false,
    hideWhenUnfocused: false,
    hotkey: "CommandOrControl+Alt+V"
  }
};

function configPath() { return path.join(app.getPath("userData"), "config.json"); }

function mergeConfig(base, patch) {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch || {})) {
    if (value && typeof value === "object" && !Array.isArray(value) && typeof next[key] === "object" && next[key] && !Array.isArray(next[key])) {
      next[key] = { ...next[key], ...value };
    } else {
      next[key] = value;
    }
  }
  return next;
}

function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    return mergeConfig(defaultConfig, parsed);
  } catch {
    return JSON.parse(JSON.stringify(defaultConfig));
  }
}

function writeConfig(next) {
  const merged = mergeConfig(readConfig(), next);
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
  vpn: { loading: false, error: "", profiles: [], connected: false, profile: null, enabled: null, checkedAt: 0 },
  window: { maximized: false, stealth: false },
  // The built-in browser: what this computer was judged able to carry, the
  // session folders on disk, and which of them are open right now.
  browserUse: { plan: null, sessions: [], live: [], activeId: "", checkedAt: 0, probing: false, compatibility: null },
  // The Veyra session this relay is currently holding, learned from the
  // pairing code. Its folder is made here the moment it is known.
  veyraSession: { id: "", name: "", code: "", at: 0, error: "" },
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

// Some values change many times a second (a download's byte count). Sending the
// whole state for each tick would make the window re-render itself into a
// stutter, so those go out separately and the window only repaints the row.
let downloadTickAt = 0;
function broadcastDownloads(force = false) {
  if (!force && Date.now() - downloadTickAt < 250) return;
  downloadTickAt = Date.now();
  mainWindow?.webContents.send("downloads:changed", state.downloads.map(publicDownload));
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

// ── Veyra Chromium for Relay Chromium ──────────────────────────────────────
// The relay child is plain Node, so it cannot open the Chromium that is already
// inside this Electron app. Relay Chromium used to fall back to a browser that
// happened to be installed separately, and on a machine without Chrome or Edge
// it could not render at all. This loopback bridge lends the app's own Chromium
// to the child: no second browser, no downloaded Chromium, and no page ever
// rendered from Veyra's address.
const RENDER_PARTITION = "persist:veyra-relay-render";

function sendBridgeJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text)
  });
  res.end(text);
}

function readBridgeBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("The render request is too large."));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); }
      catch { reject(new Error("The render request is not JSON.")); }
    });
    req.on("error", reject);
  });
}

function bridgeTokenMatches(value, expected) {
  const left = Buffer.from(String(value || ""));
  const right = Buffer.from(String(expected || ""));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function renderWindowForBridge() {
  if (renderWindow && !renderWindow.isDestroyed()) return renderWindow;
  renderWindow = new BrowserWindow({
    show: false,
    width: 1365,
    height: 900,
    backgroundColor: "#ffffff",
    webPreferences: {
      partition: RENDER_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      // A render the relay is waiting on must not inherit background
      // throttling, but the rest of the compatibility profile applies here too:
      // this window is Relay Chromium as much as a session is.
      ...compatibility.webPreferencesFor(compatibilityProfile, { surface: "render" })
    }
  });
  const contents = renderWindow.webContents;
  contents.setUserAgent(DESKTOP_UA);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", event => event.preventDefault());
  renderWindow.on("closed", () => {
    if (renderWindow && renderWindow.isDestroyed()) renderWindow = null;
  });
  return renderWindow;
}

function renderInWindow(window, url, { settleMs = 0, timeoutMs = 45000 } = {}) {
  return new Promise((resolve, reject) => {
    const contents = window.webContents;
    let done = false;
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      contents.removeListener("did-finish-load", loaded);
      contents.removeListener("did-fail-load", failed);
      window.removeListener("closed", closed);
    };
    const finish = (error, value) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const closed = () => finish(new Error("Veyra Chromium closed before the page finished."));
    const failed = (_event, code, description, _validated, isMainFrame) => {
      if (isMainFrame === false) return;
      finish(new Error(description || `Veyra Chromium could not load the page (${code}).`));
    };
    const loaded = async () => {
      try {
        const wait = Math.max(0, Math.min(Number(settleMs) || 0, 8000));
        if (wait) await new Promise(resolveWait => setTimeout(resolveWait, wait));
        if (window.isDestroyed()) throw new Error("Veyra Chromium closed before the page finished.");
        const pageUrl = contents.getURL() || url;
        // Save the page Chromium built instead of evaluating code in it. The
        // app window has no way to run script inside a browsing session, and
        // lending Chromium for rendering must not add one.
        const snapshot = path.join(
          app.getPath("temp"),
          `veyra-render-${process.pid}-${crypto.randomBytes(6).toString("hex")}.html`
        );
        let html = "";
        try {
          await contents.savePage(snapshot, "HTMLOnly");
          html = await fs.promises.readFile(snapshot, "utf8");
        } finally {
          try { await fs.promises.unlink(snapshot); } catch {}
        }
        const cookies = await session.fromPartition(RENDER_PARTITION).cookies.get({ url: pageUrl });
        finish(null, {
          html: String(html || ""),
          url: pageUrl,
          cookies: cookies.map(cookie => ({
            name: cookie.name,
            value: cookie.value,
            path: cookie.path || "/"
          }))
        });
      } catch (error) { finish(error); }
    };
    contents.once("did-finish-load", loaded);
    contents.once("did-fail-load", failed);
    window.once("closed", closed);
    timer = setTimeout(
      () => finish(new Error("Veyra Chromium did not finish the page in time.")),
      Math.max(5000, Math.min(Number(timeoutMs) || 45000, 60000))
    );
    try { contents.loadURL(url).catch(error => finish(error)); }
    catch (error) { finish(error); }
  });
}

function renderInVeyraChromium(rawUrl, options = {}) {
  let target;
  try {
    target = new URL(String(rawUrl || ""));
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) target = null;
  } catch { target = null; }
  if (!target) return Promise.reject(new Error("That address is not a public web address."));
  // One window, one page at a time: pages share this Chromium's cookies and
  // profile, and two loads at once would fight over the same tab.
  const task = () => renderInWindow(renderWindowForBridge(), target.href, options);
  const result = renderQueue.then(task, task);
  renderQueue = result.then(() => {}, () => {});
  return result;
}

function startRenderBridge() {
  if (renderBridge) return Promise.resolve(renderBridge);
  const token = crypto.randomBytes(24).toString("base64url");
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/render") {
        return sendBridgeJson(res, 404, { ok: false, error: "Not found." });
      }
      if (!bridgeTokenMatches(req.headers["x-veyra-render-token"], token)) {
        return sendBridgeJson(res, 403, { ok: false, error: "This render request is not from Veyra Relay." });
      }
      try {
        const body = await readBridgeBody(req);
        const page = await renderInVeyraChromium(body.url, {
          settleMs: body.settleMs,
          timeoutMs: body.timeoutMs
        });
        sendBridgeJson(res, 200, { ok: true, ...page });
      } catch (error) {
        sendBridgeJson(res, 500, { ok: false, error: String(error?.message || error) });
      }
    });
    const fail = error => {
      try { server.close(); } catch {}
      reject(error);
    };
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", fail);
      server.on("error", error => log(`!   Veyra Chromium bridge: ${error.message}`));
      renderBridge = { server, token, url: `http://127.0.0.1:${server.address().port}/render` };
      log("✓   Veyra Chromium ready for Relay Chromium");
      resolve(renderBridge);
    });
  });
}

function stopRenderBridge() {
  const bridge = renderBridge;
  renderBridge = null;
  if (bridge) {
    try { bridge.server.close(); } catch {}
    try { bridge.server.closeAllConnections?.(); } catch {}
  }
  if (renderWindow && !renderWindow.isDestroyed()) {
    try { renderWindow.destroy(); } catch {}
  }
  renderWindow = null;
  renderQueue = Promise.resolve();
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

// ── the session behind the pairing code ─────────────────────────────────────
// A pairing code is not a person: the server knows which Veyra session that
// code is holding, and hands it over to the machine that owns the secret. The
// app then makes that session's folder itself, so nothing on this computer is
// shared by accident and nobody has to type a name.
let adoptTimer = null;
let adopting = false;

async function adoptVeyraSession() {
  const config = readConfig();
  if (!config.code || !config.secret || adopting) return null;
  adopting = true;
  try {
    const url = new URL("/api/relay/session", config.server || DEFAULT_SERVER);
    url.searchParams.set("code", config.code);
    const response = await fetch(url, {
      headers: { "x-veyra-relay-secret": config.secret, authorization: `Bearer ${config.secret}` },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    const body = await response.json();
    const list = Array.isArray(body.sessions) ? body.sessions : [];
    // Newest first: the session that just connected is the one to show.
    list.sort((a, b) => (Number(b.lastUsed) || Number(b.createdAt) || 0) - (Number(a.lastUsed) || Number(a.createdAt) || 0));
    // Every session the server still has, named the way its folder is: one
    // folder per account owner, one per guest session. Anything else under this
    // relay's code is a folder for a session that ended, and the server's answer
    // is the only proof of that, so the prune runs from it.
    const liveFolders = list.map(item => (item.ownerId ? `u-${item.ownerId}` : String(item.id || "")));
    if (!list.length) {
      const pruned = sessionsStore.pruneEndedSessions(userData(), { code: config.code, liveIds: liveFolders });
      if (pruned.length) log(`✓   removed ${pruned.length} folder${pruned.length === 1 ? "" : "s"} for sessions that ended`);
      if (state.veyraSession.id) state.veyraSession = { id: "", name: "", code: config.code, at: Date.now(), error: "" };
      state.browserUse = { ...state.browserUse, sessions: sessionsStore.listSessions(userData()) };
      broadcast();
      return null;
    }
    const current = list[0];
    // A folder belongs to the person, not to one tab of one browser. The
    // server names the account behind the session, so every session that
    // person opens lands in the folder they already have instead of piling up
    // a new one per session. A session with no account behind it (a guest)
    // keeps its own folder, since there is no owner to share one with.
    const ownerName = String(current.owner || "").trim();
    const ownerKey = current.ownerId ? `u-${current.ownerId}` : current.id;
    const made = sessionsStore.ensureSession(userData(), {
      id: ownerKey,
      name: ownerName || current.name,
      code: config.code
    });
    if (!made.ok) throw new Error(made.error);
    const changed = state.veyraSession.id !== made.session.id;
    state.veyraSession = { id: made.session.id, name: made.session.name, code: config.code, at: Date.now(), error: "" };
    if (made.created) log(`✓   made a folder for session ${made.session.name}`);
    const pruned = sessionsStore.pruneEndedSessions(userData(), {
      code: config.code, liveIds: liveFolders, keepId: made.session.id
    });
    if (pruned.length) log(`✓   removed ${pruned.length} folder${pruned.length === 1 ? "" : "s"} whose Veyra session ended`);
    // The folder list in the window is refreshed by the same answer, so a
    // session that arrives while the window is open appears without a reload.
    state.browserUse = { ...state.browserUse, sessions: sessionsStore.listSessions(userData()) };
    if (changed) { broadcast(); broadcastBrowser(); } else broadcast();
    return made.session;
  } catch (error) {
    state.veyraSession = { ...state.veyraSession, error: String(error.message || error), at: Date.now() };
    broadcast();
    return null;
  } finally {
    adopting = false;
  }
}

function watchVeyraSession() {
  clearInterval(adoptTimer);
  adoptTimer = setInterval(() => { if (state.running) adoptVeyraSession(); }, 30000);
  setTimeout(() => adoptVeyraSession(), 1500);
}

async function startRelay() {
  if (relay || relayStarting) return { ok: true, already: true };
  const config = readConfig();
  if (!config.code || !config.secret) {
    return { ok: false, error: "Paste the command from Veyra first — it carries the code and secret this computer pairs with." };
  }
  const script = relayScriptPath();
  if (!fs.existsSync(script)) {
    return { ok: false, error: "The relay script is missing from this install. Reinstall Veyra." };
  }
  relayStarting = true;
  try {
    // ELECTRON_RUN_AS_NODE turns the app's own binary into the Node runtime that
    // runs the relay, so a machine with Veyra installed needs no second install.
    const browser = detectBrowser(config);
    const bridge = await startRenderBridge().catch(error => {
      log(`!   Veyra Chromium could not start: ${error.message}`);
      return null;
    });
    relay = spawn(process.execPath, [script, ...relayArgs(config)], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        // Where a download Veyra asks this computer to hold is written. It sits
        // in the ordinary Downloads folder, not inside the app, so a file is
        // where the person would look for it after closing Veyra.
        VEYRA_DOWNLOAD_DIR: path.join(app.getPath("downloads"), "Veyra"),
        ...(browser ? { VEYRA_RELAY_CHROME: browser } : {}),
        ...(bridge ? {
          VEYRA_RELAY_RENDER_URL: bridge.url,
          VEYRA_RELAY_RENDER_TOKEN: bridge.token
        } : {})
      },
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
    notify("Veyra Relay is running", "Pages that refuse Veyra now come through this computer.");
    watchVeyraSession();
    return { ok: true };
  } finally {
    relayStarting = false;
  }
}

function stopRelay() {
  clearInterval(adoptTimer);
  adoptTimer = null;
  stopRenderBridge();
  if (!relay) return { ok: true };
  const child = relay;
  relay = null;
  state.running = false;
  state.tunnel = "closed";
  broadcast();
  try { child.kill(); } catch {}
  return { ok: true };
}

function notify(title, body) {
  const config = readConfig();
  // Background mode is a promise that the app will not put itself in front of
  // the visitor, and a toast is exactly that. It is silent unless asked.
  if (config.notifications === false) return;
  if (config.stealth?.enabled && config.stealth?.silent !== false) return;
  if (Notification.isSupported()) {
    // One notification per start, not per event: a relay that reconnects every
    // half minute must not become a notification machine.
    try { new Notification({ title, body, silent: true }).show(); } catch {}
  }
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
async function testBrowser() {
  // When the relay is running, Relay Chromium uses this app's own Chromium.
  // Testing for a separately installed Chrome would then report a browser
  // missing while rendering is in fact available.
  if (renderBridge) {
    const started = Date.now();
    try {
      const page = await renderInVeyraChromium("https://example.com/", { settleMs: 500, timeoutMs: 25000 });
      const passed = /Example Domain/i.test(page.html);
      const answer = passed
        ? { ok: true, ms: Date.now() - started, browser: "Veyra Chromium" }
        : { ok: false, error: "Veyra Chromium started but could not load a page.", browser: "Veyra Chromium" };
      log(passed
        ? `✓   Veyra Chromium test passed in ${(answer.ms / 1000).toFixed(1)}s`
        : "!   Veyra Chromium test failed — it did not load a page");
      reportBrowserTest(answer);
      return answer;
    } catch (error) {
      const answer = { ok: false, error: String(error?.message || error), browser: "Veyra Chromium" };
      reportBrowserTest(answer);
      return answer;
    }
  }
  const config = readConfig();
  const binary = detectBrowser(config);
  if (!binary) return { ok: false, error: "No Chrome, Edge or Chromium was found on this computer." };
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

function appsDir() {
  const dir = path.join(downloadsDir(), "Apps");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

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

function uniquePath(dir, name) {
  let target = path.join(dir, name);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  target = path.join(dir, `${base} (${new Date().toISOString().slice(11, 19).replace(/:/g, "")})${ext}`);
  let index = 2;
  while (fs.existsSync(target)) target = path.join(dir, `${base} (${index += 1})${ext}`);
  return target;
}

// ── files Veyra asked this computer to keep ────────────────────────────────
// A download started in Veyra is written by the relay into a folder in this
// computer's own Downloads. The window watches that folder, so the file appears
// in the list the moment it lands — with the same Open, Show and Send actions as
// anything this app fetched itself.
let veyraWatch = null;
const veyraSeen = new Set();

function veyraDownloadDir() {
  return path.join(app.getPath("downloads"), "Veyra");
}

function scanVeyraDownloads() {
  const dir = veyraDownloadDir();
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  let added = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.endsWith(".part")) continue;
    const full = path.join(dir, entry.name);
    if (veyraSeen.has(full) || state.downloads.some(item => item.path === full)) continue;
    let stats;
    try { stats = fs.statSync(full); } catch { continue; }
    veyraSeen.add(full);
    state.downloads.unshift({
      id: `veyra-${stats.mtimeMs}-${entry.name}`,
      name: entry.name,
      path: full,
      received: stats.size,
      total: stats.size,
      state: "done",
      at: stats.mtimeMs,
      speed: 0,
      dir,
      requested: "",
      sessionName: "Veyra"
    });
    added += 1;
  }
  if (!added) return;
  trimDownloads();
  broadcastDownloads(true);
  broadcast();
  log(added === 1 ? "↓   a file from Veyra landed in this computer's Downloads" : `↓   ${added} files from Veyra landed in this computer's Downloads`);
}

function watchVeyraDownloads() {
  if (veyraWatch) return;
  const dir = veyraDownloadDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
  scanVeyraDownloads();
  try {
    veyraWatch = fs.watch(dir, { persistent: false }, () => setTimeout(scanVeyraDownloads, 500));
    veyraWatch.on("error", () => { try { veyraWatch.close(); } catch {} veyraWatch = null; });
  } catch {}
}

function publicDownload(entry) {
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    received: entry.received,
    total: entry.total,
    state: entry.state,
    at: entry.at,
    requested: entry.requested,
    error: entry.error || "",
    speed: entry.speed || 0,
    dir: entry.dir || ""
  };
}

function downloadById(id) {
  return state.downloads.find(entry => entry.id === id) || null;
}

function fetchFile(rawUrl, options = {}) {
  let target;
  try { target = new URL(String(rawUrl || "").trim()); } catch { return { ok: false, error: "That does not look like a link." }; }
  if (!/^https?:$/.test(target.protocol)) return { ok: false, error: "Only http and https links can be fetched." };
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: safeFileName(options.name || nameFromUrl(target.href)),
    path: "",
    received: 0,
    total: 0,
    state: "queued",
    at: Date.now(),
    requested: target.href,
    speed: 0,
    dir: options.dir || "",
    _target: target,
    _hops: 0
  };
  state.downloads.unshift(entry);
  trimDownloads();
  log(`↓   queued ${target.href}`);
  broadcastDownloads(true);
  broadcast();
  pumpDownloads();
  return { ok: true, entry: publicDownload(entry) };
}

function trimDownloads() {
  const finished = state.downloads.filter(entry => ["done", "failed", "cancelled"].includes(entry.state));
  if (state.downloads.length <= MAX_DOWNLOADS_KEPT) return;
  for (const entry of finished.reverse()) {
    if (state.downloads.length <= MAX_DOWNLOADS_KEPT) break;
    state.downloads = state.downloads.filter(item => item.id !== entry.id);
  }
}

function activeDownloads() {
  return state.downloads.filter(entry => entry.state === "downloading");
}

function pumpDownloads() {
  const limit = Math.max(1, Math.min(6, Number(readConfig().downloadConcurrency) || 2));
  while (activeDownloads().length < limit) {
    const next = state.downloads.slice().reverse().find(entry => entry.state === "queued");
    if (!next) break;
    startDownload(next);
  }
}

function startDownload(entry) {
  entry.state = "downloading";
  entry.startedAt = Date.now();
  entry.speedAt = Date.now();
  entry.speedBytes = entry.received;
  entry.speed = 0;
  broadcastDownloads(true);
  followDownload(entry._target, entry._hops || 0, entry);
  if (entry._timer) clearInterval(entry._timer);
  entry._timer = setInterval(() => {
    const now = Date.now();
    const elapsed = Math.max(250, now - (entry.speedAt || now));
    entry.speed = Math.round(((entry.received - (entry.speedBytes || 0)) / elapsed) * 1000);
    entry.speedAt = now;
    entry.speedBytes = entry.received;
    broadcastDownloads(true);
  }, 700);
}

function stopTimer(entry) {
  if (entry._timer) { clearInterval(entry._timer); entry._timer = null; }
}

function followDownload(target, hops, entry) {
  if (hops > 6) { finishDownload(entry, "failed", "too many redirects"); return; }
  if (entry.state === "cancelled") return;
  const client = target.protocol === "http:" ? http : https;
  const headers = { "user-agent": DESKTOP_UA, accept: "*/*", "accept-encoding": "identity" };
  if (entry.received > 0) headers.range = `bytes=${entry.received}-`;
  const request = client.get(target.href, { headers }, response => {
    const status = response.statusCode || 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      let next;
      try { next = new URL(response.headers.location, target.href); } catch { finishDownload(entry, "failed", "bad redirect"); return; }
      followDownload(next, hops + 1, entry);
      return;
    }
    if (status === 416) {
      // We already have every byte: the previous run was interrupted after the
      // last chunk but before the rename.
      response.resume();
      finishDownload(entry, "done", "");
      return;
    }
    if (status !== 200 && status !== 206) {
      response.resume();
      finishDownload(entry, "failed", `server said ${status}`);
      return;
    }
    if (status === 200 && entry.received > 0) {
      // The server ignored the Range header and is sending the file again from
      // the start, so start over rather than writing a duplicate into the tail.
      entry.received = 0;
      if (entry._partial) { try { fs.truncateSync(entry._partial, 0); } catch {} }
    }
    const disposition = String(response.headers["content-disposition"] || "");
    const named = /filename\*=UTF-8''([^;]+)/i.exec(disposition) || /filename="?([^";]+)"?/i.exec(disposition);
    if (named && named[1]) {
      try { entry.name = safeFileName(decodeURIComponent(named[1])); } catch { entry.name = safeFileName(named[1]); }
    }
    if (!entry.path) {
      const dir = entry.dir ? (fs.mkdirSync(entry.dir, { recursive: true }), entry.dir) : downloadsDir();
      entry.path = uniquePath(dir, entry.name);
      entry.name = path.basename(entry.path);
      entry._partial = `${entry.path}.part`;
    }
    const length = Number(response.headers["content-length"] || 0);
    entry.total = status === 206 ? entry.received + length : length;
    entry.state = "downloading";
    entry.request = request;
    broadcastDownloads(true);
    const out = fs.createWriteStream(entry._partial, { flags: entry.received > 0 ? "a" : "w" });
    response.on("data", chunk => {
      entry.received += chunk.length;
      broadcastDownloads();
    });
    response.pipe(out);
    out.on("finish", () => {
      stopTimer(entry);
      try {
        fs.renameSync(entry._partial, entry.path);
      } catch (error) {
        finishDownload(entry, "failed", error.message);
        return;
      }
      finishDownload(entry, "done", "");
    });
    out.on("error", error => { stopTimer(entry); finishDownload(entry, "failed", error.message); });
    response.on("error", error => { stopTimer(entry); finishDownload(entry, "failed", error.message); });
  });
  request.on("error", error => {
    stopTimer(entry);
    // A paused or cancelled download destroys its own request; that is not a
    // failure, and calling it one would mark a resumable file as broken.
    if (entry.state === "paused" || entry.state === "cancelled") return;
    finishDownload(entry, "failed", error.message);
  });
  request.setTimeout(120000, () => { request.destroy(new Error("the download timed out")); });
}

function finishDownload(entry, status, detail) {
  stopTimer(entry);
  entry.request = null;
  const already = entry.state === "done" || entry.state === "failed";
  entry.state = status === "done" ? "done" : "failed";
  if (status === "done") {
    entry.total = entry.received;
    entry.speed = 0;
    log(`✓   saved ${entry.name} (${(entry.received / 1024).toFixed(1)} kB) to the Veyra folder`);
    notify("Downloaded through Veyra", entry.name);
  } else if (!already) {
    entry.error = detail || "the download failed";
    log(`!   could not fetch ${entry.requested || entry.name} — ${entry.error}`);
  }
  broadcastDownloads(true);
  broadcast();
  pumpDownloads();
}

function pauseDownload(id) {
  const entry = downloadById(id);
  if (!entry || entry.state !== "downloading") return { ok: false, error: "That download is not running." };
  entry.state = "paused";
  stopTimer(entry);
  try { entry.request?.destroy(); } catch {}
  entry.request = null;
  entry.speed = 0;
  log(`⏸   paused ${entry.name}`);
  broadcastDownloads(true);
  broadcast();
  pumpDownloads();
  return { ok: true };
}

function resumeDownload(id) {
  const entry = downloadById(id);
  if (!entry || !["paused", "failed"].includes(entry.state)) return { ok: false, error: "That download cannot be resumed." };
  entry.state = "queued";
  entry.error = "";
  log(`▶   resuming ${entry.name}`);
  broadcastDownloads(true);
  broadcast();
  pumpDownloads();
  return { ok: true };
}

function cancelDownload(id) {
  const entry = downloadById(id);
  if (!entry) return { ok: false, error: "That download is gone." };
  entry.state = "cancelled";
  stopTimer(entry);
  try { entry.request?.destroy(); } catch {}
  entry.request = null;
  entry.speed = 0;
  if (entry._partial) { try { fs.unlinkSync(entry._partial); } catch {} }
  broadcastDownloads(true);
  broadcast();
  pumpDownloads();
  return { ok: true };
}

function removeDownload(id) {
  const entry = downloadById(id);
  if (!entry) return { ok: false };
  if (entry.state === "downloading") cancelDownload(id);
  state.downloads = state.downloads.filter(item => item.id !== id);
  broadcastDownloads(true);
  broadcast();
  return { ok: true };
}

function clearFinishedDownloads() {
  state.downloads = state.downloads.filter(entry => !["done", "failed", "cancelled"].includes(entry.state));
  broadcastDownloads(true);
  broadcast();
  return { ok: true };
}

function watchDownloads() {
  session.defaultSession.on("will-download", (event, item) => {
    if (!readConfig().saveDownloads) return;
    const name = item.getFilename() || `veyra-download-${Date.now()}`;
    const target = uniquePath(downloadsDir(), safeFileName(name));
    item.setSavePath(target);
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: path.basename(target), path: target, received: 0, total: item.getTotalBytes(),
      state: "downloading", at: Date.now(), speed: 0
    };
    state.downloads.unshift(entry);
    broadcastDownloads(true);
    item.on("updated", () => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      broadcastDownloads();
    });
    item.once("done", (_event, status) => {
      entry.state = status === "completed" ? "done" : status;
      entry.received = item.getReceivedBytes();
      broadcastDownloads(true);
      if (status === "completed") notify("Downloaded through Veyra", entry.name);
      broadcast();
    });
  });
}

// ── apps: the things this computer downloaded ──────────────────────────────
// A downloaded file is only half the job. A page saved through Veyra, a game,
// an installer, a folder with an index.html in it — the app can open all of
// them, in its own window where that makes sense, and hand any of them on to
// Veyra on another machine.
const KIND_BY_EXTENSION = {
  ".html": "page", ".htm": "page", ".xhtml": "page",
  ".png": "image", ".jpg": "image", ".jpeg": "image", ".gif": "image", ".webp": "image", ".avif": "image", ".svg": "image", ".bmp": "image",
  ".mp4": "video", ".webm": "video", ".mkv": "video", ".mov": "video", ".m4v": "video",
  ".mp3": "audio", ".wav": "audio", ".ogg": "audio", ".m4a": "audio", ".flac": "audio",
  ".pdf": "pdf",
  ".zip": "archive", ".7z": "archive", ".rar": "archive", ".tar": "archive", ".gz": "archive",
  ".exe": "installer", ".msi": "installer", ".bat": "installer", ".cmd": "installer", ".ps1": "installer",
  ".dmg": "installer", ".pkg": "installer", ".deb": "installer", ".rpm": "installer", ".appimage": "installer",
  ".txt": "text", ".md": "text", ".json": "text", ".js": "text", ".css": "text", ".csv": "text", ".log": "text"
};

function kindFor(name) {
  return KIND_BY_EXTENSION[path.extname(String(name || "")).toLowerCase()] || "file";
}

function describeFile(full, name) {
  let stat;
  try { stat = fs.statSync(full); } catch { return null; }
  const kind = stat.isDirectory() ? (fs.existsSync(path.join(full, "index.html")) ? "app" : "folder") : kindFor(name);
  return {
    name,
    path: full,
    size: stat.size,
    at: stat.mtimeMs,
    kind,
    emulated: kind === "app",
    openable: kind !== "folder"
  };
}

function listApps() {
  const rows = [];
  const seen = new Set();
  const collect = dir => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.endsWith(".part")) continue;
      const full = path.join(dir, entry.name);
      if (seen.has(full)) continue;
      seen.add(full);
      const described = describeFile(full, entry.name);
      if (described) rows.push(described);
    }
  };
  collect(downloadsDir());
  // A folder inside Apps is an app the visitor unzipped or saved: it is worth
  // listing even though it is a directory, because index.html is what the
  // emulator window loads.
  collect(appsDir());
  return rows.sort((a, b) => b.at - a.at).slice(0, 300);
}

function confirmDangerous(file) {
  const answer = dialog.showMessageBoxSync(mainWindow, {
    type: "warning",
    buttons: ["Cancel", "Run it"],
    defaultId: 0,
    cancelId: 0,
    title: "Run this file?",
    message: `Run ${path.basename(file)}?`,
    detail: "This is an installer or a script. Only run files you trust — Veyra carried it, but it did not write it."
  });
  return answer === 1;
}

const viewerWindows = new Set();

function openViewer(file, kind) {
  const window = new BrowserWindow({
    width: 980,
    height: 740,
    minWidth: 520,
    minHeight: 420,
    backgroundColor: "#070a14",
    title: path.basename(file),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "renderer", "viewer-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  viewerWindows.add(window);
  window.on("closed", () => viewerWindows.delete(window));
  const url = new URL(`file://${path.join(__dirname, "renderer", "viewer.html").replace(/\\/g, "/")}`);
  url.searchParams.set("file", file);
  url.searchParams.set("kind", kind);
  url.searchParams.set("name", path.basename(file));
  window.loadURL(url.toString());
  return window;
}

function openAppWindow(app) {
  const index = path.join(app.path, "index.html");
  if (!fs.existsSync(index)) return { ok: false, error: "That folder has no index.html to open." };
  openViewer(index, "app");
  log(`▶   opened ${path.basename(app.path)} in an app window`);
  return { ok: true };
}

async function launchApp(target) {
  if (!target || !fs.existsSync(target)) return { ok: false, error: "That file is no longer there." };
  const stat = fs.statSync(target);
  const kind = stat.isDirectory() ? (fs.existsSync(path.join(target, "index.html")) ? "app" : "folder") : kindFor(target);
  if (kind === "app") return openAppWindow({ path: target });

  if (kind === "folder") {
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  }
  if (["page", "image", "video", "audio", "pdf", "text"].includes(kind)) {
    openViewer(target, kind);
    return { ok: true };
  }
  if (kind === "archive") {
    // A .zip of a web app is the common shape for "a game I downloaded", so the
    // app offers to unpack it somewhere it can run instead of just revealing it.
    const answer = dialog.showMessageBoxSync(mainWindow, {
      type: "question",
      buttons: ["Keep it zipped", "Unpack and open"],
      defaultId: 1,
      cancelId: 0,
      title: "Open this archive?",
      message: `${path.basename(target)} is an archive.`,
      detail: "Veyra can unpack it into the Veyra Apps folder and open it if it contains a web app (index.html)."
    });
    if (answer === 1) return unpackArchive(target);
    return { ok: true };
  }
  if (kind === "installer") {
    if (!confirmDangerous(target)) return { ok: false, error: "Cancelled." };
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  }
  const error = await shell.openPath(target);
  return error ? { ok: false, error } : { ok: true };
}

function unpackArchive(target) {
  // Electron ships no unzip, and adding a dependency for one button is not worth
  // it: every desktop this app runs on already has a tool that unpacks archives.
  // Windows has PowerShell's Expand-Archive, macOS has ditto, and Linux has
  // unzip for .zip and tar for everything tar-shaped.
  const name = path.basename(target, path.extname(target));
  const destination = uniquePath(appsDir(), safeFileName(name));
  let child = null;
  const extension = path.extname(target).toLowerCase();
  if (process.platform === "win32") {
    child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Expand-Archive -LiteralPath '${target.replace(/'/g, "''")}' -DestinationPath '${destination.replace(/'/g, "''")}' -Force`], { windowsHide: true, stdio: "ignore" });
  } else if (process.platform === "darwin") {
    // ditto keeps the archive's own structure and handles the metadata a zip
    // from a Mac carries, which the plain unzip would drop.
    child = spawn("ditto", ["-x", "-k", target, destination], { stdio: "ignore" });
  } else if (extension === ".zip" || extension === ".jar") {
    child = spawn("unzip", ["-q", "-o", target, "-d", destination], { stdio: "ignore" });
  } else {
    fs.mkdirSync(destination, { recursive: true });
    child = spawn("tar", ["-xf", target, "-C", destination], { stdio: "ignore" });
  }
  if (!child) return { ok: false, error: "This archive cannot be unpacked here." };
  child.on("error", () => log(`!   could not unpack ${path.basename(target)} — the unpacking tool is missing`));
  child.on("exit", code => {
    if (code === 0) {
      log(`✓   unpacked ${path.basename(target)} into Veyra Apps`);
      broadcast();
    } else {
      log(`!   could not unpack ${path.basename(target)}`);
    }
  });
  return { ok: true, unpacking: true, path: destination };
}

function sendToVeyra(target) {
  return new Promise(resolve => {
    if (!target || !fs.existsSync(target)) { resolve({ ok: false, error: "That file is no longer there." }); return; }
    const config = readConfig();
    if (!config.code || !config.secret) { resolve({ ok: false, error: "Pair this computer first — sending a file needs the relay's code." }); return; }
    let stat;
    try { stat = fs.statSync(target); } catch (error) { resolve({ ok: false, error: error.message }); return; }
    if (!stat.isFile()) { resolve({ ok: false, error: "Only a single file can be sent." }); return; }
    if (stat.size > 512 * 1024 * 1024) { resolve({ ok: false, error: "That file is larger than the 512 MB limit." }); return; }
    const base = String(config.server || DEFAULT_SERVER).replace(/\/+$/, "");
    const envelope = JSON.stringify({ name: path.basename(target), type: kindFor(target), size: stat.size });
    const url = new URL(`${base}/api/relay/share?code=${encodeURIComponent(config.code)}`);
    const request = (url.protocol === "http:" ? http : https).request(url, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": stat.size,
        "x-veyra-relay-secret": config.secret,
        "x-veyra-relay-file": envelope,
        "user-agent": `Veyra/${app.getVersion()}`
      }
    }, response => {
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => {
        let payload = null;
        try { payload = JSON.parse(body); } catch {}
        if (response.statusCode === 200 && payload?.ok) {
          log(`↑   sent ${path.basename(target)} to Veyra (${(stat.size / 1048576).toFixed(1)} MB)`);
          clipboard.writeText(payload.url || "");
          notify("Sent to Veyra", `${path.basename(target)} — the link is on your clipboard.`);
          resolve({ ok: true, ...payload });
        } else {
          resolve({ ok: false, error: payload?.error || `the server answered ${response.statusCode}` });
        }
      });
    });
    request.on("error", error => resolve({ ok: false, error: error.message }));
    request.setTimeout(300000, () => request.destroy(new Error("the upload timed out")));
    fs.createReadStream(target).pipe(request);
  });
}

// ── VPN: what exits Veyra has, and whether this session should use one ─────
// The relay is the one program that knows both sides: it holds this computer's
// pairing and it can ask the server which exits exist. So the app asks, shows
// every exit, and — the part that matters — asks a plain yes-or-no question
// before pointing a session's traffic somewhere.
async function vpnRequest(pathname, options = {}) {
  const config = readConfig();
  if (!config.code || !config.secret) throw new Error("Pair this computer first — VPN exits come from the Veyra server.");
  const base = String(config.server || DEFAULT_SERVER).replace(/\/+$/, "");
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      accept: "application/json",
      "x-veyra-relay-secret": config.secret,
      "user-agent": `Veyra/${app.getVersion()}`,
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error || `the server answered ${response.status}`);
  }
  return payload;
}

async function loadVpn() {
  state.vpn.loading = true;
  state.vpn.error = "";
  broadcast();
  try {
    const payload = await vpnRequest(`/api/relay/vpn?code=${encodeURIComponent(readConfig().code)}`);
    state.vpn = {
      loading: false,
      error: "",
      enabled: payload.enabled !== false,
      profiles: Array.isArray(payload.profiles) ? payload.profiles : [],
      connected: Boolean(payload.connected),
      profile: payload.profile || null,
      session: payload.session || null,
      note: payload.note || "",
      checkedAt: Date.now()
    };
    log(`✓   ${state.vpn.profiles.length} VPN exit${state.vpn.profiles.length === 1 ? "" : "s"} available`);
    broadcast();
    return { ok: true, ...state.vpn };
  } catch (error) {
    state.vpn = { ...state.vpn, loading: false, error: error.message, checkedAt: Date.now() };
    broadcast();
    return { ok: false, error: error.message };
  }
}

async function connectVpn(profileId) {
  if (!profileId) return { ok: false, error: "Choose an exit first." };
  const payload = await vpnRequest(`/api/relay/vpn/connect?code=${encodeURIComponent(readConfig().code)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profileId })
  }).catch(error => ({ ok: false, error: error.message }));
  if (payload.ok === false) return payload;
  log(`✓   this session now leaves through ${payload.profile?.name || profileId}`);
  await loadVpn();
  return { ok: true, ...payload };
}

async function disconnectVpn() {
  const payload = await vpnRequest(`/api/relay/vpn/disconnect?code=${encodeURIComponent(readConfig().code)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  }).catch(error => ({ ok: false, error: error.message }));
  if (payload.ok === false) return payload;
  log("✓   this session left the VPN exit");
  await loadVpn();
  return { ok: true, ...payload };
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
    backgroundColor: "#070a14",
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
    // Who fetches the new build depends on one setting. With "Update
    // automatically" ticked it is fetched and installed here, without a word to
    // anyone. Background mode counts too: there is no window on screen to
    // answer a permission screen, so it keeps updating itself as it always has.
    // Without either, nothing is downloaded until the visitor says yes — the
    // check itself is free, a download is not.
    if (available && !state.update.downloading && !state.update.ready) {
      if (autoUpdateEnabled() || hiddenUpdateWanted()) downloadUpdate({ auto: true });
    }
    return { ok: true, ...state.update, current };
  } catch (error) {
    state.update.error = `Could not check for updates: ${error.message}`;
    if (!quiet) log(`!   ${state.update.error}`);
    broadcast();
    return { ok: false, error: state.update.error, current };
  }
}

let updating = false;
async function downloadUpdate({ auto = false } = {}) {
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
    if (auto) {
      // Nobody asked for this one — the setting did — so it does not stop at
      // "ready" waiting for a click that is never coming.
      notify(`Updating Veyra to ${state.update.version}`, "It installs itself as soon as the relay is idle.");
      scheduleAutoInstall();
    } else {
      notify(`Veyra ${state.update.version} is ready`, "Open Veyra and choose Restart to update.");
      // In background mode nobody is going to open the window and press
      // Restart, so on Windows the update installs itself, silently, and Veyra
      // comes back up hidden.
      scheduleHiddenInstall();
    }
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

// Background mode on Windows: no installer window, no "Restart" button, no
// notification. The update is installed when nothing is being carried or
// downloaded, and the new copy starts hidden because the setting that makes it
// hidden lives in the config file, which the installer leaves alone.
function hiddenUpdateWanted() {
  if (process.platform !== "win32") return false;
  return Boolean(readConfig().stealth?.enabled);
}

function relayBusy() {
  return state.downloads.some(item => item.state === "downloading" || item.state === "queued");
}

let hiddenInstallTimer = null;
function scheduleHiddenInstall() {
  if (!hiddenUpdateWanted() || !state.update.ready || state.update.installing) return;
  clearTimeout(hiddenInstallTimer);
  // Try again in five minutes rather than interrupting a download in progress.
  if (relayBusy()) {
    hiddenInstallTimer = setTimeout(scheduleHiddenInstall, 5 * 60_000);
    hiddenInstallTimer.unref?.();
    return;
  }
  log("↑   background mode: installing the new build silently");
  installUpdate({ silent: true });
}

function autoUpdateEnabled() {
  return readConfig().autoUpdate === true;
}

// The same bargain as background mode, chosen in Settings instead: once the
// build is downloaded it installs itself, but not while the relay is in the
// middle of carrying a file — that would cut the file in half.
function scheduleAutoInstall() {
  if (!state.update.ready || state.update.installing) return;
  clearTimeout(hiddenInstallTimer);
  if (relayBusy()) {
    hiddenInstallTimer = setTimeout(scheduleAutoInstall, 5 * 60_000);
    hiddenInstallTimer.unref?.();
    return;
  }
  log("↑   automatic updates are on: installing the new build");
  installUpdate({ silent: true });
}

function installUpdate({ silent = false } = {}) {
  const installer = state.update.path;
  if (!installer || !fs.existsSync(installer)) return { ok: false, error: "The update has not been downloaded yet." };
  state.update.installing = true;
  broadcast();
  log("↑   closing Veyra to install the new build");
  // The installer runs on its own: this process has to exit for it to replace
  // the files it is running from. A Windows build is an .exe that installs
  // itself; a Mac build is a disk image the visitor drags Veyra out of; a Linux
  // build is an AppImage that replaces the file it was launched from.
  try {
    if (process.platform === "win32") {
      // /S installs without a window, --updated tells the installer this is an
      // upgrade, and --force-run starts the app again afterwards even though
      // the wizard never showed its Finish page. Without the last one a silent
      // update would quietly end the relay.
      const hidden = silent || hiddenUpdateWanted();
      const args = hidden ? ["/S", "--updated", "--force-run"] : [];
      spawn(installer, args, { detached: true, stdio: "ignore", windowsHide: hidden }).unref();
    } else if (process.platform === "darwin") {
      shell.openPath(installer).catch(() => {});
    } else {
      fs.chmodSync(installer, 0o755);
      spawn(installer, [], { detached: true, stdio: "ignore" }).unref();
    }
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
  // In a checkout the icons sit next to src/. In an installed app they are
  // copied into Contents/Resources/build (resources/build next to the
  // executable elsewhere) because an asar cannot be read by the tray. Without
  // that copy the tray falls back to an empty image, which is an invisible
  // icon in the corner of the screen.
  const candidates = [
    path.join(__dirname, "..", "build", name),
    path.join(process.resourcesPath || "", "build", name),
    path.join(process.resourcesPath || "", "app.asar.unpacked", "build", name)
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || "";
}

let windowBounds = null;

function windowOptions(config) {
  const stealth = config.stealth || {};
  return {
    width: windowBounds?.width || 1120,
    height: windowBounds?.height || 760,
    x: windowBounds?.x,
    y: windowBounds?.y,
    minWidth: 940,
    minHeight: 640,
    show: false,
    frame: false,
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: "#070a14",
    title: "Veyra",
    icon: iconPath("icon.png") || undefined,
    autoHideMenuBar: true,
    // A tool window is the only frameless window Windows leaves out of Alt-Tab;
    // it has to be chosen when the window is created, which is why changing the
    // setting rebuilds the window instead of just toggling a flag.
    ...(stealth.enabled && stealth.hideFromAltTab && process.platform === "win32" ? { type: "toolbar" } : {}),
    skipTaskbar: Boolean(stealth.enabled && stealth.hideFromTaskbar),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  };
}

function createWindow({ show = true } = {}) {
  const config = readConfig();
  mainWindow = new BrowserWindow(windowOptions(config));
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
  mainWindow.once("ready-to-show", () => {
    setTimeout(closeSplash, 450);
    if (show) mainWindow.show();
    state.window = { maximized: mainWindow.isMaximized(), stealth: Boolean(config.stealth?.enabled) };
    broadcast();
  });
  mainWindow.on("maximize", () => { state.window.maximized = true; broadcast(); });
  mainWindow.on("unmaximize", () => { state.window.maximized = false; broadcast(); });
  mainWindow.on("resize", () => {
    if (!mainWindow.isMaximized() && !mainWindow.isMinimized()) windowBounds = mainWindow.getBounds();
  });
  mainWindow.on("move", () => {
    if (!mainWindow.isMaximized() && !mainWindow.isMinimized()) windowBounds = mainWindow.getBounds();
  });
  // Closing the window leaves the relay running: that is the point of an app
  // that lives in the tray. In background mode there is not even a tray icon
  // left behind — the window is the only surface, and hiding it is the whole
  // gesture.
  mainWindow.on("close", event => {
    if (quitting) return;
    event.preventDefault();
    hideWindow();
  });
  mainWindow.on("blur", () => {
    const stealth = readConfig().stealth || {};
    if (stealth.enabled && stealth.hideWhenUnfocused) hideWindow();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  return mainWindow;
}

function showWindow() {
  if (!mainWindow) { createWindow({ show: true }); return; }
  mainWindow.setSkipTaskbar(Boolean(readConfig().stealth?.enabled && readConfig().stealth?.hideFromTaskbar));
  mainWindow.show();
  mainWindow.focus();
}

function hideWindow() {
  if (!mainWindow) return { ok: true };
  mainWindow.hide();
  const stealth = readConfig().stealth || {};
  if (stealth.enabled && !stealth.hideTrayIcon) {
    notify("Veyra is still running", `Press ${hotkeyLabel(stealth.hotkey)} to bring the window back.`);
  }
  return { ok: true };
}

function hotkeyLabel(accelerator) {
  return String(accelerator || "CommandOrControl+Alt+V").replace("CommandOrControl", "Ctrl").replace(/\+/g, " + ");
}

// ── the built-in browser ───────────────────────────────────────────────────
// A relay is already a program that sits on someone's computer and does work
// for a browser somewhere else. Putting a browser inside it closes the loop:
// the page loads here, on this machine's connection, with this machine's
// graphics — not on a server rendering frames for a viewer.
//
// Chromium is not free, so the app does not just switch it on. It measures the
// computer first (cores, free memory, disk, GPU, load), grades it, and then
// holds the browser to that grade: how many sessions may be open at once, how
// much memory each may count on, how much cache to allow. A machine that cannot
// carry it is told so, plainly, instead of being handed a browser that makes
// everything else slow.
//
// Sessions are folders. One relay can serve several people, and the only
// honest way to keep them apart is to give each one their own profile, their
// own cookies and their own downloads — never a shared jar.

const BROWSER_START = WEB_APP;
const BROWSER_BLANK = "about:blank";
const CAPACITY_TTL = 15000;

// Live sessions are held outside `state` because a WebContentsView cannot be
// serialized, and the window would choke on it.
const browserLive = new Map();
const browserWiredPartitions = new Set();
let capacityCache = { at: 0, plan: null };
let browserBounds = { x: 0, y: 0, width: 0, height: 0, visible: false, activeId: "" };

function userData() {
  return app.getPath("userData");
}

/**
 * Read the machine. Nothing here guesses: a value that cannot be read is left
 * out rather than filled with a made-up number, and the grade treats missing
 * numbers as unknown instead of as zero.
 */
async function probeMachine() {
  const cpus = os.cpus() || [];
  let diskFree = 0;
  let diskTotal = 0;
  try {
    const stats = await fs.promises.statfs(userData());
    diskFree = Number(stats.bavail) * Number(stats.bsize);
    diskTotal = Number(stats.blocks) * Number(stats.bsize);
  } catch {}
  let gpu = "unknown";
  try {
    const info = await app.getGPUInfo("basic");
    const devices = info?.gpuDevice || [];
    const named = devices.find(device => device?.deviceString) || devices[0];
    if (named?.deviceString) gpu = named.deviceString;
    else if (named?.vendorId) gpu = `vendor ${named.vendorId}`;
  } catch {}
  const [load = 0] = os.loadavg?.() || [];
  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel: String(cpus[0]?.model || "").replace(/\s+/g, " ").trim().slice(0, 64),
    cpuCount: cpus.length,
    memoryTotal: os.totalmem(),
    memoryFree: os.freemem(),
    diskFree,
    diskTotal,
    gpu,
    loadAvg: Number(load) || 0
  };
}

async function refreshCapacity({ force = false } = {}) {
  if (!force && capacityCache.plan && Date.now() - capacityCache.at < CAPACITY_TTL) return capacityCache.plan;
  state.browserUse.probing = true;
  broadcast();
  let plan;
  let probe = null;
  try {
    probe = await probeMachine();
    plan = gradeMachine(probe);
  } catch (error) {
    log(`!   could not measure this computer: ${error.message}`);
    plan = gradeMachine({ cpuCount: 1, memoryTotal: 0, memoryFree: 0 });
  }
  refreshCompatibility(plan, probe);
  capacityCache = { at: Date.now(), plan };
  state.browserUse.plan = plan;
  state.browserUse.checkedAt = plan.checkedAt;
  state.browserUse.probing = false;
  state.browserUse.sessions = sessionsStore.listSessions(userData());
  broadcast();
  return plan;
}

// ── compatibility mode ─────────────────────────────────────────────────────
// The capability verdict says how many sessions this PC may open. Compatibility
// mode says what shape Chromium takes so the session it does open still loads
// pages: caches trimmed, graphics acceleration off, renderers cut down. The
// choice, the level and the failures behind it are kept in one file beside the
// settings, so the next launch starts the same way instead of learning again.
function compatibilityPath() { return path.join(userData(), "compatibility.json"); }

function readCompatibilityStored() {
  try { return compatibility.parseStored(fs.readFileSync(compatibilityPath(), "utf8")); }
  catch { return compatibility.parseStored(null); }
}

function writeCompatibilityStored() {
  try {
    fs.mkdirSync(path.dirname(compatibilityPath()), { recursive: true });
    fs.writeFileSync(compatibilityPath(), JSON.stringify(compatibility.serializeStored({
      preference: compatibilityPreference,
      level: compatibilityProfile.level,
      failures: compatibilityFailures,
      cacheMB: compatibilityProfile.cacheMB
    }), null, 2));
  } catch (error) { log(`!   could not save compatibility mode: ${error.message}`); }
}

function compatibilitySummary() {
  const failed = compatibility.FAILURE_KINDS
    .map(kind => ({ kind, count: Number(compatibilityFailures[kind]) || 0 }))
    .filter(entry => entry.count > 0);
  return {
    preference: compatibilityPreference,
    level: compatibilityProfile.level,
    label: compatibilityProfile.label,
    blurb: compatibilityProfile.blurb,
    active: compatibilityProfile.active === true,
    reasons: compatibilityProfile.reasons || [],
    failed,
    restartRequired: compatibilityRestartRequired === true,
    switches: compatibilityProfile.switches || [],
    cacheMB: compatibilityProfile.cacheMB || 0
  };
}

function refreshCompatibility(plan, probe = null) {
  compatibilityProfile = compatibility.decideCompatibility({
    plan: plan || null,
    probe: probe || {},
    preference: compatibilityPreference,
    failures: compatibilityFailures,
    fallbackLevel: compatibilityProfile.level
  });
  // Switches only exist from before the first window, so a level that asks for
  // different ones is a level the next launch has to apply.
  compatibilityRestartRequired = !compatibility.sameSwitchNames(
    compatibilityProfile.switches,
    compatibilityLaunchSwitches
  );
  state.browserUse.compatibility = compatibilitySummary();
  writeCompatibilityStored();
  return state.browserUse.compatibility;
}

/**
 * The level the last run settled on, applied before Electron has a window.
 * Nothing here guesses: a missing or unreadable file means the defaults.
 */
function applyCompatibilityAtLaunch() {
  const stored = readCompatibilityStored();
  compatibilityPreference = stored.preference;
  compatibilityFailures = { ...stored.failures };
  compatibilityProfile = compatibility.profileFor(compatibility.launchLevel(stored), { cacheMB: stored.cacheMB });
  compatibilityProfile.reasons = [stored.level === "normal"
    ? "Compatibility mode is off at launch — the last run did not need it."
    : "Compatibility mode is starting at the level the last run settled on."];

  const applied = [];
  for (const entry of compatibilityProfile.switches) {
    const [name, value] = compatibility.splitSwitch(entry);
    if (!name) continue;
    try {
      if (value === undefined) app.commandLine.appendSwitch(name);
      else app.commandLine.appendSwitch(name, value);
      applied.push(name);
    } catch (error) { log(`!   could not set ${name}: ${error.message}`); }
  }
  compatibilityLaunchSwitches = applied;
  state.browserUse.compatibility = compatibilitySummary();
  if (applied.length) {
    log(`·   compatibility mode at launch — ${compatibilityProfile.label.toLowerCase()} (${applied.length} Chromium switch${applied.length === 1 ? "" : "es"})`);
  }
  return compatibilityProfile;
}

/**
 * Chromium broke on this PC. Record it, move up the ladder if the record says
 * so, and say what changed. The new level reaches a session opened now; the
 * switches reach the one after a restart.
 */
function noteCompatibilityFailure(kind) {
  if (!compatibility.FAILURE_KINDS.includes(kind)) return;
  if (compatibilityPreference === "off") return;
  const before = compatibilityProfile.level;
  compatibilityFailures = { ...compatibilityFailures, [kind]: (Number(compatibilityFailures[kind]) || 0) + 1 };
  refreshCompatibility(state.browserUse.plan, null);
  if (compatibilityProfile.level !== before) {
    log(`!   ${kind} — compatibility mode is now ${compatibilityProfile.label.toLowerCase()}${compatibilityRestartRequired ? ". Restart Veyra so Chromium starts with it" : ""}`);
  } else {
    log(`·   ${kind} recorded for compatibility mode (${compatibilityProfile.label.toLowerCase()})`);
  }
  broadcastBrowser();
}

function setCompatibilityPreference(value) {
  const preference = compatibility.normalizePreference(value);
  const changed = preference !== compatibilityPreference;
  compatibilityPreference = preference;
  // A person choosing a level is better information than an old crash count, so
  // the counters start again rather than pinning Auto to yesterday's failure.
  if (changed) compatibilityFailures = {};
  refreshCompatibility(state.browserUse.plan, null);
  log(`·   compatibility mode set to ${preference} — ${compatibilityProfile.label.toLowerCase()}`);
  broadcastBrowser();
  return { ok: true, compatibility: compatibilitySummary() };
}

function browserLiveSummary() {
  return [...browserLive.values()].map(entry => {
    const wc = entry.view.webContents;
    let canGoBack = false;
    let canGoForward = false;
    try {
      canGoBack = wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
      canGoForward = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
    } catch {}
    return {
      id: entry.id,
      name: entry.name,
      url: wc.getURL() || entry.url || "",
      title: wc.getTitle() || "",
      loading: wc.isLoading(),
      canGoBack,
      canGoForward,
      crashed: entry.crashed === true
    };
  });
}

function broadcastBrowser() {
  state.browserUse.live = browserLiveSummary();
  mainWindow?.webContents.send("browser:changed", state.browserUse);
  broadcast();
}

function normalizeUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return BROWSER_START;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  if (/^localhost(:\d+)?(\/|$)/i.test(text) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)) return `http://${text}`;
  if (/^[^\s/]+\.[^\s/]{2,}/.test(text)) return `https://${text}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

function wireBrowserDownloads(partition, id, name) {
  if (browserWiredPartitions.has(partition)) return;
  browserWiredPartitions.add(partition);
  let ses;
  try { ses = session.fromPartition(partition); } catch { return; }
  try { ses.setDownloadPath(sessionsStore.downloadsFor(userData(), id)); } catch {}
  ses.on("will-download", (_event, item) => {
    const dir = sessionsStore.downloadsFor(userData(), id);
    const target = uniquePath(dir, safeFileName(item.getFilename()));
    item.setSavePath(target);
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: safeFileName(item.getFilename()),
      path: target,
      received: 0,
      total: item.getTotalBytes() || 0,
      state: "downloading",
      at: Date.now(),
      requested: item.getURL(),
      speed: 0,
      dir,
      session: id,
      sessionName: name || id
    };
    state.downloads.unshift(entry);
    trimDownloads();
    log(`↓   ${entry.name} — into the ${entry.sessionName} session folder`);
    broadcastDownloads(true);
    let lastAt = Date.now();
    let lastBytes = 0;
    item.on("updated", (_e, status) => {
      const now = Date.now();
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes() || entry.total;
      if (now - lastAt > 400) {
        entry.speed = Math.max(0, Math.round(((entry.received - lastBytes) / (now - lastAt)) * 1000));
        lastAt = now;
        lastBytes = entry.received;
      }
      if (status === "interrupted") {
        entry.state = "failed";
        entry.error = "The download was interrupted.";
      } else if (status === "progressing") {
        entry.state = "downloading";
      }
      broadcastDownloads();
    });
    item.once("done", (_e, status) => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes() || entry.total;
      entry.speed = 0;
      if (status === "completed") {
        entry.state = "done";
        log(`✓   ${entry.name} downloaded into the ${entry.sessionName} session`);
      } else if (status === "cancelled") {
        entry.state = "cancelled";
        log(`!   ${entry.name} was cancelled`);
      } else {
        entry.state = "failed";
        entry.error = entry.error || "The download did not finish.";
      }
      state.browserUse.sessions = sessionsStore.listSessions(userData());
      broadcastDownloads(true);
      broadcast();
    });
  });
}

function wireBrowserWebContents(entry) {
  const wc = entry.view.webContents;
  const refresh = () => broadcastBrowser();
  wc.on("did-start-loading", refresh);
  wc.on("did-stop-loading", () => {
    refresh();
    const url = wc.getURL();
    if (url && url !== BROWSER_BLANK) sessionsStore.touchSession(userData(), entry.id, { url });
  });
  wc.on("did-navigate", (_event, url) => {
    entry.url = url;
    entry.crashed = false;
    sessionsStore.touchSession(userData(), entry.id, { url });
    refresh();
  });
  wc.on("did-navigate-in-page", refresh);
  wc.on("page-title-updated", refresh);
  wc.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    entry.crashed = false;
    log(`!   browser could not load ${url || "a page"} — ${description || code}`);
    refresh();
  });
  wc.on("render-process-gone", (_event, details) => {
    entry.crashed = true;
    log(`!   a browser session stopped (${details?.reason || "unknown"}) — reload it to start it again`);
    const reason = String(details?.reason || "");
    // A clean exit or a page closed on purpose is not evidence about this PC.
    if (reason && !["clean-exit", "killed"].includes(reason)) {
      noteCompatibilityFailure(reason === "oom" ? "oom" : "renderer-crash");
    }
    refresh();
  });
  // A page that stops answering is usually the page, but three of them on one
  // PC is worth trimming background work for.
  wc.on("unresponsive", () => noteCompatibilityFailure("unresponsive"));
  // Somebody else's page does not get to open windows on this desktop. A link
  // that asks for a new window is followed in the same session instead, so the
  // visit stays inside the folder it belongs to.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) wc.loadURL(url);
    else if (url) shell.openExternal(url).catch(() => {});
    return { action: "deny" };
  });
}

function applyBrowserBounds() {
  for (const entry of browserLive.values()) {
    try {
      // Several sessions can be open at once, but only one is on screen. The
      // rest keep their page alive, off-window, the way a background tab does.
      const active = !browserBounds.activeId || browserBounds.activeId === entry.id;
      if (!browserBounds.visible || !active || browserBounds.width < 80 || browserBounds.height < 80) entry.view.setVisible(false);
      else {
        entry.view.setVisible(true);
        entry.view.setBounds({
          x: Math.round(browserBounds.x),
          y: Math.round(browserBounds.y),
          width: Math.round(browserBounds.width),
          height: Math.round(browserBounds.height)
        });
      }
    } catch {}
  }
}

async function openBrowserSession(rawId) {
  const id = sessionsStore.safeId(rawId);
  if (!id) return { ok: false, error: "That session folder does not exist." };
  const existing = browserLive.get(id);
  if (existing) return { ok: true, session: browserLiveSummary().find(item => item.id === id) };

  const plan = await refreshCapacity();
  const verdict = admitSession(plan, browserLive.size, os.freemem());
  if (!verdict.ok) {
    log(`!   browser session refused — ${verdict.reason}`);
    return { ok: false, error: verdict.reason };
  }
  const record = sessionsStore.listSessions(userData()).find(item => item.id === id);
  if (!record) return { ok: false, error: "That session folder is gone. Make a new one." };

  const view = new WebContentsView({
    webPreferences: {
      partition: sessionsStore.partitionFor(id),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      backgroundThrottling: plan.tier === "ultraSlow" || plan.tier === "slow" || plan.tier === "medium",
      // Compatibility mode takes effect on the next session opened, so a person
      // who changes it sees the change without waiting for the whole app.
      ...compatibility.webPreferencesFor(compatibilityProfile, { surface: "session" })
    }
  });
  try { view.setBackgroundColor("#0a0e1a"); } catch {}
  const entry = { id, name: record.name, view, url: record.url || BROWSER_START, crashed: false };
  browserLive.set(id, entry);

  wireBrowserWebContents(entry);
  wireBrowserDownloads(sessionsStore.partitionFor(id), id, record.name);

  if (mainWindow) {
    try { mainWindow.contentView.addChildView(view); } catch (error) { log(`!   could not attach the browser: ${error.message}`); }
  }
  applyBrowserBounds();
  const first = record.url || BROWSER_START;
  view.webContents.loadURL(normalizeUrl(first)).catch(error => {
    log(`!   browser could not open ${first}: ${error.message}`);
  });
  sessionsStore.touchSession(userData(), id, { url: first });
  log(`✓   browser session “${record.name}” open — ${plan.label.toLowerCase()} on this computer`);
  broadcastBrowser();
  return { ok: true, session: browserLiveSummary().find(item => item.id === id) };
}

function closeBrowserSession(rawId, reason = "") {
  const id = sessionsStore.safeId(rawId);
  const entry = browserLive.get(id);
  if (!entry) return { ok: true };
  browserLive.delete(id);
  try {
    const url = entry.view.webContents.getURL();
    if (url && url !== BROWSER_BLANK) sessionsStore.touchSession(userData(), id, { url });
  } catch {}
  try { mainWindow?.contentView.removeChildView(entry.view); } catch {}
  try { entry.view.webContents.close(); } catch {}
  try { entry.view.webContents.destroy?.(); } catch {}
  if (reason) log(`·   browser session “${entry.name}” closed — ${reason}`);
  broadcastBrowser();
  return { ok: true };
}

function closeAllBrowserSessions(reason) {
  for (const id of [...browserLive.keys()]) closeBrowserSession(id, reason);
}

function browserAction(rawId, action, payload = {}) {
  const id = sessionsStore.safeId(rawId);
  const entry = browserLive.get(id);
  if (!entry) return { ok: false, error: "That session is not open." };
  const wc = entry.view.webContents;
  try {
    if (action === "navigate") {
      const target = normalizeUrl(payload.url);
      wc.loadURL(target).catch(error => log(`!   browser could not open ${target}: ${error.message}`));
      return { ok: true };
    }
    if (action === "back") {
      if (wc.navigationHistory?.canGoBack()) wc.navigationHistory.goBack();
      else if (wc.canGoBack()) wc.goBack();
      return { ok: true };
    }
    if (action === "forward") {
      if (wc.navigationHistory?.canGoForward()) wc.navigationHistory.goForward();
      else if (wc.canGoForward()) wc.goForward();
      return { ok: true };
    }
    if (action === "reload") {
      entry.crashed = false;
      wc.reload();
      return { ok: true };
    }
    if (action === "stop") {
      wc.stop();
      return { ok: true };
    }
    if (action === "devtools") {
      wc.openDevTools({ mode: "detach" });
      return { ok: true };
    }
    return { ok: false, error: "That is not something the browser does." };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function createBrowserSession(name) {
  const created = sessionsStore.createSession(userData(), name);
  state.browserUse.sessions = sessionsStore.listSessions(userData());
  broadcast();
  if (created.ok) log(`✓   session folder “${created.session.name}” made`);
  return created;
}

function removeBrowserSession(rawId) {
  const id = sessionsStore.safeId(rawId);
  const entry = browserLive.get(id);
  if (entry) return { ok: false, error: "Close this session before removing its folder." };
  const removed = sessionsStore.removeSession(userData(), id);
  state.browserUse.sessions = sessionsStore.listSessions(userData());
  broadcast();
  if (removed.ok) log("·   a session folder was removed");
  return removed;
}

function openBrowserFolder(rawId) {
  const dir = sessionsStore.folderFor(sessionsStore.sessionsRoot(userData()), rawId);
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: "That folder is gone." };
  shell.openPath(dir);
  return { ok: true };
}

// ── background (stealth) mode ──────────────────────────────────────────────
// Hiding an app is normally "minimise to tray". This goes further, because the
// reason to run a relay is that it should not be a thing on your screen:
// no taskbar button, no Alt-Tab entry, optionally no tray icon, no window on
// start — and a hotkey that brings it back.
let stealthRecreatePending = false;

function applyStealth({ recreate = false } = {}) {
  const config = readConfig();
  const stealth = config.stealth || {};
  state.window.stealth = Boolean(stealth.enabled);

  if (process.platform === "darwin") {
    try { stealth.enabled ? app.dock.hide() : app.dock.show(); } catch {}
  }
  mainWindow?.setSkipTaskbar(Boolean(stealth.enabled && stealth.hideFromTaskbar));

  // The tray icon is the usual way back, so hiding it is only offered together
  // with a hotkey that still works.
  if (stealth.enabled && stealth.hideTrayIcon) {
    if (tray) { tray.destroy(); tray = null; }
  } else if (!tray) {
    createTray();
  }

  globalShortcut.unregisterAll();
  if (stealth.enabled) {
    try {
      globalShortcut.register(stealth.hotkey || "CommandOrControl+Alt+V", () => showWindow());
    } catch (error) {
      log(`!   could not register the background hotkey: ${error.message}`);
    }
  }

  const needsToolWindow = Boolean(stealth.enabled && stealth.hideFromAltTab && process.platform === "win32");
  const hasToolWindow = mainWindow && mainWindow.isVisible !== undefined && mainWindow.__toolWindow === true;
  if (recreate && mainWindow && needsToolWindow !== hasToolWindow) {
    // The browser lives inside the window's view tree, so rebuilding the window
    // would take every open session with it. Close them in order first, so the
    // folders are saved rather than crashed out of.
    closeAllBrowserSessions("the window was rebuilt");
    stealthRecreatePending = true;
    windowBounds = mainWindow.getBounds();
    const wasVisible = mainWindow.isVisible();
    const old = mainWindow;
    mainWindow = null;
    try { old.destroy(); } catch {}
    createWindow({ show: wasVisible });
    mainWindow.__toolWindow = needsToolWindow;
    stealthRecreatePending = false;
    log(`✓   background mode ${stealth.enabled ? "on" : "off"} — window rebuilt`);
  }
  broadcast();
  return { ok: true, stealth: state.window.stealth };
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
    { label: "Open Veyra", click: () => showWindow() },
    { label: state.running ? "Stop the relay" : "Start the relay", click: () => (state.running ? stopRelay() : startRelay()) },
    { label: "Copy pairing link", enabled: Boolean(state.link), click: () => { if (state.link) clipboard.writeText(state.link); } },
    { label: "Open downloads", click: () => shell.openPath(downloadsDir()) },
    { type: "separator" },
    { label: "Background mode", type: "checkbox", checked: Boolean(readConfig().stealth?.enabled), click: () => {
      const config = readConfig();
      writeConfig({ stealth: { enabled: !config.stealth?.enabled } });
      applyStealth({ recreate: true });
    } },
    { label: "Quit", click: () => { quitting = true; stopRelay(); app.quit(); } }
  ]));
}

// ── the menu bar on a Mac ──────────────────────────────────────────────────
// An app with no menu bar is not a Mac app. Cmd+C, Cmd+V, Cmd+Z and Cmd+Q are
// menu items, not keys the window handles itself, so without this a text field
// in the window is somewhere you cannot paste into and Cmd+Q does nothing.
function createApplicationMenu() {
  if (process.platform !== "darwin") return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: APP_NAME,
      submenu: [
        { role: "about", label: `About ${APP_NAME}` },
        { type: "separator" },
        { role: "hide", label: `Hide ${APP_NAME}` },
        { role: "hideOthers", label: "Hide Others" },
        { role: "unhide", label: "Show All" },
        { type: "separator" },
        { role: "quit", label: `Quit ${APP_NAME}` }
      ]
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" }
  ]));
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    copyright: "Veyra",
    credits: "The relay on this computer: pairing, downloads, apps and session folders.",
    iconPath: iconPath("icon.png") || undefined
  });
}

function createTray() {
  // The menu bar is not a place for a coloured square. macOS wants a template
  // image — a shape carried in its alpha channel — and paints it black or white
  // to suit the menu bar behind it; a colour icon there looks like a sticker.
  const template = process.platform === "darwin";
  const file = template ? iconPath("trayTemplate.png") : iconPath("tray.png");
  let image = nativeImage.createFromPath(file || iconPath("icon.png") || "");
  if (template && !image.isEmpty()) {
    image = image.resize({ width: 18, height: 18 });
    image.setTemplateImage(true);
  }
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.on("click", () => showWindow());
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
  ipcMain.handle("app:state", () => ({
    ...state,
    config: readConfig(),
    logs: state.logs.slice(-300),
    downloads: state.downloads.map(publicDownload),
    version: app.getVersion(),
    platform: process.platform,
    hostname: os.hostname(),
    downloadsDir: downloadsDir(),
    hotkeyLabel: hotkeyLabel(readConfig().stealth?.hotkey)
  }));
  ipcMain.handle("app:logs", () => state.logs.slice(-400));
  ipcMain.handle("config:save", (_event, patch) => {
    let next = patch || {};
    // A relay pointed at an address it cannot open reports "Not paired" forever,
    // so a server value is checked before it is written rather than after.
    if (next.server !== undefined) {
      const checked = normalizeServerText(next.server);
      if (checked.error) return { ok: false, error: checked.error, config: readConfig() };
      next = { ...next, server: checked.value };
    }
    const config = writeConfig(next);
    if (patch && patch.startWithWindows !== undefined) applyLoginItem(config);
    if (patch && patch.stealth !== undefined) applyStealth({ recreate: true });
    state.config = config;
    broadcast();
    return { ok: true, config };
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
    if (state.link) clipboard.writeText(state.link);
    return { ok: Boolean(state.link), link: state.link };
  });
  ipcMain.handle("shell:open-downloads", () => shell.openPath(downloadsDir()));
  ipcMain.handle("shell:open-apps", () => shell.openPath(appsDir()));
  ipcMain.handle("shell:open-path", (_event, target) => {
    if (!target || !fs.existsSync(target)) return { ok: false, error: "That file is no longer there." };
    return { ok: true, error: shell.openPath(target) };
  });
  ipcMain.handle("shell:show-path", (_event, target) => { if (target) shell.showItemInFolder(target); return { ok: true }; });
  ipcMain.handle("clipboard:write", (_event, text) => { clipboard.writeText(String(text || "")); return { ok: true }; });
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
  ipcMain.handle("update:accept", async () => {
    const download = await downloadUpdate();
    if (!download.ok) return download;
    // A download in flight is not a reason to refuse, just to wait: the update
    // goes in as soon as the relay is quiet again.
    if (relayBusy()) { scheduleAutoInstall(); return { ok: true, scheduled: true }; }
    return installUpdate({ silent: true });
  });
  ipcMain.handle("update:open-page", () => { shell.openExternal(`https://github.com/${UPDATE_REPO}/releases/tag/${UPDATE_TAG}`); return { ok: true }; });
  ipcMain.handle("relay:machines", () => loadMachines());

  ipcMain.handle("downloads:fetch", (_event, url) => fetchFile(url));
  ipcMain.handle("downloads:pause", (_event, id) => pauseDownload(id));
  ipcMain.handle("downloads:resume", (_event, id) => resumeDownload(id));
  ipcMain.handle("downloads:cancel", (_event, id) => cancelDownload(id));
  ipcMain.handle("downloads:remove", (_event, id) => removeDownload(id));
  ipcMain.handle("downloads:clear", () => clearFinishedDownloads());
  ipcMain.handle("downloads:list", () => state.downloads.map(publicDownload));

  ipcMain.handle("apps:list", () => listApps());
  ipcMain.handle("apps:launch", (_event, target) => launchApp(target));
  ipcMain.handle("apps:send", (_event, target) => sendToVeyra(target));

  // The viewer window is separate and gets its own four verbs, so a page that
  // happens to be open in it cannot reach the relay's controls.
  ipcMain.handle("viewer:read", (_event, target) => {
    if (!target || !fs.existsSync(target)) return { ok: false, error: "That file is no longer there." };
    try {
      const stat = fs.statSync(target);
      if (stat.size > 2 * 1024 * 1024) {
        const full = fs.readFileSync(target, "utf8");
        return { ok: true, text: full.slice(0, 2 * 1024 * 1024), size: stat.size, truncated: true };
      }
      return { ok: true, text: fs.readFileSync(target, "utf8"), size: stat.size, truncated: false };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("viewer:reveal", (_event, target) => { if (target) shell.showItemInFolder(target); return { ok: true }; });
  ipcMain.handle("viewer:openExternal", async (_event, target) => {
    if (!target || !fs.existsSync(target)) return { ok: false, error: "That file is no longer there." };
    if (["exe", "msi", "bat", "cmd", "ps1"].includes(path.extname(target).slice(1).toLowerCase())) {
      if (!confirmDangerous(target)) return { ok: false, error: "Cancelled." };
    }
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("viewer:send", (_event, target) => sendToVeyra(target));
  ipcMain.handle("viewer:copy", (_event, text) => { clipboard.writeText(String(text || "")); return { ok: true }; });

  // The browser: measure the machine, keep the folders, drive the view.
  ipcMain.handle("capacity:probe", (_event, force) => refreshCapacity({ force: force === true }).then(plan => ({ ok: true, plan, sessions: state.browserUse.sessions })));
  ipcMain.handle("compatibility:state", () => compatibilitySummary());
  ipcMain.handle("compatibility:set", (_event, preference) => setCompatibilityPreference(preference));
  ipcMain.handle("compatibility:restart", () => {
    // A restart is the only way Chromium reads its switches again. The relay is
    // stopped first so the child does not outlive the window and answer twice.
    log("·   restarting to apply compatibility mode");
    quitting = true;
    try { stopRelay(); } catch {}
    app.relaunch();
    app.quit();
    return { ok: true };
  });
  ipcMain.handle("sessions:list", async () => {
    await refreshCapacity();
    state.browserUse.sessions = sessionsStore.listSessions(userData());
    broadcast();
    return state.browserUse.sessions;
  });
  ipcMain.handle("sessions:create", (_event, name) => createBrowserSession(name));
  ipcMain.handle("sessions:remove", (_event, id) => removeBrowserSession(id));
  ipcMain.handle("sessions:folder", (_event, id) => openBrowserFolder(id));
  ipcMain.handle("sessions:rename", (_event, id, name) => {
    const clean = String(name || "").trim().slice(0, 48);
    if (!clean) return { ok: false, error: "A session needs a name." };
    sessionsStore.touchSession(userData(), id, { name: clean });
    const entry = browserLive.get(sessionsStore.safeId(id));
    if (entry) entry.name = clean;
    state.browserUse.sessions = sessionsStore.listSessions(userData());
    broadcastBrowser();
    return { ok: true };
  });
  ipcMain.handle("browser:open", (_event, id) => openBrowserSession(id));
  ipcMain.handle("browser:close", (_event, id) => closeBrowserSession(id, "closed from the window"));
  ipcMain.handle("browser:navigate", (_event, id, url) => browserAction(id, "navigate", { url }));
  ipcMain.handle("browser:back", (_event, id) => browserAction(id, "back"));
  ipcMain.handle("browser:forward", (_event, id) => browserAction(id, "forward"));
  ipcMain.handle("browser:reload", (_event, id) => browserAction(id, "reload"));
  ipcMain.handle("browser:stop", (_event, id) => browserAction(id, "stop"));
  ipcMain.handle("browser:devtools", (_event, id) => browserAction(id, "devtools"));
  ipcMain.handle("browser:bounds", (_event, bounds) => {
    if (!bounds || typeof bounds !== "object") return { ok: false };
    if (bounds.id) {
      browserBounds.activeId = sessionsStore.safeId(bounds.id);
      state.browserUse.activeId = browserBounds.activeId;
    }
    browserBounds = {
      x: Number(bounds.x) || 0,
      y: Number(bounds.y) || 0,
      width: Math.max(0, Number(bounds.width) || 0),
      height: Math.max(0, Number(bounds.height) || 0),
      visible: bounds.visible !== false,
      activeId: browserBounds.activeId
    };
    applyBrowserBounds();
    return { ok: true };
  });
  ipcMain.handle("browser:useState", () => state.browserUse);
  ipcMain.handle("browser:active", (_event, id) => {
    const clean = sessionsStore.safeId(id);
    if (!browserLive.has(clean)) return { ok: false, error: "That session is not open." };
    browserBounds.activeId = clean;
    state.browserUse.activeId = clean;
    applyBrowserBounds();
    broadcastBrowser();
    return { ok: true };
  });

  ipcMain.handle("vpn:list", () => loadVpn());
  ipcMain.handle("vpn:connect", (_event, profileId) => connectVpn(profileId));
  ipcMain.handle("vpn:disconnect", () => disconnectVpn());

  ipcMain.handle("window:minimize", () => { mainWindow?.minimize(); return { ok: true }; });
  ipcMain.handle("window:maximize", () => {
    if (!mainWindow) return { ok: false };
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
    return { ok: true, maximized: mainWindow.isMaximized() };
  });
  ipcMain.handle("window:hide", () => hideWindow());
  ipcMain.handle("window:close", () => hideWindow());
  ipcMain.handle("window:quit", () => { quitting = true; stopRelay(); app.quit(); return { ok: true }; });
  ipcMain.handle("window:state", () => ({
    maximized: Boolean(mainWindow?.isMaximized()),
    visible: Boolean(mainWindow?.isVisible()),
    stealth: Boolean(readConfig().stealth?.enabled)
  }));
}

function applyLoginItem(config) {
  const enabled = Boolean(config.startWithWindows);
  // Linux has no login-item API in Electron, so the autostart entry is written
  // the way every desktop on Linux expects to find one. Removing the file is
  // how it is turned off; leaving a stale entry would start an app the visitor
  // has already told not to start.
  if (process.platform === "linux") {
    try {
      const dir = path.join(app.getPath("home"), ".config", "autostart");
      const file = path.join(dir, "veyra-relay.desktop");
      if (!enabled) { fs.rmSync(file, { force: true }); return; }
      fs.mkdirSync(dir, { recursive: true });
      const exec = process.env.APPIMAGE || process.execPath;
      fs.writeFileSync(file, [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Veyra",
        `Exec="${exec}" --hidden`,
        "X-GNOME-Autostart-enabled=true",
        "Terminal=false",
        ""
      ].join("\n"));
    } catch {}
    return;
  }
  try {
    // macOS records the login item and starts the app with no arguments, so
    // the app has to decide for itself to come up quiet (config.startHidden).
    // Windows can be told both things.
    const settings = { openAtLogin: enabled };
    if (process.platform === "win32") {
      settings.openAsHidden = true;
      settings.args = ["--hidden"];
    }
    app.setLoginItemSettings(settings);
  } catch {}
}

// ── veyra:// links ─────────────────────────────────────────────────────────
// Web Veyra (GitHub Pages, phone, any browser) cannot start a program, but it
// can open a link the operating system routes here. The app therefore opens
// itself, pairs with the session in the link, and starts a Chromium tab on this
// computer. Credentials only ever go to a Veyra-looking HTTPS server, and a
// link that would replace an existing pairing asks first.
const DEEP_LINK_SCHEME = "veyra";
const TRUSTED_SERVER = /(^|\.)(onrender\.com|fly\.dev|up\.railway\.app|railway\.app|koyeb\.app|zeabur\.app|veyra\.dev)$/i;
let pendingDeepLink = "";

function parseDeepLink(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return null; }
  if (url.protocol !== DEEP_LINK_SCHEME + ":") return null;
  const params = url.searchParams;
  const code = params.get("code") || "";
  const secret = params.get("secret") || "";
  const ok = value => /^[A-Za-z0-9_-]{8,80}$/.test(value);
  let server = "";
  const rawServer = params.get("server") || "";
  if (rawServer) {
    try {
      const s = new URL(rawServer);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(s.hostname);
      if (!s.username && !s.password && ((s.protocol === "https:" && TRUSTED_SERVER.test(s.hostname)) || (local && s.protocol === "http:"))) server = s.origin;
    } catch {}
  }
  let target = "";
  try {
    const t = new URL(params.get("url") || "");
    if (/^https?:$/.test(t.protocol) && !t.username && !t.password) target = t.toString();
  } catch {}
  return { code: ok(code) ? code : "", secret: ok(secret) ? secret : "", server, url: target };
}

async function handleDeepLink(raw) {
  const link = parseDeepLink(raw);
  if (!link) { log("!   ignored a veyra:// link that was not valid"); return { ok: false }; }
  if (!app.isReady()) { pendingDeepLink = raw; return { ok: true, queued: true }; }
  showWindow();
  const current = readConfig();
  if (link.code && link.secret) {
    const changes = current.code && current.code !== link.code;
    if (changes && mainWindow) {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: "question", buttons: ["Yes", "No"], defaultId: 0, cancelId: 1,
        message: "Connect this computer to a different Veyra session?",
        detail: "A Veyra page asked this app to pair with its session. Choose No if you did not just click Open in Veyra Chromium."
      });
      if (answer.response !== 0) { log("·   veyra:// pairing declined"); return { ok: false, declined: true }; }
    }
    if (!current.code || changes || current.secret !== link.secret) {
      state.config = writeConfig({ code: link.code, secret: link.secret, server: link.server || current.server });
      stopRelay();
      broadcast();
      log("✓   paired from a veyra:// link");
    }
    if (!state.running) startRelay();
  } else if (!current.code) {
    log("!   veyra:// link carried no pairing and this computer is not paired yet");
  }
  if (link.url) {
    let sessions = sessionsStore.listSessions(userData());
    let record = sessions[0];
    if (!record) { const made = createBrowserSession("Veyra Chromium"); record = made.ok ? made.session : null; }
    if (record) {
      sessionsStore.touchSession(userData(), record.id, { url: link.url });
      const live = browserLive.get(record.id);
      if (live) live.view.webContents.loadURL(link.url).catch(() => {});
      else await openBrowserSession(record.id);
      mainWindow?.webContents.send("deeplink:browser", record.id);
    }
  }
  return { ok: true };
}

function registerDeepLinkScheme() {
  try {
    if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [require("node:path").resolve(process.argv[1])]);
    else app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  } catch (error) { log(`!   could not register veyra:// links: ${error.message}`); }
}
const linkFromArgv = argv => (argv || []).find(arg => typeof arg === "string" && arg.toLowerCase().startsWith(DEEP_LINK_SCHEME + "://")) || "";

// ── lifecycle ──────────────────────────────────────────────────────────────
// Compatibility mode has to be decided before the first window exists, because
// Electron reads command-line switches only at startup.
applyCompatibilityAtLaunch();

// A GPU process that died is the clearest sign the graphics card is the
// problem, so one is enough to stop using it. Other process types are the
// app's own business and are left alone.
app.on("child-process-gone", (_event, details) => {
  if (details?.type !== "GPU") return;
  const reason = String(details.reason || "");
  if (!["crashed", "oom", "launch-failed", "integrity-failure", "abnormal-exit"].includes(reason)) return;
  noteCompatibilityFailure("gpu");
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const link = linkFromArgv(argv);
    if (link) handleDeepLink(link); else showWindow();
  });
  // macOS delivers links as an event, possibly before the app is ready.
  app.on("open-url", (event, url) => { event.preventDefault(); handleDeepLink(url); });

  app.whenReady().then(() => {
    app.setAppUserModelId("com.veyra.relay");
    state.version = app.getVersion();
    state.update.current = app.getVersion();
    const config = readConfig();
    state.config = config;
    detectBrowser(config);
    applyLoginItem(config);
    registerIpc();
    registerDeepLinkScheme();
    pendingDeepLink = pendingDeepLink || linkFromArgv(process.argv);
    const quiet = process.argv.includes("--hidden") || Boolean(config.startHidden);
    if (!quiet) createSplash();
    createWindow({ show: false });
    // Measure this computer once at start so the Browser tab opens with a
    // verdict already in hand instead of a spinner.
    refreshCapacity().catch(() => {});
    mainWindow.__toolWindow = Boolean(config.stealth?.enabled && config.stealth?.hideFromAltTab && process.platform === "win32");
    createApplicationMenu();
    // In an installed copy the .icns is already the Dock icon; run from a
    // checkout, the Dock would show Electron's own mark instead.
    if (process.platform === "darwin" && app.dock) {
      const mark = iconPath("icon.png");
      if (mark) { try { app.dock.setIcon(mark); } catch {} }
    }
    createTray();
    applyStealth();
    mainWindow.once("ready-to-show", () => {
      // Background mode is a promise that launching the app does not put a
      // window on screen; the hotkey and the tray are how it comes back.
      if (!quiet && !config.stealth?.enabled) mainWindow.show();
    });
    watchDownloads();
    watchVeyraDownloads();
    if (pendingDeepLink) { const link = pendingDeepLink; pendingDeepLink = ""; setTimeout(() => handleDeepLink(link), 800); }
    // Only a configured relay starts on its own; a fresh install opens the
    // window so the visitor can paste the command. Once paired, the relay is
    // running whenever the app is — "start it as soon as Veyra starts" — and it
    // keeps running through every session that ends.
    if (config.code && config.secret) {
      startRelay();
      loadVpn();
    }
    loadMachines();
    setTimeout(() => checkForUpdate({ quiet: true }), 4000);
    // Once a minute: the manifest is a few hundred bytes, and a build that
    // ships a fix should reach a relay quickly rather than within six hours.
    // A check that finds nothing costs nothing; a download only happens when
    // the setting allows it or the visitor says yes.
    const updateTick = setInterval(() => checkForUpdate({ quiet: true }), 60_000);
    updateTick.unref?.();
    setInterval(() => loadMachines(), 60_000).unref?.();
  });

  app.on("activate", () => { showWindow(); });
  app.on("before-quit", () => { quitting = true; closeAllBrowserSessions("the relay is quitting"); stopRelay(); });
  app.on("will-quit", () => { globalShortcut.unregisterAll(); });
  app.on("window-all-closed", () => { /* the tray keeps the app alive */ });
}

module.exports = { parseCredentials, defaultConfig, parseDeepLink };
