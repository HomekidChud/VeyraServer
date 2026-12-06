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
 * On an Android phone this runs in Termux (see relay/TERMUX.md). A phone has no
 * desktop to keep a program awake, so the relay takes a wake lock when the
 * termux-api package provides one and says so when it cannot; without it the
 * relay still works, but Android may pause it once the screen goes off. Phones
 * also lose their connection often, so a phone uses fewer long polls than a
 * desktop and waits longer between retries instead of printing a line every
 * few seconds.
 *
 * Relay is a paid feature. The server checks the plan of the account that owns
 * the session this code belongs to, and answers 402 when that plan does not
 * include it; the relay then explains what happened and stops instead of
 * retrying forever. An administrator account always has it.
 */

const os = require("node:os");
const { spawn } = require("node:child_process");

// Termux is Android. There is no desktop session here to keep a program awake,
// and Android freezes background work once the screen goes off; the wake lock
// below is the only thing that stops that from happening to the relay.
const TERMUX = Boolean(process.env.TERMUX_VERSION) || /com\.termux/.test(String(process.env.PREFIX || ""));

const DEFAULT_SERVER = "https://veyraserver-xscy.onrender.com";
// A phone is slower and pays for its data, so it keeps fewer long polls open
// than a desktop unless the operator asks for more.
const POLLERS = Number(process.env.VEYRA_RELAY_POLLERS || (TERMUX ? 3 : 6));
const MAX_BODY_BYTES = Number(process.env.VEYRA_RELAY_MAX_BYTES || 12 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Number(process.env.VEYRA_RELAY_TIMEOUT_MS || 20000);
// The server holds a poll open for 25 s. A phone that changes network mid-poll
// would otherwise leave that poller waiting on the dead socket for minutes.
const LONG_POLL_MS = 25000;
const POLL_TIMEOUT_MS = LONG_POLL_MS + 15000;
const ANSWER_TIMEOUT_MS = 30000;
const HEALTH_TIMEOUT_MS = 15000;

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

// `termux-wake-lock` ships with termux-api. It is optional: without it the
// relay keeps running while Termux is in the foreground, and Android may
// suspend it in the background. Nothing else here needs Termux.
function termuxCommand(name) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(name, [], { stdio: "ignore" }); } catch { resolve(false); return; }
    child.on("error", () => resolve(false));
    child.on("exit", code => resolve(code === 0));
  });
}

async function holdWakeLock() {
  if (!TERMUX) return false;
  return termuxCommand("termux-wake-lock");
}

function releaseWakeLock() {
  if (!TERMUX) return;
  try { spawn("termux-wake-unlock", [], { stdio: "ignore" }).on("error", () => {}); } catch {}
}

// Every server call gets a deadline. On a phone a fetch can hang on a socket
// that moved from Wi-Fi to mobile data and never answer, which would leave a
// poller stuck for minutes with nothing printed.
async function withTimeout(run, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await run(controller.signal); } finally { clearTimeout(timer); }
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

async function runJob(job) {
  const target = allowedTarget(job.url);
  if (!target) return { id: job.id, error: "That address is not a public web address.", errorCode: "DEVICE_TARGET_REFUSED" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetch(target.href, {
      method: job.method || "GET",
      headers: job.headers || {},
      body: job.body ? Buffer.from(job.body, "base64") : undefined,
      redirect: "manual",
      signal: controller.signal
    });
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_BODY_BYTES) return { id: job.id, error: "That page is too large to relay.", errorCode: "DEVICE_RESPONSE_TOO_LARGE" };
    const headers = {};
    response.headers.forEach((value, name) => {
      const lower = String(name).toLowerCase();
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) return;
      headers[lower] = value;
    });
    respond(job.url, response.status, buffer.length, Date.now() - started);
    return { id: job.id, status: response.status, statusText: response.statusText, headers, bodyB64: buffer.toString("base64") };
  } catch (error) {
    const reason = controller.signal.aborted ? "timed out" : String(error && error.message || error);
    say(`!   ${target.hostname} — ${reason}`);
    return { id: job.id, error: reason, errorCode: controller.signal.aborted ? "DEVICE_RELAY_TIMEOUT" : "DEVICE_RELAY_ERROR" };
  } finally {
    clearTimeout(timer);
  }
}

function respond(url, status, bytes, ms) {
  let host = url;
  try { host = new URL(url).host + new URL(url).pathname; } catch {}
  say(`→   ${status}  ${host}  ${(bytes / 1024).toFixed(1)} kB  ${ms} ms`);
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
  const url = `${server}/api/relay/poll?code=${encodeURIComponent(code)}&wait=${LONG_POLL_MS}`;
  const response = await withTimeout(signal => fetch(url, { headers: { accept: "application/json", "x-veyra-relay-secret": secret }, signal }), POLL_TIMEOUT_MS);
  if (response.status === 204) return null;
  if ([401, 402, 410].includes(response.status)) throw await refusal(response);
  if (!response.ok) throw new Error(`Server answered ${response.status}`);
  const payload = await response.json().catch(() => null);
  return payload && payload.job ? payload.job : null;
}

async function answer(job, result) {
  const url = `${server}/api/relay/result?code=${encodeURIComponent(code)}`;
  const response = await withTimeout(signal => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-veyra-relay-secret": secret },
    body: JSON.stringify(result),
    signal
  }), ANSWER_TIMEOUT_MS);
  if (!response.ok) throw new Error(`Server rejected the answer (${response.status})`);
}

async function poller(index) {
  let failures = 0;
  while (true) {
    try {
      const job = await pollOnce();
      failures = 0;
      if (!job) continue;
      const result = await runJob(job);
      await answer(job, result);
    } catch (error) {
      if (error instanceof RelayRefused && !refusalPrinted) {
        refusalPrinted = true;
        process.stderr.write(`${refusalMessage(error)}\n`);
        releaseWakeLock();
        process.exit(1);
      }
      failures += 1;
      // A phone loses its connection constantly — a lift, a tunnel, a screen
      // that went off. Wait longer each time instead of printing every 3 s.
      const delay = Math.min(30000, 2000 * 2 ** Math.min(failures - 1, 4));
      // One poller reports for the group; three copies of the same line on a
      // phone screen says nothing extra.
      if (index === 0 && (failures === 1 || failures % 12 === 0)) {
        say(`!   relay connection problem (${error && error.message || error}) — retrying in ${Math.round(delay / 1000)}s`);
      }
      await new Promise(resolve => setTimeout(resolve, delay));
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

async function main() {
  if (!/^[A-Za-z0-9_-]{12,64}$/.test(code) || !secret) {
    process.stderr.write([
      "",
      "  Veyra Relay needs the pairing code and secret from your browser.",
      "",
      "  In Veyra: Settings → Veyra VPN → Veyra Relay → Copy command, then run it.",
      "    node veyra-relay.js --code <CODE> --secret <SECRET>",
      "",
      "  On an Android phone, run that command inside Termux after",
      "  `pkg install -y nodejs` (see relay/TERMUX.md).",
      "",
      "  You can also pass --server if you run your own VeyraServer.",
      ""
    ].join("\n"));
    process.exit(1);
  }
  const where = TERMUX ? "Android (Termux)" : os.hostname() || "this computer";
  say(`Veyra Relay on ${where} — paired as ${code.slice(0, 4)}…${code.slice(-4)}`);
  say(`server ${server} · ${POLLERS} connections · runs until you stop it (Ctrl+C)`);
  say(`share  ${server}/relay#code=${code}&secret=${encodeURIComponent(secret)}`);
  say("       open that link on another computer to run a relay for this same session");
  say("       the link carries this session's relay credential — send it only to a machine you control");
  if (TERMUX) {
    const locked = await holdWakeLock();
    if (locked) say("lock   wake lock held — this keeps answering with the screen off");
    else say("!   no wake lock — install termux-api, or keep Termux open; Android may pause this with the screen off");
  }
  const healthUrl = `${server}/api/relay/status?code=${encodeURIComponent(code)}`;
  const healthResponse = await withTimeout(signal => fetch(healthUrl, { headers: { accept: "application/json", "x-veyra-relay-secret": secret }, signal }), HEALTH_TIMEOUT_MS).catch(() => null);
  if (healthResponse && [401, 402, 410].includes(healthResponse.status)) {
    throw await refusal(healthResponse);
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
  // SIGHUP is what Termux sends when its session is closed; releasing the wake
  // lock matters more there than on a desktop, where it does nothing.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    try {
      process.on(signal, () => {
        releaseWakeLock();
        say("stopped — Veyra stops using this relay immediately");
        process.exit(0);
      });
    } catch {}
  }
  await Promise.all(Array.from({ length: POLLERS }, (_, i) => poller(i)));
}

main().catch(error => {
  releaseWakeLock();
  if (error instanceof RelayRefused) {
    process.stderr.write(refusalMessage(error));
    process.exit(1);
  }
  process.stderr.write(`Veyra Relay stopped: ${error && error.message || error}\n`);
  process.exit(1);
});
