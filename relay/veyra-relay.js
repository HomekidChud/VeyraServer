#!/usr/bin/env node
"use strict";

/**
 * Veyra Relay — run this on your own computer.
 *
 * Some sites refuse Veyra because they do not like the address it fetches
 * from. Veyra Relay asks nothing of your network except the requests you were
 * already making: it holds a quiet connection open, and when a site has just
 * refused Veyra, the proxy sends that one request here so it leaves from your
 * own connection instead.
 *
 * Usage:
 *   node veyra-relay.js --code <CODE> --secret <SECRET>
 *   node veyra-relay.js --code <CODE> --secret <SECRET> --server https://veyraserver-xscy.onrender.com
 *
 * Copy the whole command from Veyra: Settings → Veyra VPN → Veyra Relay →
 * Copy command. It already carries this session's code and secret, which is
 * why both flags are required — the code alone names a session but proves
 * nothing.
 *
 * Press Ctrl+C to stop. Nothing runs in the background once it exits.
 *
 * The relay has no session limit. It keeps working while this program runs —
 * across browser reloads, new Veyra sessions and server restarts — and the
 * proxy simply stops using it the moment it stops polling. The only way to end
 * it early is to stop it here or revoke it in Settings → Veyra VPN.
 * Requires Node 18 or newer (no dependencies).
 *
 * While it runs, the relay prints a pairing link. Opening that link on another
 * computer shows the exact command to run there, so a second machine can carry
 * requests for the same session without copying the code by hand. Treat the
 * link as a secret: whoever holds the code can answer for that session.
 *
 * Relay is a paid feature. The server checks the plan of the account that owns
 * the session this code belongs to, and answers 402 when that plan does not
 * include it; the relay then explains what happened and stops instead of
 * retrying forever. An administrator account always has it.
 */

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const tls = require("node:tls");
const zlib = require("node:zlib");

const DEFAULT_SERVER = "https://veyraserver-xscy.onrender.com";
// A relay-only session sends the whole page through here — the document, every
// script, stylesheet, image, XHR and media segment — so the default has to be
// wide enough that assets do not queue behind each other. Each poller is one
// idle HTTP request.
// A relay-only session sends every asset through here, so the number of idle
// requests is the page's real parallelism: a page with sixty images behind six
// pollers arrives ten deep, and the visitor watches a strip of grey boxes. The
// long polls are cheap (they are unanswered requests), so keep far more of them
// than there are things to fetch.
const POLLERS = Number(process.env.VEYRA_RELAY_POLLERS || 48);
// One socket instead of a poll per request. Polling stays as the fallback.
const TUNNEL_ENABLED = !/^(0|off|no|false)$/i.test(String(process.env.VEYRA_RELAY_TUNNEL || "1"));
// A socket is not always a socket all the way. Clouds and office proxies close a
// long-lived WebSocket after a fixed time even while both ends are talking: this
// one is killed every 25-40 s with no close frame. A drop is therefore treated
// as what it is — a reconnect — rather than as a fault to back off from: the
// relay keeps the socket, reopens it in a couple of hundred milliseconds, and
// never reruns a job twice because the server re-queued it in the gap.
// A relayed answer is a whole response, and a game engine is not a document:
// poxel.io ships a 25.4 MB wasm file and an 8.5 MB data archive, so the old
// 12 MiB ceiling made it impossible to load. 64 MiB covers an ordinary engine
// payload while still refusing something that would exhaust a small machine.
const MAX_BODY_BYTES = Number(process.env.VEYRA_RELAY_MAX_BYTES || 64 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Number(process.env.VEYRA_RELAY_TIMEOUT_MS || 20000);
// Past this an answer is not sent as one WebSocket frame of base64 JSON: it is
// posted to /api/relay/result as raw bytes with a small envelope, because a
// 34 MB frame either gets refused or blocks every job queued behind it.
const BIG_RESULT_BYTES = Number(process.env.VEYRA_RELAY_BIG_RESULT_BYTES || 6 * 1024 * 1024);
// How long a request may spend fetching a large asset. The server asks for this
// per job (`deadlineMs`); the default matches its asset budget.
const ASSET_TIMEOUT_MS = Number(process.env.VEYRA_RELAY_ASSET_TIMEOUT_MS || 120000);
// Sites negotiate a WebSocket differently for a browser than for a script, and
// some (Cloudflare-fronted ones especially) refuse the upgrade outright without
// a browser user-agent. Sockets carry the same one a page here would.
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
// Some sites answer a plain HTTP client with a JavaScript challenge no amount of
// waiting can clear; only a browser can. The relay already runs on the visitor's
// own computer, so it can drive that computer's browser instead of asking Veyra
// to start one: the page is then loaded from the same connection, with the same
// cookies, and Veyra only displays the result. Off unless a browser is found;
// VEYRA_RELAY_BROWSER=0 / --no-browser disables it.
const BROWSER_MODE = !/^(?:0|off|no|false)$/i.test(String(arg("browser", process.env.VEYRA_RELAY_BROWSER || "auto")));
let BROWSER_VISIBLE = /^(?:1|on|yes|true|visible)$/i.test(String(arg("browser-window", process.env.VEYRA_RELAY_BROWSER_VISIBLE || "")));
const BROWSER_TIMEOUT_MS = Number(process.env.VEYRA_RELAY_BROWSER_TIMEOUT_MS || 25000);

function arg(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1]) return String(process.argv[index + 1]).trim();
  const inline = process.argv.find(value => value.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3).trim() : fallback;
}

const code = arg("code", process.env.VEYRA_RELAY_CODE || "");
// Issued once, beside the code. It proves this program was started from a
// session the caller created, so a leaked session id cannot join a relay.
const secret = arg("secret", process.env.VEYRA_RELAY_SECRET || "");
const server = arg("server", process.env.VEYRA_RELAY_SERVER || DEFAULT_SERVER).replace(/\/+$/, "");

function say(line) {
  process.stdout.write(`${new Date().toLocaleTimeString()}  ${line}\n`);
}

function isPrivate(host) {
  const name = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!name) return true;
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local") || name.endsWith(".internal")) return true;
  if (/^127\./.test(name) || /^10\./.test(name) || /^192\.168\./.test(name) || /^169\.254\./.test(name)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(name)) return true;
  if (/^0\./.test(name)) return true;
  if (name === "::1" || /^(?:fc|fd|fe80)/.test(name)) return true;
  return false;
}

function allowedTarget(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (url.username || url.password) return null;
  if (isPrivate(url.hostname)) return null;
  return url;
}

// One cookie jar per host, kept here rather than at Veyra: a challenge cookie
// is bound to this connection and this browser, so it belongs on this computer.
// It also means the document the browser solved keeps working for the scripts,
// stylesheets and XHR that follow it.
const cookieJar = new Map();

function jarFor(host) {
  const key = String(host || "").toLowerCase();
  if (!cookieJar.has(key)) cookieJar.set(key, new Map());
  return cookieJar.get(key);
}

function cookieHeaderFor(host) {
  const jar = cookieJar.get(String(host || "").toLowerCase());
  if (!jar || !jar.size) return "";
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * Join this computer's cookies with the ones Veyra already had.
 *
 * Veyra keeps its own cookie jar for the session, so by the time a page loads
 * its assets it is already sending a cookie header — usually `__cf_bm`, which
 * Cloudflare sets on the first challenge. The relay's jar is the only place
 * the solved `cf_clearance` lives, and it used to be attached only when Veyra
 * sent nothing at all. So from the second request onward the clearance was
 * dropped, every script and image was challenged again, and the site arrived
 * with "Just a moment…" documents where its JavaScript should have been.
 * Nothing in either jar may be thrown away: a name in both keeps this
 * computer's value, because that is the one the site last handed out here.
 */
function mergeCookieHeaders(preferred, existing) {
  const pairs = new Map();
  const absorb = (header, overwrite) => {
    for (const part of String(header || "").split(";")) {
      const index = part.indexOf("=");
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      if (!name) continue;
      if (overwrite || !pairs.has(name)) pairs.set(name, part.slice(index + 1).trim());
    }
  };
  absorb(existing, true);
  absorb(preferred, true);
  return [...pairs].map(([name, value]) => `${name}=${value}`).join("; ");
}

function rememberCookies(host, setCookieList) {
  const jar = jarFor(host);
  for (const line of setCookieList || []) {
    const [pair, ...attributes] = String(line).split(";");
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    const expired = attributes.some(attribute => /^\s*max-age\s*=\s*0\s*$/i.test(attribute))
      || attributes.some(attribute => /^\s*expires\s*=/i.test(attribute) && Date.parse(attribute.split("=").slice(1).join("=")) < Date.now());
    if (!name || expired) jar.delete(name);
    else jar.set(name, value);
  }
}

// ── live sockets ────────────────────────────────────────────────────────────
// A WebSocket is not a request. Veyra sends `ws-open` once, then frames flow in
// both directions for as long as the page keeps the socket: `ws-send` going out,
// `ws-frame` coming back. The socket itself lives here, so the site sees this
// computer — its address, its cookies, its session — and not Veyra's.

const liveSockets = new Map();     // channel id → MiniSocket
const frameBatches = new Map();    // channel id → { items, timer }

function socketTarget(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return null; }
  if (!/^wss?:$/.test(url.protocol)) return null;
  if (url.username || url.password) return null;
  if (isPrivate(url.hostname)) return null;
  return url;
}

function deliverSocket(id, payload) {
  return answer({}, { id, ...payload }).catch(error => {
    say(`!   socket frame not delivered (${error && error.message || error})`);
  });
}

/**
 * Frames arrive in bursts — a game sends a dozen in one tick — and one HTTP
 * round trip each would cost more than the frames themselves. Eight
 * milliseconds of batching turns the burst into a single uplink.
 */
function queueFrame(id, frame) {
  let batch = frameBatches.get(id);
  if (!batch) { batch = { items: [], timer: null }; frameBatches.set(id, batch); }
  batch.items.push(frame);
  if (batch.timer) return;
  batch.timer = setTimeout(() => {
    batch.timer = null;
    const items = batch.items;
    batch.items = [];
    if (!items.length) return;
    if (items.length === 1) deliverSocket(id, items[0]);
    else deliverSocket(id, { kind: "ws-frames", frames: items });
  }, 8);
}

// ── live event streams ──────────────────────────────────────────────────────
// Server-sent events are the other thing a request/response pipe cannot carry:
// the answer starts arriving immediately and never really finishes. Effectively
// ChatGPT's replies, notifications, live logs and progress bars all arrive this
// way, and buffering them means the page sits blank until the stream ends — or
// times out. So the relay opens the stream here and forwards each chunk as it
// lands.

const liveStreams = new Map(); // channel id → AbortController

function closeEventStream(job) {
  const controller = liveStreams.get(job.id);
  if (controller) {
    try { controller.abort(); } catch {}
    liveStreams.delete(job.id);
  }
  return { __silent: true };
}

async function openEventStream(job) {
  const target = allowedTarget(job.url);
  if (!target) return { id: job.id, kind: "stream-error", error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const headers = { ...(job.headers || {}) };
  // Streams and socket upgrades are requests too, and a challenge checks the
  // same clearance on them. Replacing instead of merging would leave a live
  // game or event feed refused while the page itself looked fine.
  const sticky = cookieHeaderFor(target.hostname);
  if (sticky) {
    headers.cookie = mergeCookieHeaders(sticky, headers.cookie || headers.Cookie || "");
    delete headers.Cookie;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(target.href, {
      method: job.method || "GET",
      headers,
      body: job.body ? Buffer.from(job.body, "base64") : undefined,
      redirect: "manual",
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    return { id: job.id, kind: "stream-error", error: String(error && error.message || error), errorCode: "DEVICE_RELAY_ERROR" };
  }
  clearTimeout(timer);
  const outHeaders = {};
  response.headers.forEach((value, name) => {
    const lower = String(name).toLowerCase();
    if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) return;
    outHeaders[lower] = value;
  });
  rememberCookies(target.hostname, response.headers.getSetCookie ? response.headers.getSetCookie() : []);
  liveStreams.set(job.id, controller);
  respond(target.href, response.status, 0, 0);
  // Pump in the background: the handshake answer goes back now, and chunks
  // follow one uplink at a time, which is also the backpressure — a slow reader
  // on the other side simply means the next chunk is not read yet.
  (async () => {
    try {
      const reader = response.body?.getReader();
      if (!reader) { deliverSocket(job.id, { kind: "stream-end" }); return; }
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          await answer({}, { id: job.id, kind: "stream-chunk", dataB64: Buffer.from(value).toString("base64") });
        }
      }
      liveStreams.delete(job.id);
      deliverSocket(job.id, { kind: "stream-end" });
    } catch (error) {
      liveStreams.delete(job.id);
      deliverSocket(job.id, { kind: "stream-error", error: String(error && error.message || error) });
    }
  })();
  return { id: job.id, kind: "stream-open", status: response.status, statusText: response.statusText, headers: outHeaders };
}

async function openSiteSocket(job) {
  const target = socketTarget(job.url);
  if (!target) return { id: job.id, kind: "ws-error", error: "That address is not a public web socket.", errorCode: "DEVICE_TARGET_REFUSED" };
  const headers = { ...(job.headers || {}) };
  // Streams and socket upgrades are requests too, and a challenge checks the
  // same clearance on them. Replacing instead of merging would leave a live
  // game or event feed refused while the page itself looked fine.
  const sticky = cookieHeaderFor(target.hostname);
  if (sticky) {
    headers.cookie = mergeCookieHeaders(sticky, headers.cookie || headers.Cookie || "");
    delete headers.Cookie;
  }
  if (!headers.origin) headers.origin = `${target.protocol === "wss:" ? "https" : "http"}://${target.host}`;
  if (!headers["user-agent"]) headers["user-agent"] = USER_AGENT;
  try {
    const socket = await MiniSocket.connect(target.href, headers, {
      protocols: job.protocols || [],
      what: target.host,
      timeout: 15000
    });
    liveSockets.set(job.id, socket);
    socket.on({
      message: text => queueFrame(job.id, { kind: "ws-frame", text }),
      binary: buffer => queueFrame(job.id, { kind: "ws-frame", dataB64: buffer.toString("base64") }),
      close: () => {
        liveSockets.delete(job.id);
        const info = socket.closeInfo || { code: 1000, reason: "" };
        deliverSocket(job.id, { kind: "ws-close", closeCode: info.code, reason: info.reason });
      }
    });
    respond(target.href, 101, 0, 0);
    return { id: job.id, kind: "ws-open", protocol: socket.protocol || "" };
  } catch (error) {
    say(`!   ${target.host} — ${error && error.message || error}`);
    return { id: job.id, kind: "ws-error", error: String(error && error.message || error), errorCode: "DEVICE_WS_ERROR" };
  }
}

function sendSiteFrame(job) {
  const socket = liveSockets.get(job.id);
  if (!socket || socket.closed) {
    // The page is typing into a socket the site already closed. Tell it once
    // rather than swallowing the send, or the page waits forever.
    deliverSocket(job.id, { kind: "ws-close", closeCode: 1000, reason: "The socket is no longer open." });
    return { __silent: true };
  }
  if (job.dataB64) socket.sendBinary(Buffer.from(String(job.dataB64), "base64"));
  else socket.send(String(job.text ?? ""));
  return { __silent: true };
}

function closeSiteSocket(job) {
  const socket = liveSockets.get(job.id);
  if (socket) {
    try { socket.close(Number(job.closeCode) || 1000, String(job.reason || "")); } catch {}
    liveSockets.delete(job.id);
  }
  return { __silent: true };
}

// How many plain fetches this computer is running right now, per host. A
// browser solve is expensive and holds the machine's CPU, so it waits for the
// fetches already in flight to that host to finish instead of starving them
// into their own timeout — that is what made a page load, time out, then load.
const inFlightByHost = new Map();
function noteHost(name, delta) {
  const next = (inFlightByHost.get(name) || 0) + delta;
  if (next > 0) inFlightByHost.set(name, next);
  else inFlightByHost.delete(name);
}

async function waitForHostIdle(name, ms, keep = 0) {
  const deadline = Date.now() + Math.max(0, ms);
  // `keep` is the caller's own fetch: it counts itself as in flight, so waiting
  // for a count of zero would always burn the whole window.
  while ((inFlightByHost.get(name) || 0) > keep && Date.now() < deadline) await sleep(120);
}

/** Read a response body up to a hard ceiling without buffering past it. */
async function readCapped(response, cap) {
  if (!response.body) return { buffer: Buffer.alloc(0) };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value ? value.length : 0;
    if (total > cap) {
      try { await reader.cancel(); } catch {}
      return { tooLarge: true, bytes: total };
    }
    if (value) chunks.push(Buffer.from(value));
  }
  return { buffer: Buffer.concat(chunks, total) };
}

// ── files and programs, on this computer ───────────────────────────────────
// Veyra does not keep a copy of what a person downloads, and it does not open
// an app in a window of its own. A download the visitor starts in Veyra is
// fetched by this program and written to this disk; a file they ask to open is
// opened here, by the program this computer already uses for it. The relay is
// the only path between the two.
const DOWNLOAD_ROOT = process.env.VEYRA_DOWNLOAD_DIR || path.join(os.homedir(), "Downloads", "Veyra");
const MAX_DOWNLOAD_BYTES = Math.max(64, Number(process.env.VEYRA_DOWNLOAD_MAX_MB) || 4096) * 1024 * 1024;
// The handoff store takes 512 MB, and that is the ceiling here too: sending a
// file back is an upload, not a second download.
const MAX_SHARE_BYTES = Math.min(512, Math.max(1, Number(process.env.VEYRA_SHARE_MAX_MB) || 512)) * 1024 * 1024;
const MAX_REDIRECTS = 5;

function downloadRoot() {
  fs.mkdirSync(DOWNLOAD_ROOT, { recursive: true });
  return DOWNLOAD_ROOT;
}

function cleanFileName(value, fallback) {
  const base = String(value || "").split(/[\\/]/).pop() || "";
  const safe = base.replace(/[^\w.\- ()]/g, "").replace(/^\.+/, "").trim().slice(0, 120);
  return safe || fallback;
}

function uniquePath(dir, name) {
  let target = path.join(dir, name);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; i < 500; i += 1) {
    target = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(target)) return target;
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

async function saveDownload(job) {
  let target = allowedTarget(job.url);
  if (!target) return { id: job.id, error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(10000, Math.min(Number(job.deadlineMs) || 600000, 1800000)));
  try {
    let response = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      response = await fetch(target.href, { redirect: "manual", signal: controller.signal });
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      try { await response.body?.cancel(); } catch {}
      const next = allowedTarget(new URL(location, target).href);
      if (!next) return { id: job.id, error: "That download redirects somewhere this relay will not go.", errorCode: "DEVICE_TARGET_REFUSED" };
      target = next;
      if (hop === MAX_REDIRECTS) return { id: job.id, error: "That download redirects too many times.", errorCode: "DEVICE_DOWNLOAD_REDIRECTS" };
    }
    if (!response || !response.ok) {
      return { id: job.id, error: `The server answered ${response ? response.status : "nothing"} for that download.`, errorCode: "DEVICE_DOWNLOAD_FAILED" };
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_DOWNLOAD_BYTES) {
      try { await response.body?.cancel(); } catch {}
      return { id: job.id, error: `That file is ${(declared / 1073741824).toFixed(1)} GB, past the ${Math.round(MAX_DOWNLOAD_BYTES / 1073741824)} GB this relay will hold.`, errorCode: "DEVICE_DOWNLOAD_TOO_LARGE" };
    }
    const dir = downloadRoot();
    const name = cleanFileName(job.name, cleanFileName(decodeURIComponent(target.pathname.split("/").pop() || ""), "download"));
    const finalPath = uniquePath(dir, name);
    const partPath = `${finalPath}.part`;
    let written = 0;
    const counter = new (require("node:stream").Transform)({
      transform(chunk, _enc, done) {
        written += chunk.length;
        if (written > MAX_DOWNLOAD_BYTES) return done(Object.assign(new Error("That file is larger than this relay will hold."), { code: "DEVICE_DOWNLOAD_TOO_LARGE" }));
        done(null, chunk);
      }
    });
    try {
      await require("node:stream/promises").pipeline(require("node:stream").Readable.fromWeb(response.body), counter, fs.createWriteStream(partPath));
      fs.renameSync(partPath, finalPath);
    } catch (error) {
      try { fs.unlinkSync(partPath); } catch {}
      throw error;
    }
    say(`✓   downloaded ${name} (${(written / 1048576).toFixed(1)} MB) to this computer`);
    // `size`, not `bytes`: a result's `bytes` is read as the length of a page
    // body, and a 700 MB download holding that name would be sent over the
    // large-answer path with an empty body — losing the size on the way.
    return {
      id: job.id,
      ok: true,
      kind: "download",
      path: finalPath,
      name: path.basename(finalPath),
      size: written,
      contentType: response.headers.get("content-type") || ""
    };
  } catch (error) {
    const code = error?.code === "DEVICE_DOWNLOAD_TOO_LARGE" ? "DEVICE_DOWNLOAD_TOO_LARGE" : controller.signal.aborted ? "DEVICE_RELAY_TIMEOUT" : "DEVICE_DOWNLOAD_FAILED";
    return { id: job.id, error: controller.signal.aborted ? "That download took too long and was stopped." : `That download did not finish: ${error.message}`, errorCode: code };
  } finally {
    clearTimeout(timer);
  }
}

// Opening a file is opening a file on someone's computer, so the path has to be
// one this relay put there. Anything outside the download folder is refused:
// a job that could name any path could name an untrusted program.
async function openOnComputer(job) {
  const raw = String(job.path || "");
  if (!raw) return { id: job.id, error: "No file was named.", errorCode: "DEVICE_OPEN_PATH_REQUIRED" };
  let resolved;
  try { resolved = path.resolve(raw); } catch { return { id: job.id, error: "That path cannot be read.", errorCode: "DEVICE_OPEN_REFUSED" }; }
  const root = path.resolve(downloadRoot()) + path.sep;
  if (!(resolved + path.sep).startsWith(root)) {
    return { id: job.id, error: "That file is outside the folder this relay downloads into.", errorCode: "DEVICE_OPEN_REFUSED" };
  }
  if (!fs.existsSync(resolved)) return { id: job.id, error: "That file is no longer on this computer.", errorCode: "DEVICE_OPEN_MISSING" };
  // On a phone there is no `open` or `xdg-open` to call, and no process may be
  // started from app storage. The app that hosts this relay answers a small
  // request instead and asks Android to hand the file to whatever opens it.
  const host = process.env.VEYRA_ANDROID_OPEN || "";
  if (host) {
    try {
      const answer = await fetch(host, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: path.basename(resolved) })
      }).then(response => response.json());
      if (!answer || !answer.ok) {
        return { id: job.id, error: answer?.error || "This phone could not open that file.", errorCode: "DEVICE_OPEN_FAILED" };
      }
      say(`✓   opened ${path.basename(resolved)} on this phone`);
      return { id: job.id, ok: true, kind: "open", path: resolved, name: path.basename(resolved) };
    } catch (error) {
      return { id: job.id, error: `This phone could not open that file: ${error.message}`, errorCode: "DEVICE_OPEN_FAILED" };
    }
  }
  const [command, args] = process.platform === "win32"
    ? ["cmd", ["/c", "start", "", resolved]]
    : process.platform === "darwin"
      ? ["open", [resolved]]
      : ["xdg-open", [resolved]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    say(`✓   opened ${path.basename(resolved)} on this computer`);
    return { id: job.id, ok: true, kind: "open", path: resolved, name: path.basename(resolved) };
  } catch (error) {
    return { id: job.id, error: `This computer could not open that file: ${error.message}`, errorCode: "DEVICE_OPEN_FAILED" };
  }
}

// Sending a file back is the return leg of a download: the bytes are already on
// this computer, so the relay uploads them to Veyra's handoff store and answers
// with the link Veyra can open. Nothing is fetched twice, and the file does not
// travel through the answer channel, so a large one is not refused for its size.
async function shareWithVeyra(job) {
  const raw = String(job.path || "");
  if (!raw) return { id: job.id, error: "No file was named.", errorCode: "DEVICE_SHARE_PATH_REQUIRED" };
  let resolved;
  try { resolved = path.resolve(raw); } catch { return { id: job.id, error: "That path cannot be read.", errorCode: "DEVICE_SHARE_REFUSED" }; }
  // Same rule as opening: only what this relay put in its own folder can be
  // uploaded, so a job cannot post the visitor's documents to Veyra.
  const root = path.resolve(downloadRoot()) + path.sep;
  if (!(resolved + path.sep).startsWith(root)) {
    return { id: job.id, error: "That file is outside the folder this relay downloads into.", errorCode: "DEVICE_SHARE_REFUSED" };
  }
  let stat;
  try { stat = fs.statSync(resolved); } catch { return { id: job.id, error: "That file is no longer on this computer.", errorCode: "DEVICE_OPEN_MISSING" }; }
  if (!stat.isFile()) return { id: job.id, error: "Only a single file can be sent back.", errorCode: "DEVICE_SHARE_REFUSED" };
  if (stat.size > MAX_SHARE_BYTES) {
    return { id: job.id, error: `That file is ${(stat.size / 1048576).toFixed(1)} MB, past the ${Math.round(MAX_SHARE_BYTES / 1048576)} MB handoff limit.`, errorCode: "DEVICE_SHARE_TOO_LARGE" };
  }
  const name = path.basename(resolved);
  try {
    const response = await fetch(`${server}/api/relay/share?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(stat.size),
        "x-veyra-relay-secret": secret,
        "x-veyra-relay-file": JSON.stringify({ name, size: stat.size })
      },
      // Streamed from disk: a 300 MB file is not read into memory to be sent.
      body: fs.createReadStream(resolved),
      duplex: "half",
      signal: AbortSignal.timeout(600000)
    });
    const answer = await response.json().catch(() => null);
    if (!response.ok || !answer || answer.ok === false) throw new Error(answer?.error || `the server answered ${response.status}`);
    say(`↑   sent ${name} back to Veyra (${(stat.size / 1048576).toFixed(1)} MB)`);
    return { id: job.id, ok: true, kind: "share", path: resolved, name, size: stat.size, url: answer.url };
  } catch (error) {
    return { id: job.id, error: `That file could not be sent back: ${error.message}`, errorCode: "DEVICE_SHARE_FAILED" };
  }
}

function tooLarge(job, bytes) {
  const size = (Number(bytes || 0) / (1024 * 1024)).toFixed(1);
  const limit = (MAX_BODY_BYTES / (1024 * 1024)).toFixed(0);
  say(`!   ${safeHostname(job.url)} — ${size} MB exceeds the ${limit} MB relay limit`);
  return {
    id: job.id,
    error: `That file is ${size} MB, larger than the ${limit} MB this relay will carry.`,
    errorCode: "DEVICE_RESPONSE_TOO_LARGE"
  };
}

async function runJob(job) {
  if (job && job.kind === "download") return saveDownload(job);
  if (job && job.kind === "open") return openOnComputer(job);
  if (job && job.kind === "share") return shareWithVeyra(job);
  if (job && job.kind === "stream-open") return openEventStream(job);
  if (job && job.kind === "stream-close") return closeEventStream(job);
  if (job && job.kind === "ws-open") return openSiteSocket(job);
  if (job && job.kind === "ws-send") return sendSiteFrame(job);
  if (job && job.kind === "ws-close") return closeSiteSocket(job);
  if (job && job.kind === "render") return renderPage(job);
  if (job && job.kind === "act") return actPage(job);
  const target = allowedTarget(job.url);
  if (!target) return { id: job.id, error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const controller = new AbortController();
  // A large asset gets the server's own budget for it; a document keeps the
  // short one, because a page that has not answered in 20 s is not going to.
  const budgetMs = Math.max(5000, Math.min(Number(job.deadlineMs) || REQUEST_TIMEOUT_MS, 300000));
  const timer = setTimeout(() => controller.abort(), budgetMs);
  const started = Date.now();
  noteHost(target.hostname, 1);
  try {
    const requestHeaders = { ...(job.headers || {}) };
    // Always merge, never replace: this computer's jar carries the clearance a
    // solved browser check earned, and Veyra's jar carries the rest. Replacing
    // one with the other is what made challenged sites load only partly.
    const sticky = cookieHeaderFor(target.hostname);
    if (sticky) {
      requestHeaders.cookie = mergeCookieHeaders(sticky, requestHeaders.cookie || requestHeaders.Cookie || "");
      delete requestHeaders.Cookie;
    }
    const response = await fetch(target.href, {
      method: job.method || "GET",
      headers: requestHeaders,
      body: job.body ? Buffer.from(job.body, "base64") : undefined,
      redirect: "manual",
      signal: controller.signal
    });
    // A body declared bigger than the ceiling is refused before it is
    // downloaded. Reading 25 MB only to throw it away is what looked like a
    // tab that simply died with no answer at all.
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_BODY_BYTES) {
      try { await response.body?.cancel(); } catch {}
      return tooLarge(job, declared);
    }
    const read = await readCapped(response, MAX_BODY_BYTES);
    if (read.tooLarge) return tooLarge(job, read.bytes);
    const buffer = read.buffer;
    const headers = {};
    response.headers.forEach((value, name) => {
      const lower = String(name).toLowerCase();
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) return;
      headers[lower] = value;
    });
    rememberCookies(target.hostname, response.headers.getSetCookie ? response.headers.getSetCookie() : []);
    respond(job.url, response.status, buffer.length, Date.now() - started);
    // A challenge is not an answer: when the relay can use this computer's own
    // browser, load the page there (same connection, same cookies), let the
    // check finish, and hand Veyra the finished document instead.
    // Judged by what the page asked for, never by what came back: every
    // challenge answer is an HTML document, so looking at the response made a
    // wasm request look like a page. It then went to the document solver, which
    // loaded the interstitium at the asset's own URL, reported "still shows a
    // challenge", and the engine never arrived.
    const wantsDocument = wantsDocumentRequest(target, requestHeaders);
    if (looksChallenged(buffer, headers, response.status)) {
      if (wantsDocument) {
        const solved = await solveChallenge(job.url);
        if (solved) {
          rememberCookies(target.hostname, solved.cookies.map(cookie => `${cookie.name}=${cookie.value}; Path=${cookie.path || "/"}`));
          return {
            id: job.id,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html; charset=utf-8" },
            bodyB64: Buffer.from(solved.html).toString("base64"),
            bytes: Buffer.byteLength(solved.html)
          };
        }
      } else {
        // A subresource behind the same wall: the challenge is answered to this
        // program as an HTML page, which the page's loader then parses as if it
        // were a script or a wasm file. Re-fetch it inside the tab that already
        // cleared the check — same origin, same cookies, same fingerprint — and
        // hand back the bytes the loader is actually waiting for.
        const lifted = await liftAssetInBrowser(job, target, requestHeaders, budgetMs);
        if (lifted) {
          respond(job.url, lifted.status, Buffer.byteLength(lifted.bodyB64, "base64"), Date.now() - started);
          return { ...lifted, id: job.id };
        }
      }
    }
    return { id: job.id, status: response.status, statusText: response.statusText, headers, bodyB64: buffer.toString("base64"), bytes: buffer.length };
  } catch (error) {
    const reason = controller.signal.aborted ? "timed out" : String(error && error.message || error);
    say(`!   ${target.hostname} — ${reason}`);
    return { id: job.id, error: reason, errorCode: controller.signal.aborted ? "DEVICE_RELAY_TIMEOUT" : "DEVICE_RELAY_ERROR" };
  } finally {
    clearTimeout(timer);
    noteHost(target.hostname, -1);
  }
}

// A page and a subresource are told apart before the answer arrives. The Accept
// header the page's loader sent is the honest signal; Sec-Fetch-Dest and the
// file's own extension cover the requests that carry neither.
const ASSET_EXTENSION = /\.(?:m?js|css|json|wasm|data|br|gz|unityweb|bin|png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|m4a|vtt|map)(?:$|[?#])/i;

function wantsDocumentRequest(target, requestHeaders = {}) {
  const accept = String(requestHeaders.accept || "").toLowerCase().trim();
  if (/text\/html|application\/xhtml/.test(accept)) return true;
  const dest = String(requestHeaders["sec-fetch-dest"] || "").toLowerCase();
  if (dest && !["document", "iframe", "frame", "empty"].includes(dest)) return false;
  if (dest === "empty") return false;
  if (accept && accept !== "*/*") return false;
  return !ASSET_EXTENSION.test(String(target?.pathname || ""));
}

function respond(url, status, bytes, ms) {
  let host = url;
  try { host = new URL(url).host + new URL(url).pathname; } catch {}
  say(`→   ${status}  ${host}  ${(bytes / 1024).toFixed(1)} kB  ${ms} ms`);
}

// ── browser solving ─────────────────────────────────────────────────────────
// A site protected by a JavaScript challenge answers this program the same way
// it answers any other non-browser client: "Just a moment…". Waiting cannot
// clear it and Veyra must not start its own browser, because that browser would
// leave from Veyra's address. The visitor's computer already has a browser, so
// the relay drives that one: it opens the page, lets the challenge finish, and
// hands Veyra the finished HTML plus the cookies the browser collected. The
// page then displays inside Veyra while every byte came from this machine.
//
// This is deliberately a small, self-contained DevTools client: the relay is
// fetched as a single file with `curl | node -`, so it cannot depend on
// playwright or puppeteer, and it must work on Node 18 where there is no global
// WebSocket. Everything below is plain node:net plus a text-frame parser.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function browserCandidates() {
  const list = [];
  if (process.env.VEYRA_RELAY_CHROME) list.push(process.env.VEYRA_RELAY_CHROME);
  if (process.platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else if (process.platform === "win32") {
    for (const root of [process.env["PROGRAMFILES"], process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      list.push(
        path.join(root, "Google/Chrome/Application/chrome.exe"),
        path.join(root, "Microsoft/Edge/Application/msedge.exe"),
        path.join(root, "Chromium/Application/chrome.exe")
      );
    }
  } else {
    list.push(
      "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium",
      "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/snap/bin/chromium"
    );
  }
  return list;
}

// Which computer this relay is. Two machines can be paired to one code, and
// only the one holding the tunnel is asked to answer — so every request that
// tells the server what this program can do also says which computer it is.
// Without it "the relay is broken" cannot be pinned on a machine.
const MACHINE = (() => {
  try { return String(os.hostname() || "").slice(0, 80) || "relay"; } catch { return "relay"; }
})();
function machineQuery() {
  const browser = findBrowser();
  return `&inst=${encodeURIComponent(MACHINE)}&os=${encodeURIComponent(process.platform)}${browser ? `&browser=${encodeURIComponent(path.basename(browser))}` : ""}`;
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    try { if (candidate && fs.existsSync(candidate)) return candidate; } catch {}
  }
  return "";
}

// The desktop app already contains Chromium. It lends that browser to this
// child over a loopback-only bridge, so Relay Chromium works on a machine with
// no separately installed Chrome, Edge or Chromium. The bridge is not used for
// plain fetching: it exists so a render is a real browser render from this
// computer.
function renderBridgeTarget() {
  if (!BROWSER_MODE) return null;
  const rawUrl = String(process.env.VEYRA_RELAY_RENDER_URL || "").trim();
  const token = String(process.env.VEYRA_RELAY_RENDER_TOKEN || "").trim();
  if (!rawUrl || !token) return null;
  try {
    const target = new URL(rawUrl);
    if (target.protocol !== "http:") return null;
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) return null;
    return { url: target.href, token };
  } catch { return null; }
}

async function loadInRenderBridge(url, { settleMs = 0, timeoutMs = 0 } = {}) {
  const bridge = renderBridgeTarget();
  if (!bridge) return null;
  const controller = new AbortController();
  const budget = Math.max(10000, Math.min(Number(timeoutMs) || 45000, 60000) + 5000);
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const response = await fetch(bridge.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-render-token": bridge.token },
      body: JSON.stringify({ url, settleMs, timeoutMs }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok || typeof payload.html !== "string") {
      say(`!   Veyra Chromium could not render that page${payload?.error ? `: ${payload.error}` : ""}`);
      return null;
    }
    return {
      html: payload.html,
      url: String(payload.url || url),
      cookies: Array.isArray(payload.cookies)
        ? payload.cookies.filter(cookie => cookie && cookie.name != null).map(cookie => ({
            name: String(cookie.name),
            value: String(cookie.value ?? ""),
            path: String(cookie.path || "/")
          }))
        : []
    };
  } catch (error) {
    say(`!   Veyra Chromium could not render that page: ${controller.signal.aborted ? "timed out" : String(error && error.message || error)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function pageTitle(html) {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || "").slice(0, 200000));
  return match ? match[1].replace(/\s+/g, " ").trim() : "";
}

// A phone has no desktop browser to drive, but the app around this relay holds
// a Chromium of its own — Android's System WebView — and lends it over the
// same loopback render bridge a desktop app uses for its embedded browser.
// Challenges are solved there: the page is opened, the check is given time to
// finish, and the document is only accepted when its title is no longer a
// challenge. A check that stays up is reported as unsolved rather than handed
// back as if it were the site.
async function solveInRenderBridge(url) {
  for (const settleMs of [7000, 12000]) {
    const loaded = await loadInRenderBridge(url, { settleMs, timeoutMs: 45000 });
    if (!loaded) continue;
    const title = pageTitle(loaded.html);
    if (looksChallengedTitle(title)) continue;
    if (looksBlockedAnswer(loaded.html, title)) continue;
    say(`\u2713   solved a browser check at ${safeHostname(url)} in this phone's Chromium \u2014 ${(loaded.html.length / 1024).toFixed(1)} kB, ${loaded.cookies.length} cookie(s)`);
    return loaded;
  }
  return null;
}

// A minimal RFC 6455 client: enough to speak DevTools, no extensions, no
// fragmentation on the way out, and it reassembles what Chrome sends.
class MiniSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.handlers = [];
    // A message is reassembled as bytes and decoded once it is whole. Decoding
    // each frame on its own splits any character whose bytes straddle a frame
    // boundary, so a fragmented message from a site arrived with replacement
    // characters in it. `null` means no message is in progress; a Buffer of
    // zero length is a real, empty message.
    this.partial = null;
    this.partialBinary = null;
    this.closed = false;
    socket.on("data", chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.drain(); });
    socket.on("close", () => this.end());
    socket.on("error", () => this.end());
  }
  end() {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.handlers) if (handler.close) handler.close();
  }
  on(handler) { this.handlers.push(handler); }
  // The whole message is decoded in one go so a multi-byte character split
  // across two frames stays one character.
  emitText() {
    const bytes = this.partial;
    this.partial = null;
    const message = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes ?? "");
    for (const handler of this.handlers) if (handler.message) handler.message(message);
  }
  /**
   * Options turn this from a DevTools client into a general WebSocket client:
   * `protocols` negotiates a subprotocol, `binary` keeps binary frames intact
   * instead of decoding them as text, and `what` names the thing being dialled
   * so failures read like sentences rather than debug-port errors.
   */
  static connect(url, extraHeaders = {}, options = {}) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      const secure = parsed.protocol === "wss:";
      const port = Number(parsed.port || (secure ? 443 : 80));
      const key = crypto.randomBytes(16).toString("base64");
      const what = options.what || "the browser's debug port";
      const protocols = (options.protocols || []).filter(Boolean);
      const socket = secure
        ? tls.connect({ host, port, servername: host, ALPNProtocols: ["http/1.1"] })
        : net.connect(port, host);
      const extra = Object.entries(extraHeaders)
        .filter(([, value]) => value !== undefined && value !== null && value !== "")
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join("");
      const protocolHeader = protocols.length ? `Sec-WebSocket-Protocol: ${protocols.join(", ")}\r\n` : "";
      let handshake = Buffer.alloc(0);
      const fail = error => { try { socket.destroy(); } catch {} reject(error); };
      socket.setTimeout(options.timeout || 15000, () => fail(new Error(`${what} did not answer`)));
      socket.once("error", fail);
      socket.once(secure ? "secureConnect" : "connect", () => {
        socket.write(
          `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r\n` +
          `Host: ${parsed.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          `${protocolHeader}${extra}\r\n`
        );
      });
      const onData = chunk => {
        handshake = Buffer.concat([handshake, chunk]);
        const end = handshake.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.removeListener("data", onData);
        socket.removeListener("error", fail);
        socket.setTimeout(0);
        const head = handshake.subarray(0, end).toString("latin1");
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          const status = (head.split("\r\n")[0] || "").replace(/^HTTP\/\S+\s+/, "");
          return fail(Object.assign(new Error(`${what} refused the connection${status ? ` (${status})` : ""}`), { status }));
        }
        // The accept hash proves the far end actually holds the key we sent,
        // which a captive portal or a transparent proxy would not.
        const expected = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        // RFC 6455 requires this echo, and it is the only proof that the far
        // end holds the key this client sent. Accepting a handshake without it
        // would let a proxy or a captive portal stand in for the site.
        const accept = /sec-websocket-accept:\s*(\S+)/i.exec(head);
        if (!accept || accept[1].trim() !== expected) return fail(new Error(`${what} answered the handshake incorrectly`));
        const chosen = /sec-websocket-protocol:\s*([^\r\n]+)/i.exec(head);
        const ws = Object.create(MiniSocket.prototype);
        ws.protocol = chosen ? chosen[1].trim() : "";
        ws.socket = socket; ws.buffer = Buffer.alloc(0); ws.handlers = []; ws.partial = null; ws.partialBinary = null; ws.closed = false;
        socket.on("data", rest => { if (!ws.closed) { ws.buffer = Buffer.concat([ws.buffer, rest]); ws.drain(); } });
        socket.on("close", () => ws.end());
        socket.on("error", () => ws.end());
        ws.buffer = handshake.subarray(end + 4);
        resolve(ws);
        if (ws.buffer.length) ws.drain();
      };
      socket.on("data", onData);
    });
  }
  frame(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const body = Buffer.from(payload);
    const masked = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i++) masked[i] = body[i] ^ mask[i % 4];
    let header;
    if (body.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | body.length]);
    else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(body.length, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
    if (!this.closed) this.socket.write(Buffer.concat([header, mask, masked]));
  }
  send(text) { this.frame(1, text); }
  sendBinary(buffer) { this.frame(2, buffer); }
  close(code = 1000, reason = "") {
    if (!this.closeInfo) this.closeInfo = { code: Number(code) || 1000, reason: String(reason || "") };
    try {
      const payload = Buffer.alloc(2 + Buffer.byteLength(String(reason || "")));
      payload.writeUInt16BE(Number(code) || 1000, 0);
      payload.write(String(reason || ""), 2, "utf8");
      this.frame(8, payload);
    } catch {}
    try { this.socket.end(); } catch {}
    try { this.socket.destroy(); } catch {}
    this.end();
  }
  drain() {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0], second = this.buffer[1];
      const fin = (first & 0x80) !== 0, opcode = first & 0x0f, masked = (second & 0x80) !== 0;
      let length = second & 0x7f, offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > 64n * 1024n * 1024n) { this.close(); return; }
        length = Number(big); offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 9) { this.frame(10, payload); continue; }
      if (opcode === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.close(code, reason);
        return;
      }
      // The first frame of a message says what kind it is; every frame after it
      // is a continuation with no type of its own. Which message a continuation
      // belongs to is therefore remembered here, not guessed from the payload —
      // guessing is what turned a fragmented binary message into a text message
      // of mojibake and dropped the bytes the page was waiting for.
      if (opcode === 2) { // binary message starts
        this.partialBinary = Buffer.from(payload);
        this.partial = null;
        if (!fin) continue;
        const binary = this.partialBinary;
        this.partialBinary = null;
        for (const handler of this.handlers) if (handler.binary) handler.binary(binary);
        continue;
      }
      if (opcode === 1) { // text message starts
        this.partial = Buffer.from(payload);
        this.partialBinary = null;
        if (!fin) continue;
        this.emitText();
        continue;
      }
      if (opcode !== 0) continue; // unknown opcode, nothing to reassemble
      if (this.partialBinary !== null) {
        this.partialBinary = Buffer.concat([this.partialBinary, payload]);
        if (!fin) continue;
        const binary = this.partialBinary;
        this.partialBinary = null;
        for (const handler of this.handlers) if (handler.binary) handler.binary(binary);
        continue;
      }
      if (this.partial === null) continue; // continuation with no message behind it
      this.partial = Buffer.concat([this.partial, payload]);
      if (!fin) continue;
      this.emitText();
    }
  }
}

class DevTools {
  constructor(socket) {
    this.socket = socket;
    this.next = 1;
    this.pending = new Map();
    socket.on({
      message: text => {
        let payload; try { payload = JSON.parse(text); } catch { return; }
        if (!payload || !payload.id || !this.pending.has(payload.id)) return;
        const entry = this.pending.get(payload.id);
        this.pending.delete(payload.id);
        if (payload.error) entry.reject(new Error(String(payload.error.message || "DevTools error")));
        else entry.resolve(payload.result);
      },
      close: () => {
        for (const entry of this.pending.values()) entry.reject(new Error("the browser closed"));
        this.pending.clear();
      }
    });
  }
  send(method, params = {}, sessionId = "", timeoutMs = 30000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      // A page-context fetch of a 25 MB engine takes longer than a CDP call
      // normally does, so the caller can widen the wait for that one call.
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, Math.max(1000, Number(timeoutMs) || 30000));
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

let browserState = null;
let browserDisabled = false;
// Shared with the profile helpers below. The title of the challenge a single
// attempt gave up on travels back to the retry ladder in a `trace` object the
// ladder owns — not in a module variable, because two pages can be loading at
// once and the second one's attempt would overwrite the first one's answer.
let forceCleanProfile = false;
let cleanProfileDir = "";
let browserLoads = 0;

// A clearance a site handed this browser — Cloudflare's cookie, Google's
// consent and trust cookies — is only worth anything if the profile that holds
// it survives the run. A fresh temporary profile per launch threw away every
// clearance the moment the challenge tab closed, so the next page started from
// nothing and the site asked again. The profile now lives beside the relay's
// own state, one per relay identity, and is reused until it is deleted.
function browserProfileDir() {
  if (forceCleanProfile) {
    // One clean profile per run, not one per launch: a temp profile created on
    // every relaunch would throw away the clearance the previous load just
    // earned and put the next page back behind the same check.
    if (!cleanProfileDir) cleanProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-clean-"));
    return cleanProfileDir;
  }
  const override = String(process.env.VEYRA_RELAY_PROFILE || "").trim();
  if (override) {
    fs.mkdirSync(override, { recursive: true, mode: 0o700 });
    return override;
  }
  const base = path.join(os.homedir(), ".veyra", "relay-browser");
  const name = String(code || "relay").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "relay";
  const dir = path.join(base, name);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    // A read-only home is not a reason to refuse a browser: fall back to the
    // temporary directory so the relay still solves what it can.
    return fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-browser-"));
  }
}

async function launchBrowser() {
  const binary = findBrowser();
  if (!binary) return null;
  const profile = browserProfileDir();
  const discard = !String(process.env.VEYRA_RELAY_PROFILE || "").trim() && !profile.includes(`${path.sep}.veyra${path.sep}`);
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-features=Translate,MediaRouter",
    "--disable-background-networking", "--disable-component-update", "--disable-sync",
    // A challenge page is asked to judge whether this is a real browser. These
    // keep the fresh profile looking like one instead of a driver.
    "--disable-blink-features=AutomationControlled", "--lang=en-GB",
    "--window-size=1280,900", "about:blank"
  ];
  if (!BROWSER_VISIBLE) {
    // Headless Chrome announces itself in its own user agent ("HeadlessChrome"),
    // and a managed challenge that reads that never finishes: it keeps the
    // interstitial up until the relay gives up and reports "still shows a
    // challenge". The relay already speaks as a desktop Chrome, so the quiet
    // browser does too, and the challenge sees the same browser a window would be.
    args.unshift(`--user-agent=${USER_AGENT}`, "--headless=new", "--disable-gpu", "--mute-audio", "--hide-scrollbars");
  }
  const child = spawn(binary, args, { stdio: "ignore" });
  // Only a throwaway profile is deleted on exit; a persistent one is the whole
  // point of the change, and deleting it would take the clearances with it.
  const stop = () => {
    try { child.kill(); } catch {}
    if (discard) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }
  };
  process.once("exit", stop);
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    if (!fs.existsSync(portFile)) { if (child.exitCode !== null) break; continue; }
    const [port, wsPath] = String(fs.readFileSync(portFile, "utf8")).split("\n");
    if (!port || !wsPath) continue;
    try {
      const socket = await MiniSocket.connect(`ws://127.0.0.1:${port.trim()}${wsPath.trim()}`);
      return { binary, child, stop, devtools: new DevTools(socket) };
    } catch { /* keep waiting until the loop ends */ }
  }
  stop();
  return null;
}

// Two pages can need a browser at the same moment; without this lock each one
// launches its own Chrome, which is what put two "browser Google Chrome" banners
// on screen and two windows behind a single challenge.
let browserPromise = null;
async function ensureBrowser() {
  if (browserDisabled) return null;
  if (browserState) return browserState;
  if (!BROWSER_MODE) { browserDisabled = true; return null; }
  if (browserPromise) return browserPromise;
  browserPromise = launchBrowser().then(state => {
    browserState = state;
    return state;
  }).finally(() => { browserPromise = null; });
  browserState = await browserPromise;
  if (!browserState) {
    browserDisabled = true;
    say("!   no Chrome, Chromium or Edge found — challenge pages will be shown as they arrive");
    say("    set VEYRA_RELAY_CHROME to a browser path to solve them on this computer");
    return null;
  }
  say(`browser ${path.basename(browserState.binary)} — challenge pages will be solved on this computer`);
  return browserState;
}

// Markers a challenge page leaves behind. They are checked on the raw response
// so the relay only starts a browser when it actually needs one.
function looksChallenged(body, headers = {}, status = 0) {
  if (headers["cf-mitigated"] || headers["x-veyra-challenge"]) return true;
  if (![401, 403, 429, 503].includes(Number(status))) return false;
  const text = Buffer.isBuffer(body) ? body.subarray(0, 200000).toString("utf8") : String(body || "");
  // "Access denied" and "used Cloudflare to restrict access" are bot-fight and
  // managed-rule blocks, not ordinary answers: poxel.io hands them to any plain
  // Node fetch of /Build/*.loader.js while the page itself loads fine, because
  // the rule scores the TLS/HTTP fingerprint rather than the headers. Treating
  // them as a challenge is what lets the asset be re-fetched inside this
  // computer's real browser, where that fingerprint cannot be seen.
  return /just a moment|challenge-platform|cf-challenge|__cf_chl|attention required|cf-turnstile|checking your browser|access denied|used cloudflare to restrict access|error code: 1010|cf-error-details|ray id|our systems have detected unusual traffic|google is asking for a captcha|unusual traffic from your computer network/i.test(text);
}

function looksChallengedTitle(title) {
  return /just a moment|attention required|checking your browser|please wait|google is asking for a captcha|unusual traffic/i.test(String(title || ""));
}

// A Google search URL is the one page a plain fetch reliably fails: Google
// answers /search with "our systems have detected unusual traffic", while the
// same address typed into a browser returns results. Opening the homepage first
// makes the search look like a person who arrived there, not a cold request.
const GOOGLE_SEARCH_HOST = /^(?:www\.)?google\.[a-z]{2,}(?:\.[a-z]{2,})?$/i;
function isGoogleSearchTarget(url) {
  try {
    const target = new URL(url);
    return GOOGLE_SEARCH_HOST.test(target.hostname) && target.pathname === "/search" && !!target.searchParams.get("q");
  } catch {
    return false;
  }
}

// A challenge that gave up, or a managed rule that answered instead of the
// site. These are not pages: handing one back as "solved" is what made the
// relay report a 27 kB document with zero cookies and then keep failing on the
// files that page needs.
function looksBlockedAnswer(body, title = "") {
  const text = Buffer.isBuffer(body) ? body.subarray(0, 200000).toString("utf8") : String(body || "");
  const head = `${String(title || "")}\n${text}`;
  return /\baccess denied\b|used cloudflare to restrict access|\byou have been blocked\b|\berror 10[12]\d\b|cf-error-details|ray id:/i.test(head);
}

// A tab made through DevTools is not a tab somebody is looking at, and a window
// the relay opens can land behind whatever the visitor has in front. A managed
// challenge reads both: it wants a foreground tab that reports having focus. So
// every tab the relay makes is activated, brought to the front and given focus
// emulation — the difference between a window that is merely open and one the
// site will accept an answer in.
async function presentTab(browser, targetId, session) {
  if (!browser) return;
  if (targetId) await browser.devtools.send("Target.activateTarget", { targetId }).catch(() => {});
  await browser.devtools.send("Emulation.setFocusEmulationEnabled", { enabled: true }, session).catch(() => {});
  await browser.devtools.send("Page.bringToFront", {}, session).catch(() => {});
}

// A window is only possible on a desktop with a display; a Linux box reached
// over ssh has nowhere to put one.
function canOpenWindow() {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
}

// Headless Chrome is what challenge pages turn away. When the quiet attempt
// fails, the relay asks for a window once and remembers the host, because a
// window is the only form of that browser a challenge will accept.
const visibleHosts = new Set();
async function relaunchVisible() {
  try { browserState?.stop?.(); } catch {}
  browserState = null;
  browserDisabled = false;
  BROWSER_VISIBLE = true;
  say("challenge needs a real window — reopening this computer's browser visibly");
  return ensureBrowser();
}

const solving = new Map();
function solveChallenge(url) {
  const key = String(url);
  const existing = solving.get(key);
  if (existing) return existing;
  const work = (async () => {
    // A relay that only has the embedded Chromium cannot fall back to driving a
    // desktop browser: there is none to drive, and trying would stall the page
    // while a process that will never start is looked for.
    if (renderBridgeTarget() && !findBrowser()) return await solveInRenderBridge(url);
    let solved = await solveInBrowser(url);
    if (solved) return solved;
    const host = safeHostname(url);
    if (BROWSER_VISIBLE || !BROWSER_MODE || !canOpenWindow()) return null;
    if (!visibleHosts.has(host)) {
      visibleHosts.add(host);
      await relaunchVisible();
    }
    solved = await solveInBrowser(url);
    return solved;
  })().finally(() => solving.delete(key));
  solving.set(key, work);
  return work;
}

function safeHostname(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

// ── challenged subresources ─────────────────────────────────────────────────
// A Cloudflare-fronted site answers the document to a browser that solved the
// check, then answers every script, wasm and data file behind it with "Just a
// moment…" in HTML if the request came from a plain HTTP client. That HTML was
// being handed back as if it were the payload, so the loader parsed garbage and
// the engine never started. The challenge solver only ran for documents, so an
// asset could never recover.
//
// The repair is to make the request from inside the tab that already has
// clearance: same origin, same cookies, same TLS fingerprint as the request
// that was allowed in the first place.
const liftTabs = new Map(); // host -> { targetId, session, origin, at }
const liftFailed = new Map(); // host -> timestamp of the last failed attempt
const LIFT_RETRY_MS = 60_000;
const LIFT_IDLE_MS = 10 * 60_000;

// The tab fetches the file and keeps the bytes on the page; the relay then reads
// them back in slices. One evaluate that handed back a 34 MB base64 string
// stalled the protocol for minutes, and while it stalled the relay stopped
// answering the server — which looked exactly like the relay had crashed. A few
// megabytes per message keeps that connection responsive.
const LIFT_READ_CHUNK = Number(process.env.VEYRA_RELAY_READ_CHUNK || 2 * 1024 * 1024);
const ASSET_FETCH_SCRIPT = args => `(async function(a){
  try {
    const r = await fetch(a.url, { credentials: 'include', cache: 'no-store', redirect: 'follow', headers: a.headers || {} });
    const buf = new Uint8Array(await r.arrayBuffer());
    const h = {};
    try { r.headers.forEach(function (v, k) { h[k] = v; }); } catch (e) {}
    (window.__veyraLift = window.__veyraLift || {})[a.key] = buf;
    return { ok: true, status: r.status, statusText: r.statusText, url: r.url, headers: h, length: buf.length };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
})(${JSON.stringify(args)})`;

const LIFT_READ_EXPR = (key, offset, length) => `(function(k, o, n){
  const all = window.__veyraLift && window.__veyraLift[k];
  if (!all) return { ok: false };
  const part = all.subarray(o, o + n);
  let s = '';
  for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
  return { ok: true, b64: btoa(s), length: part.length };
})(${JSON.stringify(key)}, ${Number(offset) || 0}, ${Number(length) || 0})`;

const LIFT_DROP_EXPR = key => `(function(k){ if (window.__veyraLift) delete window.__veyraLift[k]; return true; })(${JSON.stringify(key)})`;

async function readLiftedBody(browser, session, key, total, startedAt) {
  const parts = [];
  let offset = 0;
  while (offset < total) {
    const want = Math.min(LIFT_READ_CHUNK, total - offset);
    const answer = await browser.devtools.send("Runtime.evaluate", {
      expression: LIFT_READ_EXPR(key, offset, want), returnByValue: true
    }, session, 120000);
    const value = answer && answer.result && answer.result.value;
    if (!value || !value.ok) throw new Error("the page let go of the file before it was read out");
    const chunk = Buffer.from(String(value.b64 || ""), "base64");
    if (!chunk.length) break;
    parts.push(chunk);
    offset += chunk.length;
  }
  const bytes = Buffer.concat(parts);
  say(`    read ${(bytes.length / 1048576).toFixed(1)} MB back in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  return bytes;
}

// Headers a page is not allowed to set. The tab supplies them itself, and
// handing fetch a `cookie` header only throws.
function liftableHeaders(headers = {}) {
  const out = {};
  const forbidden = /^(?:cookie|referer|origin|host|connection|content-length|accept-encoding|transfer-encoding|te|upgrade|user-agent|sec-|proxy-)/i;
  for (const [name, value] of Object.entries(headers)) {
    if (forbidden.test(name)) continue;
    if (typeof value !== "string" || !value || value.length > 2000) continue;
    out[name] = value;
  }
  return out;
}

async function waitForReady(browser, session, timeoutMs) {
  const deadline = Date.now() + Math.max(3000, timeoutMs);
  while (Date.now() < deadline) {
    const probe = await browser.devtools.send("Runtime.evaluate", {
      expression: "({ready:document.readyState,url:location.href})", returnByValue: true
    }, session).catch(() => null);
    const value = probe && probe.result && probe.result.value;
    if (value && value.ready === "complete") { await sleep(250); return true; }
    await sleep(300);
  }
  return false;
}

// "Complete" is not "cleared": a challenge page finishes loading and then its
// script has to earn the right to the real document. Waiting for the title to
// stop saying "Just a moment" (and for the clearance cookie to appear) is what
// tells a lifted tab it may ask for the site's own files.
// A managed challenge usually waits for one click on a checkbox drawn by an
// iframe from another origin, so the page cannot reach into it. The widget is
// always drawn at the top-left of its iframe, though, and a real click there is
// a real click: aim at that corner and let the check decide.
async function clickChallengeBox(browser, session) {
  const found = await browser.devtools.send("Runtime.evaluate", {
    expression: `(() => {
      const frames = [...document.querySelectorAll('iframe')].filter(f => /challenges\.cloudflare\.com|turnstile/i.test(f.src || ''));
      for (const frame of frames) {
        const box = frame.getBoundingClientRect();
        if (box.width > 40 && box.height > 40) return { x: box.left + 30, y: box.top + 30 };
      }
      return null;
    })()`,
    returnByValue: true
  }, session).catch(() => null);
  const spot = found && found.result && found.result.value;
  if (!spot) return false;
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y, button: "none" }, session).catch(() => {});
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: spot.x, y: spot.y, button: "left", clickCount: 1 }, session).catch(() => {});
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: spot.x, y: spot.y, button: "left", clickCount: 1 }, session).catch(() => {});
  return true;
}

async function waitOutChallenge(browser, session, timeoutMs) {
  const deadline = Date.now() + Math.max(3000, timeoutMs);
  let title = "";
  let clicks = 0;
  while (Date.now() < deadline) {
    const probe = await browser.devtools.send("Runtime.evaluate", {
      expression: "({title: document.title || '', ready: document.readyState || '', cleared: /(?:^|;\\s*)cf_clearance=/.test(document.cookie || '')})",
      returnByValue: true
    }, session).catch(() => null);
    const value = probe && probe.result && probe.result.value;
    if (!value) { await sleep(400); continue; }
    title = String(value.title || "");
    const answered = value.ready === "complete" && title && !looksChallengedTitle(title) && !looksBlockedAnswer("", title);
    if (answered || value.cleared) return true;
    // Try the box twice: once as drawn, once after the widget has had time to
    // appear inside its iframe. More than that reads as a bot tapping away.
    if (clicks < 2 && looksChallengedTitle(title)) {
      if (await clickChallengeBox(browser, session)) clicks += 1;
    }
    await sleep(500);
  }
  return false;
}

// One tab per host is shared by every file the page asks for, so two lifts at
// once raced each other inside it: one navigated the tab while the other ran its
// fetch, both failed, and the page got a challenge page for the files it needed.
// Lifts for the same host now queue behind each other; different hosts still run
// in parallel.
const liftChains = new Map(); // host -> tail of its queue

function withHostLift(host, run) {
  const previous = liftChains.get(host) || Promise.resolve();
  const next = previous.then(run, run);
  const tail = next.catch(() => {}).finally(() => {
    if (liftChains.get(host) === tail) liftChains.delete(host);
  });
  liftChains.set(host, tail);
  return next;
}

function liftAssetInBrowser(job, target, requestHeaders, budgetMs) {
  if (!BROWSER_MODE) return Promise.resolve(null);
  return withHostLift(target.hostname, () => liftAssetInTab(job, target, requestHeaders, budgetMs));
}

async function liftAssetInTab(job, target, requestHeaders, budgetMs) {
  if (!BROWSER_MODE) return null;
  const host = target.hostname;
  const failedAt = liftFailed.get(host);
  if (failedAt && Date.now() - failedAt < LIFT_RETRY_MS) return null;
  const browser = await ensureBrowser().catch(() => null);
  if (!browser) return null;
  // A solve holds the machine's CPU. Doing it while this host's own fetches are
  // still in flight starves them into their timeouts, which is why a page used
  // to work, then not work, then work again.
  await waitForHostIdle(host, Math.min(6000, budgetMs), 1);
  try {
    let tab = liftTabs.get(host);
    if (tab) {
      const alive = await browser.devtools.send("Runtime.evaluate", { expression: "1", returnByValue: true }, tab.session).catch(() => null);
      if (alive) tab.at = Date.now();
      else { liftTabs.delete(host); tab = null; }
    }
    let fresh = false;
    if (!tab) {
      const created = await browser.devtools.send("Target.createTarget", { url: "about:blank" });
      const attached = await browser.devtools.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
      tab = { targetId: created.targetId, session: attached.sessionId, origin: "", at: Date.now() };
      await browser.devtools.send("Page.enable", {}, tab.session);
      await browser.devtools.send("Network.enable", {}, tab.session);
      await presentTab(browser, tab.targetId, tab.session);
      liftTabs.set(host, tab);
      fresh = true;
    }
    // The tab has to stand on the asset's own origin: a fetch from anywhere
    // else is cross-origin and the browser blocks it before Cloudflare is asked.
    if (fresh || tab.origin !== target.origin) {
      await presentTab(browser, tab.targetId, tab.session);
      await browser.devtools.send("Page.navigate", { url: `${target.origin}/` }, tab.session);
      await waitForReady(browser, tab.session, Math.min(20000, budgetMs));
      // A tab that is still on the interstitial cannot fetch its own build
      // files: every ask comes back as the challenge page, which the loader
      // then parses as a wasm. Give the check the moment it needs first, and
      // say so when it never clears instead of blaming the file.
      const cleared = await waitOutChallenge(browser, tab.session, Math.min(15000, Math.max(4000, budgetMs / 4)));
      if (!cleared) say(`!   ${host} — the tab is still on a browser check, so its files cannot be re-fetched yet`);
      tab.origin = target.origin;
      tab.at = Date.now();
    }
    // Fast path: the tab just cleared this host, so its cookies (cf_clearance
    // and friends) make an ordinary request from this program the same request
    // the tab itself would send. Carrying a 25 MB engine back through DevTools
    // is what made it take four minutes; with the tab's cookies it is a plain
    // download. A challenge answer falls through to the in-tab fetch below.
    const fast = await fetchLiftedWithCookies(browser, tab, job, target, requestHeaders, budgetMs).catch(() => null);
    if (fast) return fast;
    const key = `${job.id || "asset"}-${Date.now()}`;
    const fetchStarted = Date.now();
    // One fetch inside the tab, with the asset's own headers. Returned rather
    // than thrown so a refusal can be retried against a fresh page load.
    const fetchInTab = async (liftKey) => {
      const answer = await browser.devtools.send("Runtime.evaluate", {
        expression: ASSET_FETCH_SCRIPT({ url: job.url, headers: liftableHeaders(requestHeaders), key: liftKey }),
        awaitPromise: true, returnByValue: true
      }, tab.session, Math.max(20000, budgetMs)).catch(error => ({ __error: error }));
      if (!answer || answer.__error) throw answer?.__error || new Error("the tab gave no answer");
      const value = answer.result && answer.result.value;
      if (!value || !value.ok) throw new Error(String(value && value.error || "the tab refused the request"));
      return value;
    };
    let value = await fetchInTab(key);
    let status = Number(value.status) || 0;
    let total = Number(value.length) || 0;
    // A block inside the tab is usually the rule reacting to a page that has
    // only just started loading: Cloudflare settles a fresh tab for a moment
    // before it will serve its own build files to it. Stand the tab on the
    // origin again and ask once more — poxel.io's 25 MB engine comes through on
    // that second ask, while the same block would otherwise be reported as the
    // site refusing its own file.
    if ((status >= 400 || !total) && Date.now() - fetchStarted < budgetMs - 30000) {
      await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(key), returnByValue: true }, tab.session, 5000).catch(() => {});
      say(`    ${host} answered ${status || "nothing"} inside the tab — standing the tab on the origin and asking once more`);
      await browser.devtools.send("Page.navigate", { url: `${target.origin}/` }, tab.session, 20000).catch(() => {});
      await waitForReady(browser, tab.session, Math.min(20000, Math.max(5000, budgetMs - (Date.now() - fetchStarted)))).catch(() => {});
      await sleep(1200);
      const retryKey = `${key}-retry`;
      value = await fetchInTab(retryKey);
      status = Number(value.status) || 0;
      total = Number(value.length) || 0;
      if (status >= 400 || !total) {
        await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(retryKey), returnByValue: true }, tab.session, 5000).catch(() => {});
        say(`    ${host} answered ${status || "nothing"} inside the tab — leaving the original answer alone`);
        liftFailed.set(host, Date.now());
        return null;
      }
      // Read the retry's copy out; the first key was already dropped.
      const headersRetry = {};
      for (const [name, raw] of Object.entries(value.headers || {})) {
        const lower = String(name).toLowerCase();
        if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) continue;
        headersRetry[lower] = String(raw);
      }
      if (total > MAX_BODY_BYTES) {
        await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(retryKey), returnByValue: true }, tab.session, 5000).catch(() => {});
        return tooLarge(job, total);
      }
      const retried = await readLiftedBody(browser, tab.session, retryKey, total, fetchStarted);
      await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(retryKey), returnByValue: true }, tab.session, 5000).catch(() => {});
      if (!retried.length || looksChallenged(retried, headersRetry, status)) {
        liftFailed.set(host, Date.now());
        return null;
      }
      liftFailed.delete(host);
      say(`✓   ${host} — ${(retried.length / 1024).toFixed(1)} kB fetched inside the cleared tab in ${((Date.now() - fetchStarted) / 1000).toFixed(1)}s (second ask)`);
      return {
        status, statusText: String(value.statusText || "OK"), headers: headersRetry,
        bodyB64: retried.toString("base64"), bytes: retried.length, lifted: true,
        finalUrl: String(value.url || job.url).slice(0, 2048)
      };
    }
    const headers = {};
    for (const [name, raw] of Object.entries(value.headers || {})) {
      const lower = String(name).toLowerCase();
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) continue;
      headers[lower] = String(raw);
    }
    // Refuse an impossible size before spending a minute reading it out.
    if (total > MAX_BODY_BYTES) {
      await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(key), returnByValue: true }, tab.session, 5000).catch(() => {});
      return tooLarge(job, total);
    }
    const bytes = await readLiftedBody(browser, tab.session, key, total, fetchStarted);
    await browser.devtools.send("Runtime.evaluate", { expression: LIFT_DROP_EXPR(key), returnByValue: true }, tab.session, 5000).catch(() => {});
    if (!bytes.length || looksChallenged(bytes, headers, status)) {
      // The tab is still being challenged, or this refusal was real. Remember
      // it for a minute so a page with sixty blocked assets does not relaunch
      // anything sixty times, and let the original answer through untouched.
      liftFailed.set(host, Date.now());
      return null;
    }
    liftFailed.delete(host);
    // A tab left open keeps the clearance warm for the rest of the engine's
    // files, but it must not keep a browser alive on a machine nobody watches.
    for (const [name, entry] of liftTabs) {
      if (Date.now() - entry.at > LIFT_IDLE_MS && name !== host) {
        browser.devtools.send("Target.closeTarget", { targetId: entry.targetId }).catch(() => {});
        liftTabs.delete(name);
      }
    }
    if (bytes.length > MAX_BODY_BYTES) return tooLarge(job, bytes.length);
    say(`✓   ${host} — ${(bytes.length / 1024).toFixed(1)} kB fetched inside the cleared tab in ${((Date.now() - fetchStarted) / 1000).toFixed(1)}s`);
    return {
      status, statusText: String(value.statusText || "OK"), headers,
      bodyB64: bytes.toString("base64"), bytes: bytes.length, lifted: true,
      finalUrl: String(value.url || job.url).slice(0, 2048)
    };
  } catch (error) {
    say(`!   ${host} — could not re-fetch that file inside this computer's browser (${error && error.message || error})`);
    liftFailed.set(host, Date.now());
    return null;
  }
}

async function fetchLiftedWithCookies(browser, tab, job, target, requestHeaders, budgetMs) {
  const jar = await browser.devtools.send("Network.getAllCookies", {}, tab.session).catch(() => null);
  const host = target.hostname;
  const cookies = (jar && jar.cookies || []).filter(cookie => {
    const domain = String(cookie.domain || "").replace(/^\./, "");
    return domain === host || host.endsWith(`.${domain}`);
  });
  if (!cookies.length) return null;
  const agent = await browser.devtools.send("Runtime.evaluate", { expression: "navigator.userAgent", returnByValue: true }, tab.session)
    .then(answer => String(answer && answer.result && answer.result.value || ""))
    .catch(() => "");
  const headers = {
    ...liftableHeaders(requestHeaders || {}),
    cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "),
    referer: `${target.origin}/`
  };
  if (agent) headers["user-agent"] = agent;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(15000, budgetMs));
  try {
    const response = await fetch(job.url, { headers, redirect: "follow", signal: controller.signal });
    const bytes = Buffer.from(await response.arrayBuffer());
    const responseHeaders = {};
    response.headers.forEach((value, name) => {
      const lower = String(name).toLowerCase();
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) return;
      responseHeaders[lower] = value;
    });
    if (response.status >= 400 || !bytes.length || looksChallenged(bytes, responseHeaders, response.status)) return null;
    if (bytes.length > MAX_BODY_BYTES) return tooLarge(job, bytes.length);
    say(`✓   ${host} — ${(bytes.length / 1024).toFixed(1)} kB fetched with the cleared tab's cookies`);
    return {
      status: response.status, statusText: String(response.statusText || "OK"), headers: responseHeaders,
      bodyB64: bytes.toString("base64"), bytes: bytes.length, lifted: true,
      finalUrl: String(response.url || job.url).slice(0, 2048)
    };
  } catch { return null; } finally { clearTimeout(timer); }
}

function closeLiftedTabs() {
  const browser = browserState;
  for (const tab of liftTabs.values()) browser?.devtools.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
  liftTabs.clear();
}


// What this program can do beyond plain fetching. `render` means the relay can
// load a page in this computer's browser and hand back the finished document,
// which is how a relay-only session shows a site that needs a real browser
// without Veyra's hosted lane ever being involved.
function relayCaps() {
  // Only claim it when this computer actually has a browser to render with: a
  // machine without one must not be handed work it will fail. `act` rides with
  // `render`: the same browser that built the page is the one that can press
  // the button on it, and a relay cannot press what it cannot open.
  // Downloads and opens need no browser: they are the disk and the programs
  // this computer already has, so a machine without Chrome can still hold a
  // file Veyra downloaded or start the app it needs.
  const caps = ["download", "open", "share"];
  if (BROWSER_MODE) {
    // The app's embedded Chromium is enough for rendering. Acting still needs
    // the separately driven desktop browser that holds the tab being pressed.
    const embedded = renderBridgeTarget();
    const external = !browserDisabled && (browserState || findBrowser());
    if (external) caps.push("render", "act");
    else if (embedded) caps.push("render");
  }
  return caps.join(",");
}

// Render a page in the visitor's own browser. A site that needs a browser — a
// WebGL scene, a module graph, a service worker — cannot be rebuilt from
// fetched bytes, and Veyra's hosted browser would answer from Veyra's address.
// The relay loads the page here instead, waits for it to finish, and returns
// what the browser built, so the visitor sees their own connection's result.
// One browser, one profile, one page at a time per site. Two renders of the
// same host overlapping in the same browser make the second request look like
// automation to a challenge, and they fight over the profile the first one is
// using — which is how a page ends up challenged three times in a row while a
// single attempt on its own passes in four seconds. Work is queued per host and
// each job still answers on its own.
const hostChains = new Map();
function inHostQueue(host, run) {
  const previous = hostChains.get(host) || Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(() => {}, () => {});
  hostChains.set(host, tail);
  tail.then(() => { if (hostChains.get(host) === tail) hostChains.delete(host); });
  return result;
}

async function renderPage(job) {
  const target = allowedTarget(job.url);
  if (!target) return { id: job.id, error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const started = Date.now();
  const settleMs = Math.max(0, Math.min(Number(job.settleMs) || 1500, 8000));
  const timeoutMs = Math.max(BROWSER_TIMEOUT_MS, (Number(job.timeoutMs) || 0) - 15000);
  const loaded = renderBridgeTarget()
    ? await loadInRenderBridge(job.url, { settleMs, timeoutMs })
    : await inHostQueue(target.hostname, () => loadInBrowser(job.url, { settleMs, timeoutMs }));
  if (!loaded) {
    say(`!   ${target.hostname} could not be rendered in this computer's browser`);
    return { id: job.id, error: "This computer's browser could not render that page.", errorCode: "DEVICE_RELAY_RENDER_FAILED" };
  }
  rememberCookies(target.hostname, loaded.cookies.map(cookie => `${cookie.name}=${cookie.value}; Path=${cookie.path || "/"}`));
  respond(job.url, 200, loaded.html.length, Date.now() - started);
  say(`✓   rendered ${target.hostname} in this computer's browser`);
  return {
    id: job.id,
    status: 200,
    statusText: "OK",
    headers: { "content-type": "text/html; charset=utf-8" },
    bodyB64: Buffer.from(loaded.html).toString("base64")
  };
}

// Open the page in the visitor's browser, wait for the challenge to clear, and
// return the finished document with the cookies that cleared it.
async function solveInBrowser(url) {
  const loaded = await loadInBrowser(url);
  if (loaded) say(`✓   solved a browser check at ${new URL(url).hostname} — ${(loaded.html.length / 1024).toFixed(1)} kB, ${loaded.cookies.length} cookie(s)`);
  return loaded;
}

// One attempt: open the page, wait for it to settle, hand back the document.
// `loadInBrowser` below is what callers use; this is the attempt it retries.
async function loadInBrowserOnce(url, options = {}) {
  // The browser is a single process and a load cannot be cancelled from
  // outside, so anything that restarts it has to know whether a load is using
  // it. Every attempt counts itself here; relaunchCleanProfile waits for the
  // count to fall back to just itself instead of stopping the browser under
  // another tab's page — that interruption is what left a page blank.
  browserLoads += 1;
  try {
    return await loadInBrowserAttempt(url, options);
  } finally {
    browserLoads -= 1;
  }
}

async function loadInBrowserAttempt(url, { settleMs = 0, timeoutMs = BROWSER_TIMEOUT_MS, warm = true, visibleRetry = true, challengeMs = 10_000, trace = null } = {}) {
  if (trace) trace.title = "";
  const browser = await ensureBrowser();
  if (!browser) return null;
  let targetId = "";
  try {
    const created = await browser.devtools.send("Target.createTarget", { url: "about:blank" });
    targetId = created.targetId;
    const attached = await browser.devtools.send("Target.attachToTarget", { targetId, flatten: true });
    const session = attached.sessionId;
    await browser.devtools.send("Page.enable", {}, session);
    await browser.devtools.send("Network.enable", {}, session);
    await presentTab(browser, targetId, session);
    // Google trusts a session that arrived at the homepage far more than a cold
    // request straight to /search, and a fresh browser profile has neither
    // history nor cookies. One short visit buys the search that follows.
    if (warm && isGoogleSearchTarget(url)) {
      const origin = (() => { try { return new URL(url).origin + "/"; } catch { return "https://www.google.com/"; } })();
      await browser.devtools.send("Page.navigate", { url: origin }, session).catch(() => {});
      await sleep(900);
    }
    await browser.devtools.send("Page.navigate", { url }, session);
    const deadline = Date.now() + Math.max(5000, timeoutMs);
    // A page-context evaluate waits on the renderer. A renderer busy with a
    // wasm compile, a challenge script or a frozen tab never answers, and the
    // call's own 30 s ceiling then ran past the budget the server was keeping:
    // the server gave up first, the job was recorded as a timeout with no
    // status at all, and the page looked like it had simply stopped. Every
    // call below waits no longer than the budget that is left.
    const remaining = () => Math.max(200, deadline - Date.now());
    let cleared = false;
    let clicks = 0;
    let challengedSince = 0;
    while (Date.now() < deadline) {
      await sleep(Math.min(600, remaining()));
      if (Date.now() >= deadline) break;
      const probe = await browser.devtools.send("Runtime.evaluate", {
        expression: "({title: document.title || '', ready: document.readyState || '', text: document.body ? document.body.innerText.length : 0, blocked: /access denied|used cloudflare to restrict access|you have been blocked|error 10[12]\\d/i.test((document.title || '') + ' ' + (document.body ? document.body.innerText.slice(0, 4000) : ''))})",
        returnByValue: true
      }, session, Math.min(10_000, remaining())).catch(() => null);
      const value = probe && probe.result && probe.result.value;
      if (!value) continue;
      if (value.blocked) {
        // A managed rule that answered instead of the site. Returning it would
        // hand Veyra a block page as though the check had been passed, with no
        // clearance for the files that page then asks for.
        say(`!   ${new URL(url).hostname} answered with a block page in this browser — that is a rule on the site, not a check this computer can pass`);
        return null;
      }
      if (value.ready === "complete" && value.text > 0 && !looksChallengedTitle(value.title)) { cleared = true; break; }
      // A check that is still up after ten seconds is not going to clear on its
      // own: waiting out the rest of the budget only delays the retry that does.
      if (looksChallengedTitle(value.title)) {
        challengedSince ||= Date.now();
        if (Date.now() - challengedSince > challengeMs) break;
      } else challengedSince = 0;
      // A managed challenge waits for a click on a box drawn by another origin;
      // the page cannot press it, but the browser can be aimed at it.
      if (clicks < 3 && looksChallengedTitle(value.title)) {
        if (await clickChallengeBox(browser, session)) clicks += 1;
        await sleep(1200);
      }
    }
    if (!cleared) {
      const last = await browser.devtools.send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, session, 5000).catch(() => null);
      const title = String(last?.result?.value || "a challenge");
      // A quiet (headless) browser is what a "captcha"/"unusual traffic" page is
      // judging. Open a real window once and try again: a window is the only
      // form of this browser such a check accepts.
      if (visibleRetry && !BROWSER_VISIBLE && BROWSER_MODE && canOpenWindow() && looksChallengedTitle(title)) {
        await browser.devtools.send("Target.closeTarget", { targetId }).catch(() => {});
        targetId = "";
        visibleHosts.add(safeHostname(url));
        const reopened = await relaunchVisible();
        if (reopened) return loadInBrowserOnce(url, { settleMs, timeoutMs, warm: false, visibleRetry: false, challengeMs, trace });
      }
      if (trace) trace.title = title;
      say(`!   ${new URL(url).hostname} still shows "${title.slice(0, 60)}" in this browser`);
      return null;
    }
    // A scripted page is "complete" before its first frame is drawn or its data
    // has arrived; the wait is what turns a skeleton into a usable document.
    if (settleMs > 0) await sleep(settleMs);
    // The document itself is copied after the page has been declared clear, and
    // that copy is the one call that must not be cut short: a 1 MB Google page
    // serialises slower than a probe. It gets its own ceiling instead of the
    // loop's exhausted one.
    const dom = await browser.devtools.send("Runtime.evaluate", {
      expression: "'<!doctype html>\\n' + document.documentElement.outerHTML",
      returnByValue: true
    }, session, 25_000).catch(() => null);
    const html = String(dom && dom.result && dom.result.value || "");
    if (!html || html.length < 64) return null;
    const cookieResult = await browser.devtools.send("Network.getAllCookies", {}, session).catch(() => null);
    const host = new URL(url).hostname.replace(/^www\./, "");
    const cookies = (cookieResult && cookieResult.cookies || []).filter(cookie => {
      const domain = String(cookie.domain || "").replace(/^\./, "");
      return domain === host || host.endsWith(`.${domain}`);
    });
    return { html, cookies };
  } catch (error) {
    say(`!   this computer's browser failed at ${new URL(url).hostname}: ${error && error.message || error}`);
    return null;
  } finally {
    if (targetId) browser.devtools.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

// A clearance the profile holds can be the reason a check never clears.
// Cloudflare keeps answering with the interstitial to a browser that presents a
// cf_clearance cookie whose signature has expired: the widget settles, the next
// request is challenged again, and it never ends. Waiting, clicking and opening
// a window all fail against that, which is why neal.fun sat on "Just a moment…"
// for a whole minute while the same browser with a new profile loaded it in a
// second. Dropping the clearance cookies for that host — and only those, so
// logins and consent survive — is what makes the next attempt pass.
const CLEARANCE_COOKIE_NAMES = ["cf_clearance", "__cf_bm", "_cfuvid", "cf_chl_rc_i", "cf_chl_rc_ni", "cf_chl_2", "cf_chl_prog"];

async function dropClearanceCookies(url) {
  const browser = await ensureBrowser();
  if (!browser) return 0;
  let host = "";
  try { host = new URL(url).hostname.replace(/^www\./, ""); } catch { return 0; }
  const created = await browser.devtools.send("Target.createTarget", { url: "about:blank" }).catch(() => null);
  const targetId = created && created.targetId;
  if (!targetId) return 0;
  try {
    const attached = await browser.devtools.send("Target.attachToTarget", { targetId, flatten: true }).catch(() => null);
    const session = attached && attached.sessionId;
    if (!session) return 0;
    await browser.devtools.send("Network.enable", {}, session).catch(() => {});
    const all = await browser.devtools.send("Network.getAllCookies", {}, session).catch(() => null);
    const stale = ((all && all.cookies) || []).filter(cookie => {
      const domain = String(cookie.domain || "").replace(/^\./, "");
      const onHost = domain === host || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`);
      return onHost && CLEARANCE_COOKIE_NAMES.includes(String(cookie.name || ""));
    });
    for (const cookie of stale) {
      await browser.devtools.send("Network.deleteCookies", {
        name: String(cookie.name || ""), domain: String(cookie.domain || ""), path: String(cookie.path || "/")
      }, session).catch(() => {});
    }
    if (stale.length) say(`    dropped ${stale.length} stale clearance cookie(s) for ${host} — an expired clearance is what keeps a check up`);
    return stale.length;
  } catch { return 0; } finally { browser.devtools.send("Target.closeTarget", { targetId }).catch(() => {}); }
}

// Last resort: this profile is not going to pass the check on this host, so the
// page is opened in a browser with a clean profile instead. It is done once per
// run and only for a check that survived the cookie drop.
async function relaunchCleanProfile() {
  // Another page loading in this browser is the one thing this must not break:
  // stopping the browser to swap profiles costs that job its answer, and the
  // tab it belongs to ends up blank with no reply at all. Wait for the other
  // loads to finish; if they will not, leave the profile alone and answer with
  // the challenge rather than a dead page.
  const waitUntil = Date.now() + 12_000;
  while (browserLoads > 1 && Date.now() < waitUntil) await sleep(150);
  if (browserLoads > 1) {
    say("    another page is still loading in this browser — leaving its profile alone rather than interrupting it");
    return null;
  }
  try { browserState?.stop?.(); } catch {}
  browserState = null;
  browserDisabled = false;
  forceCleanProfile = true;
  cleanProfileDir = "";
  say("    this browser's profile is the problem — opening a clean one for the page");
  return ensureBrowser();
}

// Load a page in this computer's browser, wait for it to settle (a challenge
// page clears, a scripted page paints), and return the document plus cookies.
// A check that stays up is retried twice, because the two reasons it can stay
// up — a stale clearance in this profile, and a profile that is itself flagged —
// both look identical from the outside.
async function loadInBrowser(url, options = {}) {
  // A clean profile is the last resort for this page, not for the whole run:
  // the first page to need one used to spend it for every page after it, so the
  // next game the visitor opened got no fallback at all.
  const trace = {};
  const first = await loadInBrowserOnce(url, { ...options, trace });
  if (first) return first;
  if (!trace.title) return null;
  let host = "";
  try { host = new URL(url).hostname; } catch { return null; }
  // Six seconds, not the full window: when dropping the stale clearance is what
  // fixes a check it does so in three or four seconds, and when it is not, the
  // extra seconds are just the visitor waiting for the clean-profile step.
  const retryOptions = { ...options, visibleRetry: false, timeoutMs: Math.min(Number(options.timeoutMs) || BROWSER_TIMEOUT_MS, 12_000), challengeMs: 6_000 };
  await dropClearanceCookies(url);
  const second = await loadInBrowserOnce(url, { ...retryOptions, trace });
  if (second) { say(`✓   ${host} loaded after dropping this profile's stale clearance`); return second; }
  if (!trace.title) return null;
  const reopened = await relaunchCleanProfile();
  if (!reopened) return null;
  // The last resort gets a longer window: a brand-new profile is a browser the
  // site has never seen, so its check starts from scratch and takes the few
  // seconds a first visit takes.
  const third = await loadInBrowserOnce(url, { ...retryOptions, timeoutMs: 25_000, challengeMs: 18_000, trace });
  if (third) say(`✓   ${host} loaded in a clean browser profile`);
  return third;
}

// ── acting on a page ───────────────────────────────────────────────────────
// Rendering hands Veyra a finished document, but a document cannot press its
// own buttons. A consent wall, a cookie banner or a sign-up form is not a
// property of the HTML: it lives in the state of the browser that opened the
// page, in the subscriptions that browser holds. When the visitor clicks in
// Veyra, the relay presses the same point in the tab it already has open and
// hands back the page that results, so the click, the consent, the form post
// and the account it creates all belong to this computer's connection and its
// cookie jar. Nothing is posted from Veyra's address.

const actingTabs = new Map(); // `${code}|${url}` -> { targetId, session, url, at, viewport }
const ACT_IDLE_MS = 15 * 60_000;

function clampNumber(value, min, max, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

async function applyViewport(browser, session, viewport) {
  if (!viewport || !viewport.width || !viewport.height) return;
  const width = clampNumber(viewport.width, 320, 3840, 1280);
  const height = clampNumber(viewport.height, 240, 2160, 900);
  await browser.devtools.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false
  }, session).catch(() => {});
}

/** One reusable tab per page, so a second click lands in the same browser state. */
async function actingTab(key, url, viewport) {
  const browser = await ensureBrowser();
  if (!browser) return null;
  const existing = actingTabs.get(key);
  if (existing) {
    const alive = await browser.devtools.send("Runtime.evaluate", { expression: "1", returnByValue: true }, existing.session).catch(() => null);
    if (alive) {
      existing.at = Date.now();
      await applyViewport(browser, existing.session, viewport || existing.viewport);
      if (viewport) existing.viewport = viewport;
      return existing;
    }
    actingTabs.delete(key);
  }
  const created = await browser.devtools.send("Target.createTarget", { url: "about:blank" });
  const attached = await browser.devtools.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
  const session = attached.sessionId;
  await browser.devtools.send("Page.enable", {}, session);
  await browser.devtools.send("Network.enable", {}, session);
  await presentTab(browser, created.targetId, session);
  await applyViewport(browser, session, viewport);
  const entry = { targetId: created.targetId, session, url: "", at: Date.now(), viewport: viewport || null };
  actingTabs.set(key, entry);
  // A tab left open keeps the site signed in for the next click; it must not
  // keep a browser alive forever on a machine nobody is watching.
  for (const [name, tab] of actingTabs) {
    if (Date.now() - tab.at > ACT_IDLE_MS && name !== key) {
      browser.devtools.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
      actingTabs.delete(name);
    }
  }
  return entry;
}

function closeActingTabs() {
  const browser = browserState;
  for (const tab of actingTabs.values()) browser?.devtools.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
  actingTabs.clear();
  // Tabs kept to re-fetch challenged files are not presses; they close with
  // the same sweep so a solved challenge does not leave a browser window open.
  closeLiftedTabs();
}

async function waitForDocument(browser, session, { settleMs = 0, timeoutMs = BROWSER_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + Math.max(4000, timeoutMs);
  let ready = false;
  while (Date.now() < deadline) {
    await sleep(400);
    const probe = await browser.devtools.send("Runtime.evaluate", {
      expression: "({title: document.title || '', ready: document.readyState || '', text: document.body ? document.body.innerText.length : 0, url: location.href})",
      returnByValue: true
    }, session).catch(() => null);
    const value = probe && probe.result && probe.result.value;
    if (!value) continue;
    if (value.ready === "complete" && !looksChallengedTitle(value.title)) { ready = true; break; }
  }
  if (!ready) return null;
  if (settleMs > 0) await sleep(settleMs);
  return true;
}

// The point a click should land on. A selector is preferred because Veyra knows
// which element was pressed; the text is a fallback for a page whose markup
// changes between the snapshot and this tab.
const CLICK_SCRIPT = `
(function(action){
  function box(el){
    if(!el) return null;
    try{el.scrollIntoView({block:'center',inline:'center'})}catch(e){}
    var r=el.getBoundingClientRect();
    if(!r||!r.width||!r.height) return null;
    return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),text:String((el.innerText||el.value||el.getAttribute('aria-label')||'')).trim().slice(0,120)};
  }
  if(action.selector){
    try{var direct=document.querySelector(action.selector);var b=box(direct);if(b)return b}catch(e){}
  }
  var wanted=String(action.text||'').replace(/\\s+/g,' ').trim().toLowerCase();
  if(!wanted) return null;
  var pool=Array.prototype.slice.call(document.querySelectorAll('button,[role="button"],a,input[type="submit"],input[type="button"],label,summary'));
  var best=null;
  for(var i=0;i<pool.length;i++){
    var el=pool[i];
    var label=String((el.innerText||el.value||el.getAttribute('aria-label')||el.getAttribute('title')||'')).replace(/\\s+/g,' ').trim().toLowerCase();
    if(!label) continue;
    if(label===wanted){best=el;break}
    if(!best&&label.indexOf(wanted)>=0) best=el;
  }
  return box(best);
})
`;

async function clickInTab(browser, session, action) {
  // The element is tried first: the document Veyra displays is rewritten, so a
  // point that matches here can be a few characters off in this tab, while the
  // button's own label or selector still lands on the button.
  let point = null;
  if (action.selector || action.text) {
    const found = await browser.devtools.send("Runtime.evaluate", {
      expression: `${CLICK_SCRIPT}(${JSON.stringify({ selector: action.selector || "", text: action.text || "" })})`,
      returnByValue: true
    }, session).catch(() => null);
    point = found && found.result && found.result.value;
  }
  if (!point && Number.isFinite(Number(action.x)) && Number.isFinite(Number(action.y))) {
    point = { x: Math.round(Number(action.x)), y: Math.round(Number(action.y)) };
  }
  if (!point) return null;
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none", clickCount: 0 }, session).catch(() => {});
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
  await sleep(40);
  await browser.devtools.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 }, session);
  return { x: point.x, y: point.y, label: String(point.text || action.text || action.selector || "").slice(0, 120) };
}

async function typeInTab(browser, session, action) {
  const value = String(action.value == null ? "" : action.value);
  const selector = String(action.selector || "");
  const focused = await browser.devtools.send("Runtime.evaluate", {
    expression: `(function(){
      var el=null;
      try{el=${selector ? `document.querySelector(${JSON.stringify(selector)})` : "null"}}catch(e){}
      if(!el){var list=document.querySelectorAll('input:not([type=hidden]),textarea,[contenteditable=""],[contenteditable=true]');el=list[${clampNumber(action.index, 0, 200, 0)}]||null}
      if(!el) return false;
      el.focus();
      try{
        if(String(el.value)!==undefined&&el.setSelectionRange){el.setSelectionRange(0,(el.value||'').length)}
        else{var range=document.createRange();range.selectNodeContents(el);var sel=window.getSelection();sel.removeAllRanges();sel.addRange(range)}
      }catch(e){}
      return true;
    })()`,
    returnByValue: true
  }, session).catch(() => null);
  if (!focused || !focused.result || focused.result.value !== true) return false;
  // Real keystrokes, not a value assignment: a sign-up form built on React or a
  // consent form built on a framework ignores a value that no input event made.
  await browser.devtools.send("Input.insertText", { text: value }, session);
  return true;
}

async function keyInTab(browser, session, action) {
  const key = String(action.key || "Enter");
  const code = String(action.code || (key === "Enter" ? "Enter" : key === "Tab" ? "Tab" : key));
  const keyCode = key === "Enter" ? 13 : key === "Tab" ? 9 : key === "Escape" ? 27 : 0;
  await browser.devtools.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, session);
  await sleep(30);
  await browser.devtools.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, session);
  return true;
}

async function actPage(job) {
  const target = allowedTarget(job.url);
  if (!target) return { id: job.id, error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const started = Date.now();
  const settleMs = Math.max(0, Math.min(Number(job.settleMs) || 1200, 8000));
  const timeoutMs = Math.max(BROWSER_TIMEOUT_MS, (Number(job.timeoutMs) || 0) - 15000);
  const key = `${job.relayCode || code}|${target.origin}${target.pathname}`;
  const browser = browserState;
  const pressings = [];
  // Opening the tab belongs inside the try: it can fail (a browser that will not
  // start, a page that will not attach), and when it sat outside, the rejection
  // travelled up to a tunnel that dropped it, so the press produced no answer at
  // all and the visitor waited out the whole timeout for nothing.
  try {
    const tab = await actingTab(key, job.url, job.viewport);
    if (!tab) return { id: job.id, error: "This computer's browser could not open that page.", errorCode: "DEVICE_RELAY_ACT_FAILED" };
    if (tab.url !== job.url) {
      await browser.devtools.send("Page.navigate", { url: job.url }, tab.session);
      tab.url = job.url;
      const ready = await waitForDocument(browser, tab.session, { timeoutMs });
      if (!ready) return { id: job.id, error: "This computer's browser never finished that page.", errorCode: "DEVICE_RELAY_ACT_TIMEOUT" };
    }
    // Fields first: a click on Submit must post the values the visitor typed,
    // not the ones the page arrived with.
    for (const field of Array.isArray(job.fields) ? job.fields.slice(0, 40) : []) {
      if (!field || !field.selector) continue;
      await typeInTab(browser, tab.session, { selector: String(field.selector), value: String(field.value == null ? "" : field.value), index: field.index });
    }
    for (const action of Array.isArray(job.actions) ? job.actions.slice(0, 20) : []) {
      const kind = String(action && action.kind || "click").toLowerCase();
      if (kind === "wait") { await sleep(clampNumber(action.ms, 0, 10000, 400)); continue; }
      if (kind === "type" || kind === "fill") { await typeInTab(browser, tab.session, action); continue; }
      if (kind === "key" || kind === "press") { await keyInTab(browser, tab.session, action); continue; }
      const hit = await clickInTab(browser, tab.session, action);
      if (hit) pressings.push(hit);
      await sleep(300);
    }
    if (!job.actions || !job.actions.length) {
      for (const field of Array.isArray(job.fields) ? job.fields.slice(0, 40) : []) {
        if (!field || !field.selector) continue;
        if (field.press === "enter") await keyInTab(browser, tab.session, { key: "Enter" });
      }
    }
    // A press can open a navigation or a dialog: let the tab finish before the
    // document is read, or Veyra receives the page the click left behind.
    await sleep(500);
    await waitForDocument(browser, tab.session, { settleMs, timeoutMs: Math.min(timeoutMs, 15000) }).catch(() => null);
    const dom = await browser.devtools.send("Runtime.evaluate", {
      expression: "'<!doctype html>\\n' + document.documentElement.outerHTML",
      returnByValue: true
    }, tab.session);
    const html = String(dom && dom.result && dom.result.value || "");
    const where = await browser.devtools.send("Runtime.evaluate", { expression: "location.href", returnByValue: true }, tab.session).catch(() => null);
    const finalUrl = String(where && where.result && where.result.value || job.url);
    const cookieResult = await browser.devtools.send("Network.getAllCookies", {}, tab.session).catch(() => null);
    const host = target.hostname.replace(/^www\./, "");
    const cookies = (cookieResult && cookieResult.cookies || []).filter(cookie => {
      const domain = String(cookie.domain || "").replace(/^\./, "");
      return domain === host || host.endsWith(`.${domain}`);
    });
    rememberCookies(target.hostname, cookies.map(cookie => `${cookie.name}=${cookie.value}; Path=${cookie.path || "/"}`));
    tab.at = Date.now();
    respond(job.url, 200, html.length, Date.now() - started);
    if (pressings.length) say(`✓   pressed ${pressings.map(p => p.label || `${p.x},${p.y}`).join(", ")} in this computer's browser`);
    else say(`!   nothing to press on ${target.hostname} — the page did not show that control`);
    return {
      id: job.id,
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/html; charset=utf-8" },
      bodyB64: Buffer.from(html || "<!doctype html><title>Empty</title>").toString("base64"),
      acted: pressings,
      finalUrl,
      bytes: Buffer.byteLength(html || ""),
      cookies: cookies.map(cookie => ({ name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path || "/", secure: !!cookie.secure }))
    };
  } catch (error) {
    say(`!   this computer's browser could not act on ${target.hostname}: ${error && error.message || error}`);
    actingTabs.delete(key);
    return {
      id: job.id,
      // Say what actually failed: "could not press that" with no reason is the
      // experience of a click that silently does nothing.
      error: `This computer's browser could not press that: ${String(error && error.message || error).slice(0, 200)}`,
      errorCode: "DEVICE_RELAY_ACT_FAILED"
    };
  }
}

function cookieHeaders(cookies) {
  return cookies.map(cookie => {
    const parts = [`${cookie.name}=${cookie.value}`, `Domain=${cookie.domain}`, `Path=${cookie.path || "/"}`];
    if (cookie.secure) parts.push("Secure");
    if (cookie.httpOnly) parts.push("HttpOnly");
    if (cookie.sameSite) parts.push(`SameSite=${cookie.sameSite}`);
    return parts.join("; ");
  });
}

// A refusal that waiting cannot fix: the plan does not include relay, or the
// session behind the code is gone. Both stop the program with an explanation.
class RelayRefused extends Error {
  constructor(status, payload) {
    super(String(payload?.error || `Server answered ${status}`));
    this.status = status;
    this.reason = String(payload?.code || "");
  }
}

async function refusal(response) {
  const payload = await response.json().catch(() => null);
  return new RelayRefused(response.status, payload);
}

async function pollOnce() {
  // `caps` tells the server what this program can do, so it never sends work an
  // older relay would not understand — and so a relay-only session can have a
  // page that needs a real browser rendered here instead of on Veyra's hosted
  // lane. Without this line the server has to assume plain fetching only.
  const caps = relayCaps();
  // `script` is the build this process is running. The supervisor stamps it into
  // the child's environment, so the server can show "up to date" without anyone
  // reading a terminal — and prove that a self-update actually landed.
  const build = process.env.VEYRA_RELAY_SOURCE || "";
  const url = `${server}/api/relay/poll?code=${encodeURIComponent(code)}&wait=25000${caps ? `&caps=${encodeURIComponent(caps)}` : ""}${build ? `&script=${encodeURIComponent(build)}` : ""}${machineQuery()}`;
  const response = await fetch(url, { headers: { accept: "application/json", "x-veyra-relay-secret": secret } });
  if (response.status === 204) return null;
  if ([401, 402, 410].includes(response.status)) throw await refusal(response);
  if (!response.ok) throw new Error(`Server answered ${response.status}`);
  const payload = await response.json().catch(() => null);
  return payload && payload.job ? payload.job : null;
}

async function answer(job, result) {
  // The uplink is the slow hop in this direction, and JSON with base64 bodies
  // makes it worse: compressing first turns a 300 kB document into ~60 kB on the
  // wire. Small answers are not worth the CPU.
  const body = Buffer.from(JSON.stringify(result), "utf8");
  const compressed = body.length > 2048 ? zlib.gzipSync(body, { level: 6 }) : null;
  const response = await fetch(`${server}/api/relay/result?code=${encodeURIComponent(code)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(compressed ? { "content-encoding": "gzip" } : {}),
      "x-veyra-relay-secret": secret
    },
    body: compressed || body
  });
  if (!response.ok) throw new Error(`Server rejected the answer (${response.status})`);
}

// A big answer does not travel as one WebSocket frame: base64 would inflate it
// by a third and the frame would hold up every job queued behind it on the
// tunnel. Past a few megabytes the body is posted here as raw bytes with a
// small JSON envelope in a header, which the server turns straight into a job
// result. Compression is skipped for a payload that already is compressed
// (wasm, data archives, images): gzipping those only burns CPU.
function isBigResult(result) {
  if (!result || result.__silent) return false;
  const bytes = Number(result.bytes) || Buffer.byteLength(String(result.bodyB64 || ""), "base64");
  return bytes > BIG_RESULT_BYTES;
}

async function answerRaw(job, result) {
  const body = Buffer.from(String(result.bodyB64 || ""), "base64");
  const meta = { ...result };
  delete meta.bodyB64;
  delete meta.bytes;
  const compress = body.length < 8 * 1024 * 1024;
  const payload = compress ? zlib.gzipSync(body, { level: 6 }) : body;
  const response = await fetch(`${server}/api/relay/result?code=${encodeURIComponent(code)}`, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      ...(compress ? { "content-encoding": "gzip" } : {}),
      "x-veyra-relay-answer": JSON.stringify(meta),
      "x-veyra-relay-secret": secret
    },
    body: payload
  });
  if (!response.ok) throw new Error(`Server rejected the answer (${response.status})`);
  say(`↑   ${(body.length / 1024).toFixed(1)} kB delivered over HTTP (too big for the tunnel frame)`);
}

/** Send one answer the way that fits it: frame if small, HTTP if not. */
async function deliver(job, result) {
  if (!result || result.__silent) return;
  if (!isBigResult(result)) return answer(job, result);
  try {
    await answerRaw(job, result);
  } catch (error) {
    say(`!   could not deliver a large answer over HTTP (${error && error.message || error}) — trying the tunnel`);
    await answer(job, result);
  }
}

// The server puts whatever a dropped tunnel was carrying back on the queue, so
// the same job can arrive a second time. Running it twice is worse than losing
// it: two renders of one page share one browser and one profile, and the second
// is what pushes a page onto a clean profile while the first is still loading —
// a tab that sits blank with no answer is the visible result. A job id runs
// once; a duplicate joins the run already in flight, or is answered from the
// result that run produced.
const jobRuns = new Map();
const JOB_RUN_MEMORY_MS = 10_000;
function runJobOnce(job) {
  const id = String(job && job.id || "");
  if (!id) return runJob(job);
  const known = jobRuns.get(id);
  if (known) return known.promise;
  const entry = { at: Date.now(), job, promise: null };
  entry.promise = Promise.resolve()
    .then(() => runJob(job))
    .finally(() => {
      // Forgotten a few seconds later: a job the server still has not seen an
      // answer for will be retried, and by then the retry must be able to run.
      const timer = setTimeout(() => { if (jobRuns.get(id) === entry) jobRuns.delete(id); }, JOB_RUN_MEMORY_MS);
      timer.unref?.();
    });
  entry.promise.catch(() => {});
  jobRuns.set(id, entry);
  for (const [key, value] of jobRuns) {
    if (Date.now() - value.at > JOB_RUN_MEMORY_MS * 6) jobRuns.delete(key);
  }
  return entry.promise;
}

// A relay is not the property of one browsing session. A signed-in account's
// identity is durable, and the program keeps polling after the session that
// issued its code ends; a new session picks the same relay up. A 410 used to
// stop the whole program, so an ordinary session end looked like the relay had
// been disconnected and had to be started again by hand.
function sessionGone(error) {
  return error instanceof RelayRefused && (error.status === 410 || error.reason === "RELAY_SESSION_GONE");
}

let waitingForSession = false;
function noteWaitingForSession() {
  if (waitingForSession) return;
  waitingForSession = true;
  say("no live session behind this code yet — staying connected, the relay reattaches on its own when a session starts");
}

async function poller(index, stopAt = 0) {
  while (!stopAt || Date.now() < stopAt) {
    try {
      const job = await pollOnce();
      if (waitingForSession) {
        waitingForSession = false;
        say("a session picked this relay up again");
      }
      if (!job) continue;
      const result = await runJobOnce(job);
      await deliver(job, result);
    } catch (error) {
      if (sessionGone(error)) { noteWaitingForSession(); await new Promise(resolve => setTimeout(resolve, 8000)); continue; }
      if (error instanceof RelayRefused && !refusalPrinted) {
        refusalPrinted = true;
        process.stderr.write(`${refusalMessage(error)}\n`);
        process.exit(1);
      }
      say(`!   relay connection problem (${error && error.message || error}) — retrying`);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

let refusalPrinted = false;

function refusalMessage(error) {
  if (error.reason === "RELAY_SECRET_REQUIRED") {
    return [
      "",
      "  This pairing code needs the secret that was issued with it.",
      "",
      "  Copy the whole command from Veyra again (code and secret), or open",
      "  the fresh pairing link the browser shows. A session id alone is not",
      "  a relay credential.",
      ""
    ].join("\n");
  }
  if (error.reason === "RELAY_SESSION_GONE") {
    return [
      "",
      "  This relay code is not active any more: it was revoked in Settings,",
      "  or the pairing never existed. Copy a fresh command from",
      "  Veyra → Settings → Veyra VPN → Veyra Relay and run the relay again.",
      ""
    ].join("\n");
  }
  return [
    "",
    "  Veyra Relay is part of a paid plan.",
    "",
    "  This session's account is on the free plan, so the server will not send it",
    "  any requests. Upgrade the account in Veyra, then start the relay again with",
    "  a fresh code. Administrators always have relay.",
    "",
    `  Server said: ${error.message}`,
    ""
  ].join("\n");
}

async function runTunnel() {
  const base = server.replace(/\/+$/, "").replace(/^http/, "ws");
  const caps = relayCaps();
  // The build this process is running, so the server can tell a relay that has
  // taken the latest script from one still on an old copy (a tunnel-only relay
  // never polls, and the poll is where this used to travel).
  const build = process.env.VEYRA_RELAY_SOURCE || "";
  const url = `${base}/ws/device-relay?code=${encodeURIComponent(code)}${caps ? `&caps=${encodeURIComponent(caps)}` : ""}${build ? `&script=${encodeURIComponent(build)}` : ""}${machineQuery()}`;
  let socket = null;
  try {
    socket = await MiniSocket.connect(url, { "x-veyra-relay-secret": secret, "user-agent": "veyra-relay" });
  } catch (error) {
    say(`!   tunnel could not open (${error && error.message || error})`);
    await sleep(1500);
    return { open: false, lived: 0 };
  }
  {
    // Kept so a socket that dies says how long it lived and who ended it: a
    // proxy in the middle closes a quiet link with a code of its own, a lost
    // network leaves no frame at all, and the two need different fixes.
    const openedAt = Date.now();
    let inbound = 0;
    say("tunnel open — jobs arrive on this one connection");
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (done) return; done = true; resolve(); };
      // Answers the server has not acknowledged yet. A socket can die the
      // instant after a write returns, and then the page the visitor's browser
      // already drew never reaches them: the request waits out its budget and
      // the tab sits on "Loading…". So an answer is kept until the server says
      // it has it, and re-sent over plain HTTP if the tunnel goes first.
      const unacked = new Map();
      const forget = (id, resend) => {
        const entry = unacked.get(String(id || ""));
        if (!entry) return;
        unacked.delete(String(id || ""));
        clearTimeout(entry.timer);
        if (resend) answerRaw({}, entry.result).catch(() => {});
      };
      const remember = (id, result) => {
        const timer = setTimeout(() => forget(id, true), 4000);
        timer.unref?.();
        unacked.set(String(id || ""), { result, timer });
      };
      socket.on({ close: () => { for (const id of [...unacked.keys()]) forget(id, true); finish(); } });
      socket.on({
        message: text => {
          inbound += 1;
          let message = null;
          try { message = JSON.parse(text); } catch { return; }
          if (message && message.type === "ack" && message.id) { forget(message.id, false); return; }
          if (!message || message.type !== "job" || !message.job) return;
          runJobOnce(message.job)
            .then(async result => {
              if (!result || result.__silent) return;
              if (isBigResult(result)) { await deliver(message.job, result); return; }
              try { socket.send(JSON.stringify({ type: "result", result })); remember(message.job.id, result); }
              catch { unacked.delete(String(message.job.id || "")); deliver(message.job, result).catch(() => {}); }
            })
            // A job that throws used to vanish here: the server then waited out
            // its whole timeout, which is exactly the "clicked consent and
            // nothing happened" experience. An error is still an answer.
            .catch(error => {
              const failure = {
                id: message.job.id,
                error: String(error && error.message || error || "The relay job failed.").slice(0, 300),
                errorCode: String(error && error.code || "DEVICE_RELAY_ERROR")
              };
              try { socket.send(JSON.stringify({ type: "result", result: failure })); }
              catch { deliver(message.job, failure).catch(() => {}); }
            });
        }
      });
      // The server counts a relay as live only while it hears from it; a quiet
      // socket must still say it is here, or jobs stop being sent.
      // Ten seconds, not fifteen: the socket is cut by something in the middle after
// a fixed idle time, and a frame every ten seconds keeps that timer fed.
      const ping = setInterval(() => { try { socket.send('{"type":"ping"}'); } catch { finish(); } }, 10000);
      const guard = setInterval(() => { if (socket.closed) finish(); }, 1000);
      ping.unref?.();
      guard.unref?.();
      if (socket.closed) finish();
    });
    const closeInfo = socket.closeInfo;
    const lived = Math.round((Date.now() - openedAt) / 1000);
    const frames = inbound === 1 ? "1 frame" : `${inbound} frames`;
    say(`tunnel closed after ${lived}s (${frames} in) — ${closeInfo ? `code ${closeInfo.code}${closeInfo.reason ? ` “${closeInfo.reason}”` : ""}` : "no close frame, the link dropped"}`);
    // A drop is not a fault here, it is the shape of this network: the link is
    // cut by something in the middle on a timer of its own. The relay carries
    // jobs over plain requests in the gap, and a reconnect within a few
    // hundred milliseconds keeps that gap too short to notice.
    await sleep(180 + Math.floor(Math.random() * 240));
    return { open: true, lived: Date.now() - openedAt };
  }
}

// Run the pollers for a while. A relay on the polling path speaks plain HTTP, so
// a proxy that cuts idle sockets has nothing to cut.
async function pollFor(ms) {
  const stopAt = ms > 0 ? Date.now() + ms : 0;
  await Promise.all(Array.from({ length: POLLERS }, (_, i) => poller(i, stopAt)));
}

// Choose a transport. The socket is better while it lasts — one connection
// instead of two requests per asset — and this network cuts it after 25-40 s
// whatever either end does, so the only useful behaviour is to treat every drop
// as an ordinary reconnect. Sending the relay to plain requests for a cooldown
// was worse in both directions: jobs then waited for a poller (a relay search
// took ten seconds and often answered with nothing) and the socket never got
// the chance to simply come back. The gap is now carried by the pollers that
// run alongside, and the tunnel returns in about a fifth of a second.
async function keepWorking() {
  let failures = 0;
  let flaps = 0;
  while (true) {
    const tunnel = await runTunnel();
    if (!tunnel.open) {
      failures += 1;
      if (failures < 3) continue;
      say("!   tunnel unavailable — carrying this relay on plain requests");
      await pollFor(0);
      return;
    }
    failures = 0;
    // A tunnel that dies within seconds of opening is a different problem from
    // one cut on a timer: reconnecting in a tight loop would hammer both ends,
    // so only that shape backs off, briefly.
    flaps = tunnel.lived < 3000 ? flaps + 1 : 0;
    if (flaps >= 4) {
      flaps = 0;
      say(`!   the tunnel keeps closing ${Math.max(1, Math.round(tunnel.lived / 1000))}s after opening — waiting five seconds before the next one`);
      await sleep(5000);
    }
  }
}

// ---------------------------------------------------------------------------
// Staying alive and staying current
//
// A relay is meant to be started once. Before this, every fix meant asking the
// visitor to stop it and run the command again, and any crash in the middle of
// a big download left it silently gone — the server simply stopped hearing from
// it. So the process the visitor starts is now a small supervisor: it runs the
// relay as a child, restarts it when it dies, and swaps it for a newly published
// script when the server's copy changes. The only things that end it are a
// deliberate stop and a refusal the visitor has to act on (no paid plan, or a
// code that was revoked).
const RELAY_UPDATE_MS = Number(process.env.VEYRA_RELAY_UPDATE_MS || 60000);
const RELAY_RAW_URL = "https://raw.githubusercontent.com/HomekidChud/VeyraServer/main/relay/veyra-relay.js";
const WORKER_MODE = process.env.VEYRA_RELAY_WORKER === "1";
const EXIT_RESTART = 74; // worker was asked to step aside for a newer script
const EXIT_STOP = 2;     // bad arguments: a supervisor must not loop on those
const EXIT_REFUSED = 78; // server said no for a reason the visitor must fix

async function fetchRelayScript() {
  const sources = [`${server}/relay/veyra-relay.js`, RELAY_RAW_URL];
  for (const url of sources) {
    try {
      const response = await fetch(url, { headers: { accept: "text/javascript", "cache-control": "no-cache" }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) continue;
      const text = await response.text();
      // A captive portal or an error page is not a relay script, and writing one
      // to disk would break the next restart.
      if (text.length < 5000 || !/function main\(/.test(text) || !/Veyra Relay/.test(text)) continue;
      return { text, version: crypto.createHash("sha256").update(text).digest("hex").slice(0, 12) };
    } catch { /* try the next source */ }
  }
  return null;
}

function workerFile(version) {
  return path.join(os.tmpdir(), `veyra-relay-${version}.js`);
}

// The version a relay acts on is the hash of the bytes it downloaded, not a
// number the server promises. Asking the small version endpoint first would be
// cheaper, but then one disagreement between that number and the script it
// serves would restart the relay on every tick, forever. About 80 kB a minute
// is nothing next to a transfer loop.
async function checkForUpdate(currentVersion) {
  const latest = await fetchRelayScript();
  return latest && latest.version !== currentVersion ? latest.version : "";
}

async function supervise() {
  const args = process.argv.slice(2);
  let version = "";
  let file = "";
  let child = null;
  let stopping = false;
  let backoff = 1000;
  const stop = () => {
    stopping = true;
    if (child) { try { child.kill("SIGTERM"); } catch {} }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  for (;;) {
    if (stopping) return 0;
    const latest = await fetchRelayScript();
    if (latest && latest.version !== version) {
      const target = workerFile(latest.version);
      try {
        fs.writeFileSync(target, latest.text, { mode: 0o600 });
        file = target;
        version = latest.version;
      } catch { /* keep running the copy we have */ }
    }
    if (!file) {
      if (!latest) { say("!   could not download the relay script — retrying"); await new Promise(r => setTimeout(r, 5000)); continue; }
      continue;
    }
    const startedAt = Date.now();
    child = spawn(process.execPath, [file, ...args], {
      stdio: "inherit",
      env: { ...process.env, VEYRA_RELAY_WORKER: "1", VEYRA_RELAY_SOURCE: version }
    });
    const updateTimer = setInterval(() => {
      checkForUpdate(version).then(next => {
        if (!next || stopping || !child) return;
        say(`a newer relay script is live (${next}) — restarting on it, nothing to do on your side`);
        try { child.kill("SIGTERM"); } catch {}
      }).catch(() => {});
    }, RELAY_UPDATE_MS);
    updateTimer.unref?.();
    const exitCode = await new Promise(resolve => {
      child.once("exit", (code, signal) => resolve(code == null ? (signal === "SIGINT" ? 0 : EXIT_RESTART) : code));
      child.once("error", () => resolve(EXIT_RESTART));
    });
    clearInterval(updateTimer);
    child = null;
    if (stopping) return 0;
    if (exitCode === 0 || exitCode === EXIT_STOP || exitCode === EXIT_REFUSED) return exitCode === 0 ? 0 : 1;
    const lived = Date.now() - startedAt;
    if (lived > 60000) backoff = 1000;
    say(`relay restarted itself after an unexpected stop (exit ${exitCode}) — retrying in ${(backoff / 1000).toFixed(0)}s`);
    await new Promise(r => setTimeout(r, backoff));
    backoff = Math.min(30000, backoff * 2);
  }
}

async function main() {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(code) || !secret) {
    process.stderr.write([
      "",
      "  Veyra Relay needs the pairing code and secret from your browser.",
      "",
      "  In Veyra: Settings → Veyra VPN → Veyra Relay → Copy command, then run it.",
      "    node veyra-relay.js --code <CODE> --secret <SECRET>",
      "",
      "  You can also pass --server if you run your own VeyraServer.",
      ""
    ].join("\n"));
    process.exit(EXIT_STOP);
  }
  say(`Veyra Relay on ${os.hostname() || "this computer"} — paired as ${code.slice(0, 4)}…${code.slice(-4)}`);
  say(`server ${server} · ${TUNNEL_ENABLED ? "one tunnel connection" : `${POLLERS} connections`} · runs until you stop it (Ctrl+C)`);
  say(`script ${process.env.VEYRA_RELAY_SOURCE || "local"} · updates and restarts itself when Veyra changes it — you never need to restart this`);
  if (BROWSER_MODE) {
    const embedded = renderBridgeTarget();
    const found = findBrowser();
    if (embedded) {
      say("Relay Chromium — using the Chromium built into Veyra");
      if (found) say(`       challenge solver — ${found}`);
    } else {
      say(found ? `challenge solver — ${found}` : "challenge solver none found — challenge pages will be shown unsolved");
      if (found) say(`       ${BROWSER_VISIBLE ? "a window" : "headless"}, opened when a site challenges this relay or needs a real browser`);
    }
  } else {
    say("browser off — challenge pages will be shown unsolved (--browser to solve them here)");
  }
  say(`share  ${server}/relay#code=${code}&secret=${encodeURIComponent(secret)}`);
  say("       open that link on another computer to run a relay for this same session");
  say("       the link carries this session's relay credential — send it only to a machine you control");
  const healthResponse = await fetch(`${server}/api/relay/status?code=${encodeURIComponent(code)}`, { headers: { accept: "application/json", "x-veyra-relay-secret": secret } }).catch(() => null);
  if (healthResponse && [401, 402, 410].includes(healthResponse.status)) {
    const refused = await refusal(healthResponse);
    // No session yet is not a refusal to fix by hand: wait for one.
    if (!sessionGone(refused)) throw refused;
    noteWaitingForSession();
  }
  const health = healthResponse && healthResponse.ok ? await healthResponse.json().catch(() => null) : null;
  if (!health) {
    say("!   cannot reach the server — check your connection, but I will keep trying");
  } else {
    say("ready — sites that refused Veyra will now come through your connection");
    if (health.permanent) {
      say("permanent — this relay stays paired until you stop it or revoke it in Settings");
    } else if (health.expiresAt) {
      say(`temporary — this session's relay ends at ${new Date(health.expiresAt).toLocaleString()} (sign in for a permanent relay)`);
    }
  }
  // SIGINT is the visitor stopping it. SIGTERM arrives from the supervisor when
  // a newer script is published, so the worker steps aside and lets it hand over
  // to the new copy instead of reporting itself as stopped.
  process.on("SIGINT", () => {
    say("stopped — Veyra stops using this relay immediately");
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    if (WORKER_MODE) { say("a newer script is live — handing over, this relay stays paired"); process.exit(EXIT_RESTART); }
    say("stopped — Veyra stops using this relay immediately");
    process.exit(0);
  });
  if (TUNNEL_ENABLED) {
    await keepWorking();
    return;
  }
  await pollFor(0);
}

// Required by the tests: the relay is a script, but its browser solver has to
// be exercisable without a pairing code.
module.exports = { solveInBrowser, renderPage, actPage, saveDownload, openOnComputer, shareWithVeyra, cleanFileName, uniquePath, closeActingTabs, relayCaps, loadInBrowser, findBrowser, looksChallenged, looksChallengedTitle, looksBlockedAnswer, presentTab, waitOutChallenge, wantsDocumentRequest, cookieHeaderFor, mergeCookieHeaders, rememberCookies, runJob, MiniSocket, solveInRenderBridge, sessionGone, RelayRefused, liftAssetInBrowser, fetchLiftedWithCookies, withHostLift, liftableHeaders, isBigResult, MAX_BODY_BYTES, readLiftedBody, LIFT_READ_CHUNK, ASSET_FETCH_SCRIPT, LIFT_READ_EXPR };

// `curl … | node -` evaluates this file from stdin, where `require.main` is
// undefined, so the guard below was false and the relay exited with no output
// and status 0 — it looked like the command simply did nothing. Node reports
// those runs as argv[1] === "-".
const fromStdin = process.argv[1] === "-";
// The phone app cannot start a process, so it loads this file into the same Node
// instance that hosts it. That run has a parent module, which is why it names
// itself: without this the relay would load and quietly do nothing.
const embedded = process.env.VEYRA_RELAY_EMBED === "1";
const isEntry = require.main === module || (fromStdin && !module.parent) || embedded;

if (WORKER_MODE && isEntry) {
  // One bad job must not take the relay down mid-page. The supervisor restarts a
  // real crash; these are the noisy ones that used to kill the process outright.
  process.on("unhandledRejection", error => say(`!   a background task failed (${error && error.message || error}) — staying connected`));
  process.on("uncaughtException", error => say(`!   unexpected error (${error && error.message || error}) — staying connected`));
  main().catch(error => {
    if (error instanceof RelayRefused) {
      process.stderr.write(refusalMessage(error));
      process.exit(EXIT_REFUSED);
    }
    process.stderr.write(`Veyra Relay stopped: ${error && error.message || error}\n`);
    process.exit(1);
  });
} else if (isEntry) {
  supervise().then(code => process.exit(code)).catch(error => {
    process.stderr.write(`Veyra Relay stopped: ${error && error.message || error}\n`);
    process.exit(1);
  });
}
