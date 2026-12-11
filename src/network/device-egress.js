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

// A relayed answer is a whole response, and a game payload is not a document:
// poxel.io's engine is a 25.4 MB wasm file plus an 8.5 MB data archive, so a
// 12 MiB ceiling made it impossible to load the site at all. The cap is the
// relay's own (VEYRA_RELAY_MAX_BYTES on the visitor's machine); this side only
// has to be at least as wide, or it would reject an answer the relay was told
// was allowed.
const MAX_BODY_BYTES = Number(process.env.MAX_RELAY_BODY_BYTES || 64 * 1024 * 1024);
const AGENT_STALE_MS = 45_000;
// A page can be answered by the relay's own browser (a challenge), which takes
// longer than a plain fetch; the relay still gives up on its own before this.
const JOB_TIMEOUT_MS = 60_000;
// Headroom above the relay's own render budget (which the server sends as
// `timeoutMs`), so the relay always answers before the server gives up.
const RENDER_TIMEOUT_MS = Number(process.env.RELAY_RENDER_TIMEOUT_MS || 120_000);
// A request body travels to the relay inside the poll answer, base64-encoded,
// so it is bounded separately from the response body.
const MAX_REQUEST_BODY_BYTES = 12 * 1024 * 1024;
// Every request of a relay-only session queues here, so the ceiling has to
// cover a busy page (a document plus a hundred assets) without rejecting work.
const MAX_QUEUE_PER_CODE = 512;
// Jobs in flight on one tunnel. The tunnel used to dispatch up to 96 at once,
// which is more than a home uplink or one browser can answer: a page's assets
// queued behind each other on the visitor's upload while a challenge solve
// starved everything else, and every one of them raced the request timeout.
// A small, honest ceiling keeps the pipe busy without making the relay thrash.
const MAX_TUNNEL_INFLIGHT = Number(process.env.RELAY_INFLIGHT || 16);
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
// Compressed payloads count: engines ship `scene.wasm.br` and `game.data.br`,
// and the old pattern stopped at the `.wasm`/`.json` only when nothing followed
// it, so those files were treated as ordinary documents.
const STATIC_PATH = /\.(?:js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|m4s|wasm|data|unityweb|pck|bin|json|atlas|bundle)(?:\.(?:br|gz|zst))?(?:[?#]|$)/i;
// What a browser asks for when it wants a subresource rather than a page.
const ASSET_DEST = /^(?:script|style|image|font|audio|video|track|manifest|worker|sharedworker|embed|object|empty)$/i;
const DOCUMENT_DEST = /^(?:document|iframe|frame)$/i;
// A big asset over a home uplink needs longer than a document does: the relay
// buffers it, and the answer then travels back up that same line. Shared with
// the server so the relay's budget, the tunnel's budget and the proxy's own
// timeout agree instead of all three expiring at different moments.
const ASSET_TIMEOUT_MS = Number(process.env.RELAY_ASSET_TIMEOUT_MS || 120_000);
// How much slack the waiting side gives the relay to report its own timeout
// before the job is declared lost. Without it the server gives up first and
// the relay's error never reaches the visitor.
const ASSET_TIMEOUT_SLACK_MS = 15_000;

/** True when this request is a page's subresource rather than a page. */
function isLargeAssetRequest(rawUrl, headers = {}, { render = false } = {}) {
  if (render) return false;
  const dest = String(headers["sec-fetch-dest"] || headers["Sec-Fetch-Dest"] || "").toLowerCase();
  if (DOCUMENT_DEST.test(dest)) return false;
  if (ASSET_DEST.test(dest)) return true;
  try {
    const url = new URL(String(rawUrl || ""));
    if (STATIC_PATH.test(`${url.pathname}${url.search}`)) return true;
  } catch { /* not a URL: leave it to the accept header below */ }
  const accept = String(headers.accept || headers.Accept || "").toLowerCase();
  if (!accept) return false;
  // The proxy's own default accept lists text/html first for every request, so
  // the presence of html means "a page" and the absence of it plus an asset
  // type means "a payload".
  if (/text\/html|application\/xhtml/.test(accept)) return false;
  return /wasm|octet-stream|application\/x-|image\/|font\/|video\/|audio\//.test(accept);
}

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
function relayTargetAllowed(rawUrl, { websocket = false } = {}) {
  let url;
  try { url = new URL(String(rawUrl || "")); } catch { return false; }
  const protocols = websocket ? /^(?:https?|wss?):$/ : /^https?:$/;
  if (!protocols.test(url.protocol)) return false;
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

/** Request headers the relay may be asked to send, bounded and lower-cased. */
function sanitizeRequestHeaders(input) {
  const out = {};
  if (!input || typeof input !== "object") return out;
  let count = 0;
  for (const [name, value] of Object.entries(input)) {
    if (count >= MAX_HEADER_COUNT) break;
    const key = String(name || "").toLowerCase().trim();
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) continue;
    if (["host", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "content-length"].includes(key)) continue;
    const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    if (!text || text.length > 4096) continue;
    out[key] = text;
    count += 1;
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
  constructor({ timeoutMs = JOB_TIMEOUT_MS, renderTimeoutMs = RENDER_TIMEOUT_MS, staleMs = AGENT_STALE_MS, now = Date.now } = {}) {
    this.timeoutMs = timeoutMs;
    // A render is a whole page in somebody's browser: the warm visit to the
    // origin, the challenge that has to clear, the scripts that have to finish
    // and then a serialisation of the finished document. Ninety seconds was
    // shorter than that path on anything slow, so Google's own search page was
    // cancelled mid-render and recorded as a job with no status at all.
    this.renderTimeoutMs = renderTimeoutMs;
    this.staleMs = staleMs;
    this.now = now;
    this.agents = new Map(); // code -> { lastSeen, waiters:Set, queue:[], pending:Map }
    this.sessions = new Map(); // sessionId -> { code, since }
    this.hosts = new Map(); // `${sessionId}|${host}` -> timestamp
    this.cache = new Map(); // hash -> { status, statusText, headers, buffer, expiresAt }
    this.cacheBytes = 0;
    this.inflight = new Map(); // hash -> Promise<record>, so duplicates share one job
    // Long-lived channels: WebSockets, and later any other duplex stream. They
    // are not request/response jobs, so they live outside `pending`.
    this.streams = new Map(); // id -> { code, hooks, opened, settled }
    this.metrics = { jobs: 0, completed: 0, failed: 0, timeouts: 0, reused: 0, coalesced: 0 };
    // What just happened on this relay, so Settings → Relay overview can show
    // it instead of guessing. A ring buffer, not a log: the newest 120 requests
    // is plenty to see whether a page is being refused, retried or served from
    // the cache, and it cannot grow with a long browsing session.
    this.startedAt = this.now();
    this.firstSeen = new Map(); // code -> timestamp this relay was first seen
    // Tagged by relay code: one server answers many relays, and one person's
    // browsing history is not another person's business.
    this.recent = [];
    this.counters = new Map(); // code -> { tunnel, poll, blocked, bytes, byHost }
    // What this relay program can do beyond plain fetching. A relay reports it
    // on every poll and tunnel handshake; a program that predates a capability
    // simply never claims it, and the server refuses to ask for it.
    this.caps = new Map(); // code -> Set<string>
    // Hosts this session asked to have rendered in the visitor's own browser.
    // Remembered per session so the render survives the escaped-path redirect
    // and every in-page navigation, not just the first document.
    this.renderHosts = new Map(); // `${sessionId}|${host}` -> timestamp
    // One relay code can be paired to more than one computer — the same code
    // pasted on a laptop and a desktop. They cannot both hold the tunnel, so
    // they take turns, and whoever is holding it answers for the other. That
    // makes "the relay is broken" hard to pin on a machine: this keeps one
    // record per machine seen with the code, so the status page can say which
    // computer answered, which one can actually render, and which one failed.
    this.instances = new Map(); // code -> Map(machineId -> { host, ... })
  }

  /**
   * Which computer this is. A relay names itself when it connects — host name,
   * platform, the browser it would use — so two machines on one code stop
   * looking like one schizophrenic relay and start looking like two computers.
   */
  noteInstance(code, info = {}) {
    const key = normalizeRelayCode(code);
    const id = String(info.id || info.host || "").trim().slice(0, 80);
    if (!key || !id) return null;
    let machines = this.instances.get(key);
    if (!machines) { machines = new Map(); this.instances.set(key, machines); }
    const now = this.now();
    let record = machines.get(id);
    if (!record) {
      record = { id, host: id, platform: "", browser: "", firstSeen: now, connects: 0, renders: 0, failedRenders: 0, browserTest: null };
      machines.set(id, record);
    }
    record.lastSeen = now;
    if (info.platform) record.platform = String(info.platform).slice(0, 40);
    if (info.browser) record.browser = String(info.browser).slice(0, 200);
    if (info.canRender != null) record.canRender = info.canRender !== false;
    if (info.connect) record.connects += 1;
    return record;
  }

  /** A machine answered whether it can render at all, and how it knows. */
  browserTestReport(code, id, result = {}) {
    const record = this.noteInstance(code, { id });
    if (!record) return null;
    record.browserTest = {
      ok: !!result.ok,
      ms: Number(result.ms) || 0,
      error: String(result.error || "").slice(0, 300),
      browser: String(result.browser || "").slice(0, 200),
      at: this.now()
    };
    record.canRender = !!result.ok;
    return record;
  }

  /** How this code's machines look right now, newest first. */
  instanceView(code, staleMs = 20 * 60_000) {
    const machines = this.instances.get(normalizeRelayCode(code));
    if (!machines) return [];
    const now = this.now();
    return [...machines.values()]
      .filter(record => now - record.lastSeen <= staleMs)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map(record => ({
        id: record.id,
        host: record.host,
        platform: record.platform,
        browser: record.browser,
        canRender: record.canRender !== false,
        connects: record.connects,
        browserTest: record.browserTest,
        lastSeenMs: Math.max(0, now - record.lastSeen)
      }));
  }

  /** Record the capabilities a relay program announced. */
  setCaps(code, raw) {
    const key = normalizeRelayCode(code);
    if (!key) return;
    const list = Array.isArray(raw) ? raw : String(raw || "").split(",");
    const caps = new Set(list.map(value => String(value || "").trim().toLowerCase()).filter(Boolean));
    if (caps.size) this.caps.set(key, caps);
  }

  /**
   * Which build of the relay program this code is running. Reported by both the
   * poll and the tunnel, because a tunnel-only relay never polls and would
   * otherwise look permanently out of date.
   */
  setScript(code, script) {
    const key = normalizeRelayCode(code);
    if (!key || !script) return;
    this.agent(key).script = String(script).slice(0, 64);
  }

  /** Does this relay render pages in the visitor's own browser? */
  renderCapable(code) {
    const key = normalizeRelayCode(code);
    if (!key) return false;
    if (!this.connected(key)) return false;
    return !!this.caps.get(key)?.has("render");
  }

  /**
   * Does this relay press and type in the visitor's own browser?
   *
   * A rendered document can be displayed but not driven: a consent wall's
   * button lives in the browser that opened it, not in the HTML Veyra was
   * handed. A relay that can act keeps that tab and presses in it, so the
   * click (and the cookie it earns) happens on the visitor's connection.
   */
  actCapable(code) {
    const key = normalizeRelayCode(code);
    if (!key) return false;
    if (!this.connected(key)) return false;
    return !!this.caps.get(key)?.has("act");
  }

  /**
   * Press a point on a page in the visitor's own browser and return the page
   * that results. The relay keeps the tab, so the next press lands in the same
   * browser state instead of a fresh load.
   */
  async act(code, payload = {}) {
    const key = normalizeRelayCode(code);
    if (!key) throw Object.assign(new Error("A relay code is required."), { code: "DEVICE_RELAY_UNKNOWN" });
    if (!this.connected(key)) throw Object.assign(new Error("That relay is not connected."), { code: "DEVICE_RELAY_OFFLINE" });
    if (!this.actCapable(key)) throw Object.assign(new Error("That relay's browser cannot press a page. Start it with --browser on."), { code: "DEVICE_RELAY_NO_ACT" });
    const actions = (Array.isArray(payload.actions) ? payload.actions : []).slice(0, 20).map(action => ({
      kind: String(action?.kind || "click").slice(0, 12),
      x: Number.isFinite(Number(action?.x)) ? Math.round(Number(action.x)) : undefined,
      y: Number.isFinite(Number(action?.y)) ? Math.round(Number(action.y)) : undefined,
      selector: String(action?.selector || "").slice(0, 400),
      text: String(action?.text || "").slice(0, 200),
      value: action?.value == null ? undefined : String(action.value).slice(0, 2000),
      key: String(action?.key || "").slice(0, 24),
      ms: Number.isFinite(Number(action?.ms)) ? Math.max(0, Math.min(Number(action.ms), 10000)) : undefined
    }));
    const fields = (Array.isArray(payload.fields) ? payload.fields : []).slice(0, 40).map((field, index) => ({
      selector: String(field?.selector || "").slice(0, 400),
      value: field?.value == null ? "" : String(field.value).slice(0, 2000),
      index: Number.isFinite(Number(field?.index)) ? Math.max(0, Math.min(Number(field.index), 200)) : index,
      press: field?.press === "enter" ? "enter" : ""
    })).filter(field => field.selector);
    const viewport = payload.viewport && typeof payload.viewport === "object"
      ? { width: Math.max(320, Math.min(Number(payload.viewport.width) || 1280, 3840)), height: Math.max(240, Math.min(Number(payload.viewport.height) || 900, 2160)) }
      : null;
    if (!actions.length && !fields.length) {
      throw Object.assign(new Error("Nothing to press."), { code: "DEVICE_RELAY_ACT_EMPTY" });
    }
    const job = {
      id: crypto.randomUUID(),
      kind: "act",
      url: String(payload.url || ""),
      actions,
      fields,
      viewport,
      settleMs: Math.max(0, Math.min(Number(payload.settleMs) || 1500, 8000)),
      timeoutMs: Math.max(this.timeoutMs, 75_000),
      // A press is what the visitor is waiting for; the assets behind the page
      // can wait the second it takes to deliver it.
      priority: 2
    };
    const record = await this.dispatch(this.agent(key), job);
    this.markRenderHost(String(payload.sessionId || ""), (() => {
      try { return new URL(job.url).hostname.replace(/^www\./, ""); } catch { return ""; }
    })());
    return record;
  }

  capabilities(code) {
    const key = normalizeRelayCode(code);
    return key ? [...(this.caps.get(key) || [])] : [];
  }

  /** Ask for this session's host to be rendered by the relay's own browser. */
  markRenderHost(sessionId, host) {
    if (!sessionId || !host) return;
    this.renderHosts.set(`${sessionId}|${host}`, this.now());
  }

  renderHostMarked(sessionId, host) {
    if (!sessionId || !host) return false;
    const key = `${sessionId}|${host}`;
    const stamp = this.renderHosts.get(key);
    if (!stamp) return false;
    if (this.now() - stamp > 30 * 60_000) { this.renderHosts.delete(key); return false; }
    return true;
  }

  countersFor(code) {
    const key = normalizeRelayCode(code) || "";
    let counters = this.counters.get(key);
    if (!counters) {
      counters = { tunnel: 0, poll: 0, blocked: 0, bytes: 0, byHost: new Map() };
      this.counters.set(key, counters);
    }
    return counters;
  }

  /** Remember one finished or failed job for the live overview. */
  noteRequest({ code, url, method = "GET", status = 0, ms = 0, bytes = 0, via = "tunnel", error = "" }) {
    const key = normalizeRelayCode(code) || "";
    const counters = this.countersFor(key);
    let host = "";
    let path = "";
    try { const parsed = new URL(url); host = parsed.host; path = parsed.pathname + parsed.search; } catch { path = String(url || ""); }
    const entry = {
      code: key,
      at: this.now(),
      host,
      path: path.slice(0, 180),
      method: String(method || "GET").toUpperCase().slice(0, 8),
      status: Number(status) || 0,
      ms: Math.max(0, Math.round(Number(ms) || 0)),
      bytes: Math.max(0, Math.round(Number(bytes) || 0)),
      via: via === "poll" ? "poll" : "tunnel"
    };
    if (error) entry.error = String(error).slice(0, 160);
    this.recent.unshift(entry);
    if (this.recent.length > 240) this.recent.length = 240;
    counters.bytes += entry.bytes;
    if (via === "poll") counters.poll += 1; else counters.tunnel += 1;
    if (entry.status === 403 || entry.status === 429 || entry.status === 503) counters.blocked += 1;
    if (host) counters.byHost.set(host, (counters.byHost.get(host) || 0) + 1);
    return entry;
  }

  /**
   * The live view of one relay: connection, queue, counters and the last
   * requests. Deliberately starts from the relay code — never from a session —
   * because the relay outlives sessions, and Settings has to be able to explain
   * a relay that is running with no tab open.
   */
  overview(code) {
    const key = normalizeRelayCode(code);
    const firstSeen = this.firstSeen.get(key) || 0;
    const counters = this.counters.get(key) || { tunnel: 0, poll: 0, blocked: 0, bytes: 0, byHost: new Map() };
    const hosts = [...counters.byHost.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([host, count]) => ({ host, count }));
    return {
      ...this.status(key),
      paired: !!key,
      startedAt: this.startedAt,
      firstSeenAt: firstSeen || null,
      upMs: firstSeen ? Math.max(0, this.now() - firstSeen) : 0,
      sessions: key ? this.sessionsForCode(key) : [],
      streams: key ? [...this.streams.values()].filter(channel => channel.code === key).length : 0,
      counters: {
        tunnel: counters.tunnel, poll: counters.poll, blocked: counters.blocked, bytes: counters.bytes,
        byHost: hosts
      },
      recent: this.recent.filter(entry => entry.code === key).slice(0, 40).map(({ code: _code, ...rest }) => rest)
    };
  }

  agent(code) {
    const key = normalizeRelayCode(code);
    if (!key) return null;
    let state = this.agents.get(key);
    if (!state) {
      state = { code: key, lastSeen: 0, waiters: new Set(), queue: [], pending: new Map(), tunnel: null, script: "" };
      this.agents.set(key, state);
      if (!this.firstSeen.has(key)) this.firstSeen.set(key, this.now());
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
      caps: state ? this.capabilities(key) : [],
      script: state ? state.script || "" : "",
      instances: this.instanceView(key),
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
    // The job the socket was carrying is not lost work. A tunnel that blinks
    // while a page is rendering used to take the job with it: the relay never
    // received it, the request waited out its whole timeout, and the tab sat on
    // "Loading…" for a page the visitor's browser had already drawn. Put those
    // jobs back at the front of the queue so the reconnecting relay takes them.
    const carried = [];
    for (const entry of state.pending.values()) {
      if (entry?.job && entry.job.via === "tunnel") carried.push(entry.job);
    }
    for (let i = carried.length - 1; i >= 0; i -= 1) {
      carried[i].via = "poll";
      state.queue.unshift({ job: carried[i] });
    }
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
    for (const key of this.renderHosts.keys()) if (!isLive(key.slice(0, key.indexOf("|")))) this.renderHosts.delete(key);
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
  poll(code, waitMs = 25_000, caps = "", script = "") {
    const key = normalizeRelayCode(code);
    if (!key) return Promise.resolve(null);
    const state = this.agent(key);
    state.lastSeen = this.now();
    if (caps) this.setCaps(key, caps);
    // Which build of the relay program is running on the visitor's machine. The
    // supervisor passes its version down to the worker, so this is also the
    // proof that a self-update landed without anyone touching the terminal.
    if (script) state.script = String(script).slice(0, 64);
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
    // A stream event is addressed to a channel, not to a waiting job.
    if (payload && typeof payload.kind === "string" && payload.kind.startsWith("ws-")) {
      return this.streamEvent(key, String(id || ""), payload);
    }
    if (payload && typeof payload.kind === "string" && payload.kind.startsWith("stream-")) {
      return this.bytesEvent(key, String(id || ""), payload);
    }
    const entry = state.pending.get(String(id || ""));
    if (!entry) return false;
    state.pending.delete(String(id));
    clearTimeout(entry.timer);
    this.metrics.completed += 1;
    entry.resolve(payload && typeof payload === "object" ? payload : { error: "Relay sent an empty answer." });
    setImmediate(() => this.drainTunnel(state));
    return true;
  }

  /**
   * Open a WebSocket from the visitor's machine.
   *
   * A WebSocket cannot be carried by the request/response channel: it is a
   * bidirectional stream that outlives any single job. So the relay is asked to
   * dial it (`ws-open`), and after that both directions are frames addressed to
   * the same channel id: `ws-send` going out, `ws-frame`/`ws-close` coming back.
   * The relay keeps its own socket; this side never touches the site directly,
   * which is the entire point — a socket opened here would come from Veyra's
   * address and be refused exactly like a page would be.
   */
  openWebSocket(code, { url, headers = {}, protocols = [] } = {}, hooks = {}) {
    const key = normalizeRelayCode(code);
    if (!key || !this.connected(key)) {
      return Promise.reject(Object.assign(new Error("The Veyra Relay on your computer is not connected."), { code: "DEVICE_RELAY_OFFLINE" }));
    }
    if (!relayTargetAllowed(url, { websocket: true })) {
      return Promise.reject(Object.assign(new Error("The relay only opens sockets to public addresses."), { code: "DEVICE_TARGET_REFUSED" }));
    }
    const state = this.agent(key);
    const id = crypto.randomUUID();
    const channel = { id, code: key, hooks, closed: false, sent: 0 };
    this.streams.set(id, channel);

    const opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.streams.delete(id);
        this.closeRelaySocket(key, channel, 1011, "handshake timeout");
        reject(Object.assign(new Error("The Veyra Relay did not open that WebSocket in time."), { code: "DEVICE_RELAY_TIMEOUT" }));
      }, Math.max(15000, Math.min(this.timeoutMs, 30000)));
      channel.settle = (error, value) => {
        clearTimeout(timer);
        if (error) { this.streams.delete(id); reject(error); }
        else resolve(value);
      };
    });

    const job = { id, kind: "ws-open", url: String(url), headers: sanitizeRequestHeaders(headers), protocols: protocols.map(p => String(p)).filter(Boolean).slice(0, 8) };
    this.metrics.jobs += 1;
    this.dispatchChannel(state, job);
    return opened;
  }

  /** Send one frame from the browser to the site, through the relay. */
  sendRelaySocket(code, channel, data, binary = false) {
    if (!channel || channel.closed) return false;
    const state = this.agents.get(normalizeRelayCode(code));
    if (!state || !this.connected(normalizeRelayCode(code))) return false;
    const payload = binary
      ? { kind: "ws-send", id: channel.id, dataB64: Buffer.from(data || []).toString("base64") }
      : { kind: "ws-send", id: channel.id, text: String(data ?? "") };
    channel.sent += 1;
    this.dispatchChannel(state, payload);
    return true;
  }

  /** Ask the relay to close the site's socket and forget the channel. */
  closeRelaySocket(code, channel, closeCode = 1000, reason = "") {
    if (!channel) return false;
    if (channel.closed) return true;
    channel.closed = true;
    this.streams.delete(channel.id);
    const state = this.agents.get(normalizeRelayCode(code));
    if (state) this.dispatchChannel(state, { kind: "ws-close", id: channel.id, closeCode, reason: String(reason || "").slice(0, 120) });
    return true;
  }

  /** An event from the relay for one channel. Returns false if it is unknown. */
  streamEvent(code, id, payload) {
    const channel = this.streams.get(id);
    if (!channel) return false;
    if (payload.kind === "ws-open") {
      channel.ready = true;
      channel.protocol = String(payload.protocol || "");
      // `onmessage`/`onclose` stay writable after open so the caller can wire
      // them at any point before the first frame arrives.
      const handle = {
        id,
        protocol: channel.protocol,
        send: (data, binary) => this.sendRelaySocket(code, channel, data, binary),
        close: (closeCode, reason) => this.closeRelaySocket(code, channel, closeCode, reason),
        get onmessage() { return channel.hooks.onmessage; },
        set onmessage(fn) { channel.hooks.onmessage = fn; },
        get onclose() { return channel.hooks.onclose; },
        set onclose(fn) { channel.hooks.onclose = fn; }
      };
      channel.settle?.(null, handle);
      return true;
    }
    // A burst of frames from the site in one uplink. Delivered in order, so a
    // page that batches its own messages still sees them as a sequence.
    if (payload.kind === "ws-frames" && Array.isArray(payload.frames)) {
      for (const frame of payload.frames.slice(0, 512)) {
        if (frame && typeof frame === "object") this.streamEvent(code, id, { ...frame, kind: "ws-frame" });
      }
      return true;
    }
    if (payload.kind === "ws-frame") {
      const data = payload.dataB64 ? Buffer.from(String(payload.dataB64), "base64") : String(payload.text ?? "");
      try { channel.hooks.onmessage?.(data, !!payload.dataB64); } catch {}
      return true;
    }
    if (payload.kind === "ws-close") {
      channel.closed = true;
      this.streams.delete(id);
      channel.settle?.(Object.assign(new Error(String(payload.reason || "The site closed the WebSocket.")), { code: "DEVICE_WS_CLOSED" }));
      try { channel.hooks.onclose?.(Number(payload.closeCode) || 1000, String(payload.reason || "")); } catch {}
      return true;
    }
    if (payload.kind === "ws-error") {
      channel.closed = true;
      this.streams.delete(id);
      const error = Object.assign(new Error(String(payload.error || "The relay could not open that WebSocket.")), { code: String(payload.errorCode || "DEVICE_WS_ERROR") });
      channel.settle?.(error);
      try { channel.hooks.onclose?.(1011, error.message); } catch {}
      return true;
    }
    return false;
  }

  /**
   * Hand a channel job to the relay. These are not awaited, because a stream is
   * not a request: there is no response to wait for. The tunnel is preferred so
   * a frame is written the moment it exists; pollers carry it otherwise.
   */
  dispatchChannel(state, payload) {
    if (this.tunnelOpen(state) && this.sendTunnel(state, payload)) return;
    const waiter = state.waiters.values().next().value;
    if (waiter) waiter.done(payload);
    else this.enqueue(state, payload);
  }

  /**
   * Fetch a response as it arrives instead of all at once.
   *
   * Server-sent events — a ChatGPT reply being typed out, a live log, a progress
   * bar — never finish, so collecting them into one buffer means the page shows
   * nothing until the answer has already been given up on. The relay streams the
   * body one chunk at a time, and this hands the caller a normal streaming
   * Response, so the rest of the pipeline cannot tell the difference.
   */
  fetchEventStream(url, init = {}, code) {
    const key = normalizeRelayCode(code);
    if (!key || !this.connected(key)) {
      return Promise.reject(Object.assign(new Error("The Veyra Relay on your computer is not connected."), { code: "DEVICE_RELAY_OFFLINE" }));
    }
    if (!relayTargetAllowed(url)) {
      return Promise.reject(Object.assign(new Error("The relay only fetches public HTTP(S) addresses."), { code: "DEVICE_TARGET_REFUSED" }));
    }
    const state = this.agent(key);
    const id = crypto.randomUUID();
    const method = String(init.method || "GET").toUpperCase();
    const headers = sanitizeRequestHeaders(init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : (init.headers || {}));
    headers["accept-encoding"] = "identity";
    const body = init.body ? Buffer.from(init.body).toString("base64") : undefined;

    let controller = null;
    let finished = false;
    const channel = { id, code: key, finished: false };
    this.streams.set(id, channel);

    const stream = new ReadableStream({
      start: c => { controller = c; channel.controller = c; },
      cancel: () => {
        // The page navigated away or closed the stream: stop the relay too, or
        // the visitor's machine keeps pulling bytes nobody will read.
        channel.finished = true;
        this.streams.delete(id);
        this.dispatchChannel(state, { kind: "stream-close", id });
      }
    });

    const opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        channel.finished = true;
        this.streams.delete(id);
        this.dispatchChannel(state, { kind: "stream-close", id });
        reject(Object.assign(new Error("The Veyra Relay did not open that stream in time."), { code: "DEVICE_RELAY_TIMEOUT" }));
      }, Math.max(15000, Math.min(this.timeoutMs, 30000)));
      channel.settle = (error, response) => {
        clearTimeout(timer);
        if (error) { channel.finished = true; this.streams.delete(id); reject(error); return; }
        finished = true;
        resolve(response);
      };
    });

    init.signal?.addEventListener?.("abort", () => {
      if (channel.finished) return;
      channel.finished = true;
      this.streams.delete(id);
      this.dispatchChannel(state, { kind: "stream-close", id });
      channel.settle?.(Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" }));
    }, { once: true });

    this.metrics.jobs += 1;
    this.dispatchChannel(state, { id, kind: "stream-open", url: String(url), method, headers, body });

    return opened.then(meta => new Response(stream, {
      // An error status is still a stream — a 401 arrives as an event too — so
      // the body is handed on regardless and closed by the relay's own end.
      status: Number(meta.status) || 200,
      statusText: String(meta.statusText || ""),
      headers: sanitizeResponseHeaders(meta.headers)
    }));
  }

  /** A chunk, the end, or a failure of one streamed response. */
  bytesEvent(code, id, payload) {
    const channel = this.streams.get(id);
    if (!channel) return false;
    if (payload.kind === "stream-open") {
      channel.opened = true;
      channel.settle?.(null, {
        status: Number(payload.status) || 200,
        statusText: String(payload.statusText || ""),
        headers: payload.headers && typeof payload.headers === "object" ? payload.headers : {}
      });
      return true;
    }

    // Chunks can outrun the caller awaiting the open promise, so anything that
    // arrives early waits in `queue` and is flushed in order.
    const flush = () => {
      const target = channel.controller;
      if (!target || !channel.queue?.length) return;
      for (const buffer of channel.queue) { try { target.enqueue(new Uint8Array(buffer)); } catch {} }
      channel.queue = [];
    };

    if (payload.kind === "stream-chunk") {
      const buffer = Buffer.from(String(payload.dataB64 || ""), "base64");
      if (!buffer.length) return true;
      if (channel.controller) { try { channel.controller.enqueue(new Uint8Array(buffer)); } catch {} }
      else (channel.queue ||= []).push(buffer);
      return true;
    }

    if (payload.kind === "stream-end") {
      flush();
      try { channel.controller?.close(); } catch {}
      channel.finished = true;
      this.streams.delete(id);
      return true;
    }

    if (payload.kind === "stream-error") {
      channel.finished = true;
      this.streams.delete(id);
      const error = Object.assign(new Error(String(payload.error || "The relay's stream failed.")), { code: "DEVICE_RELAY_ERROR" });
      // Before the response exists there is nothing to fail but the promise;
      // after it, the reader is told the body ended badly rather than cleanly.
      if (!channel.opened) channel.settle?.(error);
      else { try { channel.controller?.error(error); } catch {} }
      return true;
    }
    return false;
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
    // An event stream never becomes a buffer: hand it to the streaming path
    // rather than waiting for a body that will not finish.
    if (/text\/event-stream/i.test(source.get("accept") || "")) {
      return this.fetchEventStream(url, init, code);
    }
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
    const cacheable = !this.codeShared(key) && !init.render;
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

    // A page that needs a real browser is rendered by the relay's own Chrome,
    // not by Veyra's hosted lane: the whole point of relay-only is that nothing
    // leaves from Veyra's address. A program that does not advertise `render`
    // is asked for a plain fetch instead, so an older relay still works.
    const render = !!init.render && this.renderCapable(key);
    const job = { id: crypto.randomUUID(), url: target, method, headers, body, maxBytes: MAX_BODY_BYTES };
    // One budget for the whole path of a big asset: the relay's own fetch, the
    // tunnel's patience, and the proxy's outer timer. A 55 s ceiling is shorter
    // than a home uplink needs to carry an 8.5 MB payload back up, so the file
    // the page is waiting on was being cancelled while it was still arriving.
    const asset = method === "GET" && isLargeAssetRequest(target, headers, { render });
    if (asset) {
      job.asset = true;
      job.deadlineMs = ASSET_TIMEOUT_MS;
      job.timeoutMs = ASSET_TIMEOUT_MS + ASSET_TIMEOUT_SLACK_MS;
    }
    // A page and the press on it come before the assets behind them: an
    // eighteen-file engine must not push the document the visitor is waiting
    // for to the back of the queue.
    job.priority = render ? 3 : (asset ? 0 : 1);
    if (render) {
      job.kind = "render";
      job.render = true;
      job.settleMs = Math.max(0, Math.min(Number(init.settleMs) || 1500, 8000));
      job.timeoutMs = Math.max(this.timeoutMs, this.renderTimeoutMs);
    }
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
  dispatch(state, job, signal, { raw = false } = {}) {
    job.relayCode = state.code || job.relayCode;
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(job.id);
        this.metrics.timeouts += 1;
        reject(Object.assign(new Error("The Veyra Relay did not answer in time."), { code: "DEVICE_RELAY_TIMEOUT" }));
      }, Number(job.timeoutMs) || this.timeoutMs);
      state.pending.set(job.id, { job, resolve, reject, timer });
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
    if (tunnelRoom && this.sendTunnel(state, job)) {
      job.via = "tunnel";
      return this.tracked(answer, job);
    }
    job.via = "poll";
    const waiter = state.waiters.values().next().value;
    if (waiter) waiter.done(job);
    else this.enqueue(state, job);
    // A task that is not a page has no status line to build a record from, so
    // its answer is handed back exactly as the relay sent it.
    return raw ? answer : this.tracked(answer, job);
  }

  /**
   * Put a job in the queue, but never behind work that matters less.
   *
   * The queue used to be plain FIFO. A page with eighteen engine files therefore
   * put its own document behind them, and the visitor watched a skeleton while
   * the files they had not asked for were delivered first. Order is by priority
   * and, within one priority, by arrival — nothing is starved, because the
   * document is a single job and the assets behind it still run in order.
   */
  enqueue(state, job) {
    const priority = Number(job.priority) || 0;
    if (state.queue.length >= MAX_QUEUE_PER_CODE) state.queue.shift();
    if (priority <= 0) { state.queue.push({ job }); return; }
    let index = state.queue.length;
    for (let i = 0; i < state.queue.length; i++) {
      if ((Number(state.queue[i].job?.priority) || 0) < priority) { index = i; break; }
    }
    state.queue.splice(index, 0, { job });
  }

  /**
   * Send one job that is not a page fetch.
   *
   * A download Veyra asked this computer to hold, an app it asked this computer
   * to open: these have no status line and no body, so they cannot go through
   * the record path. They still take the same queue and the same tunnel, which
   * is the point — the relay stays the only thing that talks to the computer.
   *
   * Named `task`, not `act`: `act` above presses a page, and a second method of
   * the same name on one class silently replaced it, so every press re-fetched
   * the page instead of pressing it.
   */
  task(code, job) {
    const key = normalizeRelayCode(code);
    const state = this.agents.get(key);
    const offline = () => Object.assign(new Error("The relay on this computer is not answering right now."), { code: "DEVICE_RELAY_OFFLINE", status: 503 });
    if (!state) return Promise.reject(offline());
    if (!this.connected(key)) return Promise.reject(offline());
    const full = {
      ...job,
      id: job.id || `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`,
      priority: Number(job.priority) || 2,
      timeoutMs: Number(job.timeoutMs) || 180000
    };
    this.metrics.jobs += 1;
    return this.dispatch(state, full, null, { raw: true }).then(result => {
      if (result && result.error) {
        this.metrics.failed += 1;
        throw Object.assign(new Error(String(result.error)), { code: String(result.errorCode || "DEVICE_RELAY_ERROR") });
      }
      return result || {};
    });
  }

  /**
   * Turn one job's answer into a record while timing it for the overview.
   * Every build of a record goes through here, so the live view cannot drift
   * from what the pipeline actually did.
   */
  tracked(answer, job) {
    const startedAt = this.now();
    return answer
      .then(result => {
        const record = this.recordFrom(result);
        this.noteRequest({ code: job.relayCode, url: job.url, method: job.method, status: record.status, bytes: record.buffer.length, ms: this.now() - startedAt, via: job.via });
        return record;
      })
      .catch(error => {
        this.noteRequest({ code: job.relayCode, url: job.url, method: job.method, status: 0, ms: this.now() - startedAt, via: job.via, error: error?.code || error?.message || "failed" });
        throw error;
      });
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
      buffer,
      // An acted page names where the press left the tab, and which element the
      // relay's browser actually pressed, so the app can say what happened
      // instead of reloading and hoping.
      ...(result.finalUrl ? { finalUrl: String(result.finalUrl).slice(0, 2048) } : {}),
      ...(Array.isArray(result.acted) ? { acted: result.acted.slice(0, 20) } : {})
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
    for (const [code, machines] of this.instances) {
      for (const [id, record] of machines) {
        if (this.now() - record.lastSeen > 6 * 60 * 60_000) machines.delete(id);
      }
      if (!machines.size) this.instances.delete(code);
    }
    for (const [code, state] of this.agents) {
      if (now - state.lastSeen > this.staleMs * 8 && state.pending.size === 0) this.agents.delete(code);
    }
    for (const [key, stamp] of this.hosts) if (now - stamp > 60 * 60_000) this.hosts.delete(key);
    // A socket whose relay stopped talking is dead: the machine is asleep, the
    // process quit, or the pairing was revoked. Holding the channel open would
    // leave the page retrying against nothing.
    for (const [id, channel] of this.streams) {
      const state = this.agents.get(channel.code);
      const alive = state && now - state.lastSeen <= this.staleMs;
      if (alive) continue;
      this.streams.delete(id);
      channel.closed = true;
      if (channel.controller) { try { channel.controller.error(Object.assign(new Error("The Veyra Relay disconnected."), { code: "DEVICE_RELAY_OFFLINE" })); } catch {} continue; }
      try { channel.hooks.onclose?.(1001, "The Veyra Relay disconnected."); } catch {}
    }
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt > now) continue;
      this.cacheBytes -= entry.buffer.length;
      this.cache.delete(key);
    }
  }
}

module.exports = {
  DeviceEgress, normalizeRelayCode, relayTargetAllowed, sanitizeResponseHeaders, isPrivateAddress,
  isLargeAssetRequest, MAX_QUEUE_PER_CODE, MAX_BODY_BYTES, ASSET_TIMEOUT_MS
};
