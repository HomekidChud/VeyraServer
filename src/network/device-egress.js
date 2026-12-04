"use strict";

/**
 * Veyra Relay — device egress.
 *
 * Some sites refuse Veyra outright: they answer the proxy's network address
 * with their own block page or a security challenge, while the same site
 * loads normally from a home connection. No client-side change can talk a
 * host out of an address-based refusal, so the only real fix is to make the
 * request from an address that host already trusts.
 *
 * This module is the server half of that: a visitor runs the small relay
 * program from `relay/veyra-relay.js` on their own machine, the relay pairs
 * with a code the browser generated, and the proxy falls back to it for
 * requests the direct path had refused. Everything else stays where it was —
 * rewriting, cookies, error codes, cache — because the relay only replaces
 * the upstream transport, never the pipeline.
 *
 * Transport is a long poll: the relay holds an idle GET open, the server hands
 * it one job at a time, the relay answers with the raw upstream response. That
 * keeps the relay dependency-free (it only needs `fetch`, i.e. Node 18+) and
 * means nothing on the visitor's network has to be reachable from the
 * internet.
 */

const crypto = require("crypto");

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const AGENT_STALE_MS = 45_000;
const JOB_TIMEOUT_MS = 30_000;
const MAX_QUEUE_PER_CODE = 96;
const MAX_HEADER_COUNT = 64;
const MAX_HEADER_BYTES = 32 * 1024;

function normalizeRelayCode(value) {
  const code = String(value || "").trim();
  return /^[A-Za-z0-9_-]{12,64}$/.test(code) ? code : "";
}

function isPrivateAddress(address) {
  const a = String(address || "").toLowerCase();
  if (!a) return true;
  if (/^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(a)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(a)) return true;
  if (a === "::1" || a === "::" || /^(?:fc|fd|fe80)/.test(a)) return true;
  return false;
}

/** A relay is only allowed to reach the public web, never the visitor's LAN. */
function relayTargetAllowed(rawUrl) {
  let url;
  try { url = new URL(String(rawUrl || "")); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  if (url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateAddress(host)) return false;
  if (host.includes(":") && isPrivateAddress(host)) return false;
  return true;
}

function sanitizeResponseHeaders(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  let seen = 0;
  let bytes = 0;
  for (const [name, value] of Object.entries(input)) {
    if (seen >= MAX_HEADER_COUNT) break;
    const key = String(name || "").toLowerCase().trim();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
    // Body framing and encoding belong to the proxy: the relay always answers
    // with a decoded, complete buffer, so these would double-count or lie.
    if (["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive", "trailer", "upgrade"].includes(key)) continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    if (!text) continue;
    bytes += key.length + text.length;
    if (bytes > MAX_HEADER_BYTES) break;
    out[key] = text;
    seen += 1;
  }
  return out;
}

class DeviceEgress {
  constructor({ timeoutMs = JOB_TIMEOUT_MS, staleMs = AGENT_STALE_MS, now = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    this.staleMs = staleMs;
    this.now = now;
    this.agents = new Map(); // code -> { lastSeen, waiters:Set, queue:[], pending:Map }
    this.sessions = new Map(); // sessionId -> { code, since }
    this.hosts = new Map(); // `${sessionId}|${host}` -> timestamp
    this.metrics = { jobs: 0, completed: 0, failed: 0, timeouts: 0 };
  }

  agent(code) {
    const key = normalizeRelayCode(code);
    if (!key) return null;
    let state = this.agents.get(key);
    if (!state) {
      state = { lastSeen: 0, waiters: new Set(), queue: [], pending: new Map() };
      this.agents.set(key, state);
    }
    return state;
  }

  connected(code) {
    const state = this.agents.get(normalizeRelayCode(code));
    if (!state) return false;
    return this.now() - state.lastSeen <= this.staleMs;
  }

  status(code) {
    const key = normalizeRelayCode(code);
    const state = this.agents.get(key);
    return {
      paired: !!key,
      connected: this.connected(key),
      lastSeenMs: state ? Math.max(0, this.now() - state.lastSeen) : null,
      queued: state ? state.queue.length : 0,
      inflight: state ? state.pending.size : 0,
      waiting: state ? state.waiters.size : 0,
      metrics: { ...this.metrics }
    };
  }

  /** Bind a session to a relay code (first request that carries the code wins). */
  pairSession(sessionId, code) {
    const sid = String(sessionId || "");
    const key = normalizeRelayCode(code);
    if (!sid || !key) return false;
    this.sessions.set(sid, { code: key, since: this.now() });
    return true;
  }

  codeForSession(sessionId) {
    const entry = this.sessions.get(String(sessionId || ""));
    if (!entry) return "";
    return entry.code;
  }

  /**
   * The session a relay code answers for. A browser that never re-paired keeps
   * its session id as the code, so an unmatched code is its own session id.
   */
  sessionForCode(code) {
    const key = normalizeRelayCode(code);
    if (!key) return "";
    for (const [sid, entry] of this.sessions) if (entry?.code === key) return sid;
    return key;
  }

  /** Record that this session's host was refused upstream, so later requests skip the direct attempt. */
  markHost(sessionId, host) {
    if (!sessionId || !host) return;
    this.hosts.set(`${sessionId}|${host}`, this.now());
  }

  hostMarked(sessionId, host) {
    const stamp = this.hosts.get(`${sessionId}|${host}`);
    if (!stamp) return false;
    if (this.now() - stamp > 30 * 60_000) { this.hosts.delete(`${sessionId}|${host}`); return false; }
    return true;
  }

  /** Long poll: hand the relay one job, or wait for one to appear. */
  poll(code, waitMs = 25_000) {
    const key = normalizeRelayCode(code);
    if (!key) return Promise.resolve(null);
    const state = this.agent(key);
    state.lastSeen = this.now();
    const next = state.queue.shift();
    if (next) return Promise.resolve(next.job);
    const wait = Math.max(1000, Math.min(Number(waitMs) || 25_000, 28_000));
    return new Promise(resolve => {
      const waiter = { resolve };
      const timer = setTimeout(() => {
        state.waiters.delete(waiter);
        resolve(null);
      }, wait);
      waiter.done = job => { clearTimeout(timer); state.waiters.delete(waiter); resolve(job); };
      state.waiters.add(waiter);
    });
  }

  /** Deliver a relay answer back to the waiting request. */
  complete(code, id, payload) {
    const key = normalizeRelayCode(code);
    const state = this.agents.get(key);
    if (!state) return false;
    state.lastSeen = this.now();
    const entry = state.pending.get(String(id || ""));
    if (!entry) return false;
    state.pending.delete(String(id));
    clearTimeout(entry.timer);
    this.metrics.completed += 1;
    entry.resolve(payload && typeof payload === "object" ? payload : { error: "Relay sent an empty answer." });
    return true;
  }

  /** undici-compatible fetch that goes through the paired relay. */
  fetchFor(code) {
    return (url, init = {}) => this.fetch(url, init, code);
  }

  async fetch(url, init = {}, code) {
    const key = normalizeRelayCode(code);
    if (!key || !this.connected(key)) {
      throw Object.assign(new Error("The Veyra Relay on your computer is not connected."), { code: "DEVICE_RELAY_OFFLINE" });
    }
    if (!relayTargetAllowed(url)) {
      throw Object.assign(new Error("The relay only fetches public HTTP(S) addresses."), { code: "DEVICE_TARGET_REFUSED" });
    }
    const state = this.agent(key);
    if (state.queue.length >= MAX_QUEUE_PER_CODE) {
      throw Object.assign(new Error("The Veyra Relay queue is full."), { code: "DEVICE_RELAY_BUSY" });
    }
    const method = String(init.method || "GET").toUpperCase();
    const headers = {};
    const source = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
    source.forEach((value, name) => {
      const lower = String(name).toLowerCase();
      if (["host", "connection", "content-length", "accept-encoding"].includes(lower)) return;
      headers[lower] = String(value);
    });
    headers["accept-encoding"] = "identity"; // the relay hands back a decoded buffer
    const body = init.body ? Buffer.from(init.body).toString("base64") : undefined;
    const job = { id: crypto.randomUUID(), url: String(url), method, headers, body, maxBytes: MAX_BODY_BYTES };
    this.metrics.jobs += 1;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(job.id);
        this.metrics.timeouts += 1;
        reject(Object.assign(new Error("The Veyra Relay did not answer in time."), { code: "DEVICE_RELAY_TIMEOUT" }));
      }, this.timeoutMs);
      state.pending.set(job.id, { resolve, reject, timer });
    });
    const waiter = state.waiters.values().next().value;
    if (waiter) waiter.done(job);
    else state.queue.push({ job });
    const signal = init.signal;
    if (signal) {
      signal.addEventListener("abort", () => {
        const entry = state.pending.get(job.id);
        if (entry) { state.pending.delete(job.id); clearTimeout(entry.timer); entry.reject(Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" })); }
      }, { once: true });
    }
    const result = await answer;
    if (result.error) {
      this.metrics.failed += 1;
      throw Object.assign(new Error(String(result.error)), { code: String(result.errorCode || "DEVICE_RELAY_ERROR") });
    }
    const status = Number(result.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      this.metrics.failed += 1;
      throw Object.assign(new Error("The relay returned an invalid status."), { code: "DEVICE_RELAY_ERROR" });
    }
    const buffer = Buffer.from(String(result.bodyB64 || ""), "base64");
    if (buffer.length > MAX_BODY_BYTES) {
      throw Object.assign(new Error("The relay answer was too large."), { code: "DEVICE_RESPONSE_TOO_LARGE" });
    }
    const responseHeaders = sanitizeResponseHeaders(result.headers);
    return new Response(buffer.length ? buffer : null, {
      status,
      headers: responseHeaders,
      statusText: String(result.statusText || "").slice(0, 120)
    });
  }

  /** Drop idle agents so a long-lived process does not accumulate codes. */
  sweep() {
    const now = this.now();
    for (const [code, state] of this.agents) {
      if (now - state.lastSeen > this.staleMs * 8 && state.pending.size === 0) this.agents.delete(code);
    }
    for (const [key, stamp] of this.hosts) if (now - stamp > 60 * 60_000) this.hosts.delete(key);
  }
}

module.exports = { DeviceEgress, normalizeRelayCode, relayTargetAllowed, sanitizeResponseHeaders, isPrivateAddress };
