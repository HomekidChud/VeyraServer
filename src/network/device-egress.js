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
// A page can be answered by the relay's own browser (a challenge), which takes
// longer than a plain fetch; the relay still gives up on its own before this.
const JOB_TIMEOUT_MS = 60_000;
// A request body travels to the relay inside the poll answer, base64-encoded,
// so it is bounded separately from the response body.
const MAX_REQUEST_BODY_BYTES = 12 * 1024 * 1024;
// Every request of a relay-only session queues here, so the ceiling has to
// cover a busy page (a document plus a hundred assets) without rejecting work.
const MAX_QUEUE_PER_CODE = 512;
// Jobs in flight on one tunnel. Enough to saturate a page, small enough that a
// relay's browser is never asked for more than it can chew at once.
const MAX_TUNNEL_INFLIGHT = 96;
const MAX_HEADER_COUNT = 64;
const MAX_HEADER_BYTES = 32 * 1024;
// A relayed answer is an ordinary HTTP response, so it can be reused for the
// same session instead of being fetched again from the visitor's machine for
// every reload, duplicate <script> tag or retry. Short by default: the relay is
// a transport, not a CDN.
const ASSET_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 30_000;
const MAX_CACHE_TTL_MS = 300_000;
const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 512;
const MAX_CACHE_ENTRY_BYTES = 4 * 1024 * 1024;
const STATIC_TYPE = /^(?:text\/css|text\/javascript|application\/javascript|application\/x-javascript|image\/|font\/|application\/font|audio\/|video\/|application\/wasm|application\/octet-stream)/i;
const STATIC_PATH = /\.(?:js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|m4s|wasm|json)\b(?:[?#]|$)/i;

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

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

/** How long a relayed answer may be reused, in ms. 0 means never. */
function reuseTtl(url, status, headers) {
  const cacheControl = headerValue(headers, "cache-control").toLowerCase();
  if (/(?:^|,)\s*(?:no-store|private)\b/.test(cacheControl)) return 0;
  if (headerValue(headers, "vary") || headerValue(headers, "set-cookie")) return 0;
  if (status === 404 || status === 410) return NEGATIVE_TTL_MS;
  if (!Number.isFinite(status) || status < 200 || status >= 300 || status === 206) return 0;
  const maxAge = /(?:^|,)\s*max-age\s*=\s*(\d+)/.exec(cacheControl);
  if (maxAge) return Math.min(Number(maxAge[1]) * 1000, MAX_CACHE_TTL_MS);
  if (/\bno-cache\b/.test(cacheControl)) return 0;
  const contentType = headerValue(headers, "content-type");
  if (STATIC_TYPE.test(contentType) || STATIC_PATH.test(String(url))) return ASSET_TTL_MS;
  return 0;
}

function cacheKeyFor(code, method, url, headers) {
  const names = Object.keys(headers).sort();
  const digest = crypto.createHash("sha1")
    .update(code).update("\n").update(method).update("\n").update(url);
  for (const name of names) digest.update("\n").update(name).update(":").update(headers[name]);
  return digest.digest("hex");
}

function responseFrom(record) {
  const buffer = record.buffer || Buffer.alloc(0);
  return new Response(buffer.length ? buffer : null, {
    status: record.status,
    headers: record.headers,
    statusText: record.statusText
  });
}

class DeviceEgress {
  constructor({ timeoutMs = JOB_TIMEOUT_MS, staleMs = AGENT_STALE_MS, now = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    this.staleMs = staleMs;
    this.now = now;
    this.agents = new Map(); // code -> { lastSeen, waiters:Set, queue:[], pending:Map }
    this.sessions = new Map(); // sessionId -> { code, since }
    this.hosts = new Map(); // `${sessionId}|${host}` -> timestamp
    this.cache = new Map(); // hash -> { status, statusText, headers, buffer, expiresAt }
    this.cacheBytes = 0;
    this.inflight = new Map(); // hash -> Promise<record>, so duplicates share one job
    this.metrics = { jobs: 0, completed: 0, failed: 0, timeouts: 0, reused: 0, coalesced: 0 };
  }

  agent(code) {
    const key = normalizeRelayCode(code);
    if (!key) return null;
    let state = this.agents.get(key);
    if (!state) {
      state = { lastSeen: 0, waiters: new Set(), queue: [], pending: new Map(), tunnel: null };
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
      cachedResponses: this.cache.size,
      tunnel: !!state?.tunnel,
      metrics: { ...this.metrics }
    };
  }

  /** Every session currently paired to one relay code. */
  sessionsForCode(code) {
    const key = normalizeRelayCode(code);
    if (!key) return [];
    const out = [];
    for (const [sid, entry] of this.sessions) if (entry?.code === key) out.push(sid);
    return out;
  }

  /** Note that this relay just proved it is running (poll, status, answer, socket). */
  markSeen(code) {
    const state = this.agent(code);
    if (state) state.lastSeen = this.now();
    return state;
  }

  /**
   * A persistent connection from the relay. While it is open, jobs are written
   * to it instead of waiting for the relay's next poll, which removes the poll
   * round trip and the small army of idle requests a page needs otherwise.
   */
  attachTunnel(code, socket) {
    const state = this.markSeen(code);
    if (!state) return null;
    const previous = state.tunnel;
    state.tunnel = socket;
    if (previous && previous !== socket) { try { previous.close(); } catch {} }
    // A job that was waiting for a poller goes out immediately.
    setImmediate(() => this.drainTunnel(state));
    return state;
  }

  detachTunnel(code, socket) {
    const state = this.agents.get(normalizeRelayCode(code));
    if (!state) return false;
    if (state.tunnel && state.tunnel !== socket) return false;
    state.tunnel = null;
    return true;
  }

  tunnelOpen(state) {
    const socket = state?.tunnel;
    return !!socket && socket.readyState === 1;
  }

  drainTunnel(state) {
    if (!this.tunnelOpen(state)) return;
    while (state.queue.length) {
      const next = state.queue[0];
      if (!this.sendTunnel(state, next.job)) break;
      state.queue.shift();
    }
  }

  sendTunnel(state, job) {
    try {
      state.tunnel.send(JSON.stringify({ type: "job", job }));
      return true;
    } catch { return false; }
  }

  /**
   * A relay code carrying more than one live session is being shared between
   * people or machines. Nothing that came through it may be cached then: an
   * entry is a copy of a response somebody else's browser asked for.
   */
  codeShared(code, isLive = () => true) {
    return this.sessionsForCode(code).filter(sid => isLive(sid)).length > 1;
  }

  /** Forget bindings whose session no longer exists. */
  pruneSessions(isLive = () => true) {
    for (const [sid, entry] of this.sessions) if (!entry || !isLive(sid)) this.sessions.delete(sid);
  }

  /** Bind a session to a relay code (first request that carries the code wins). */
  pairSession(sessionId, code) {
    const sid = String(sessionId || "");
    const key = normalizeRelayCode(code);
    if (!sid || !key) return false;
    this.sessions.set(sid, { code: key, since: this.now() });
    return true;
  }

  /** Forget a session's relay binding (used when a relay is revoked). */
  unpairSession(sessionId) {
    return this.sessions.delete(String(sessionId || ""));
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
    setImmediate(() => this.drainTunnel(state));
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
    const method = String(init.method || "GET").toUpperCase();
    const headers = {};
    const source = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
    source.forEach((value, name) => {
      const lower = String(name).toLowerCase();
      if (["host", "connection", "content-length", "accept-encoding"].includes(lower)) return;
      headers[lower] = String(value);
    });
    headers["accept-encoding"] = "identity"; // the relay hands back a decoded buffer
    const target = String(url);
    if (init.body && Buffer.byteLength(init.body) > MAX_REQUEST_BODY_BYTES) {
      throw Object.assign(new Error("That upload is too large to send through the Veyra Relay."), { code: "DEVICE_REQUEST_TOO_LARGE" });
    }
    const body = init.body ? Buffer.from(init.body).toString("base64") : undefined;
    // Only a plain GET is reusable: it is the shape a page repeats, and it has
    // no request body that a share would silently drop. When the relay code is
    // shared between sessions nothing is reused at all.
    const cacheable = !this.codeShared(key);
    const cacheKey = cacheable && method === "GET" && !body ? cacheKeyFor(key, method, target, headers) : "";

    if (cacheKey) {
      const hit = this.cacheLookup(cacheKey);
      if (hit) { this.metrics.reused += 1; return responseFrom(hit); }
      const shared = this.inflight.get(cacheKey);
      if (shared) { this.metrics.coalesced += 1; return responseFrom(await shared); }
    }

    if (state.queue.length >= MAX_QUEUE_PER_CODE) {
      throw Object.assign(new Error("The Veyra Relay queue is full."), { code: "DEVICE_RELAY_BUSY" });
    }

    const job = { id: crypto.randomUUID(), url: target, method, headers, body, maxBytes: MAX_BODY_BYTES };
    this.metrics.jobs += 1;
    const work = this.dispatch(state, job, init.signal).then(record => {
      if (cacheKey) this.cacheStore(cacheKey, record, target);
      return record;
    });
    if (cacheKey) {
      this.inflight.set(cacheKey, work);
      const settle = () => { if (this.inflight.get(cacheKey) === work) this.inflight.delete(cacheKey); };
      work.then(settle, settle);
    }
    return responseFrom(await work);
  }

  /** Queue one job and resolve with a plain record other callers can share. */
  dispatch(state, job, signal) {
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(job.id);
        this.metrics.timeouts += 1;
        reject(Object.assign(new Error("The Veyra Relay did not answer in time."), { code: "DEVICE_RELAY_TIMEOUT" }));
      }, this.timeoutMs);
      state.pending.set(job.id, { resolve, reject, timer });
      if (signal) {
        signal.addEventListener("abort", () => {
          const entry = state.pending.get(job.id);
          if (entry) {
            state.pending.delete(job.id);
            clearTimeout(entry.timer);
            entry.reject(Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" }));
          }
        }, { once: true });
      }
    });
    // One open socket beats any number of pollers: the job goes out the moment
    // it exists. Pollers stay as the fallback for a relay that cannot tunnel.
    // A burst still has a ceiling: the tunnel is a pipe, not a licence to send
    // five hundred jobs at once and let the relay's browser thrash.
    const tunnelRoom = this.tunnelOpen(state) && state.pending.size < MAX_TUNNEL_INFLIGHT;
    if (tunnelRoom && this.sendTunnel(state, job)) return answer.then(result => this.recordFrom(result));
    const waiter = state.waiters.values().next().value;
    if (waiter) waiter.done(job);
    else state.queue.push({ job });
    return answer.then(result => this.recordFrom(result));
  }

  /** Validate a relay answer and turn it into a reusable record. */
  recordFrom(result) {
    if (!result || result.error) {
      this.metrics.failed += 1;
      throw Object.assign(new Error(String(result?.error || "The relay sent no answer.")), { code: String(result?.errorCode || "DEVICE_RELAY_ERROR") });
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
    return {
      status,
      statusText: String(result.statusText || "").slice(0, 120),
      headers: sanitizeResponseHeaders(result.headers),
      buffer
    };
  }

  cacheLookup(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      this.cacheBytes -= entry.buffer.length;
      return null;
    }
    // Refresh insertion order so the eviction below drops the coldest entry.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  cacheStore(key, record, url) {
    const ttl = reuseTtl(url, record.status, record.headers);
    if (!ttl || record.buffer.length > MAX_CACHE_ENTRY_BYTES) return;
    const previous = this.cache.get(key);
    if (previous) { this.cache.delete(key); this.cacheBytes -= previous.buffer.length; }
    this.cache.set(key, { ...record, expiresAt: this.now() + ttl });
    this.cacheBytes += record.buffer.length;
    while (this.cache.size > MAX_CACHE_ENTRIES || this.cacheBytes > MAX_CACHE_BYTES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cacheBytes -= this.cache.get(oldest).buffer.length;
      this.cache.delete(oldest);
    }
  }

  /** Drop idle agents so a long-lived process does not accumulate codes. */
  sweep() {
    const now = this.now();
    for (const [code, state] of this.agents) {
      if (now - state.lastSeen > this.staleMs * 8 && state.pending.size === 0) this.agents.delete(code);
    }
    for (const [key, stamp] of this.hosts) if (now - stamp > 60 * 60_000) this.hosts.delete(key);
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt > now) continue;
      this.cacheBytes -= entry.buffer.length;
      this.cache.delete(key);
    }
  }
}

module.exports = { DeviceEgress, normalizeRelayCode, relayTargetAllowed, sanitizeResponseHeaders, isPrivateAddress, MAX_QUEUE_PER_CODE };
