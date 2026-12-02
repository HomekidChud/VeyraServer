"use strict";

/**
 * HTTP/2 transport for the fast proxy.
 *
 * Why this exists: undici's fetch speaks HTTP/1.1 only, and a large share of
 * Cloudflare-fronted sites score an h1.1 request from a non-browser client as
 * a bot and answer with a managed challenge ("Just a moment..."). The very
 * same request over HTTP/2 is treated as a normal browser visit and returns
 * the page. curl proves the difference: --http2 gets 200 on nowsecure.nl,
 * poxel.io and kick.com, --http1.1 gets 403 with a challenge on all three.
 *
 * The transport returns a standard `Response`, so the rest of fetchBuffer
 * (cookies, redirects, body limits, retries) is unchanged. When a host does
 * not negotiate h2, the error carries code H2_UNSUPPORTED and the caller
 * falls back to the undici path before any request bytes are sent.
 */

const http2 = require("node:http2");
const { Readable } = require("node:stream");
const zlib = require("node:zlib");

const H2_UNSUPPORTED = "H2_UNSUPPORTED";
const MAX_POOL = 24;
const IDLE_CLOSE_MS = 45_000;

const pool = new Map();

// Chrome's HTTP/2 SETTINGS frame. Presenting browser-like settings keeps the
// stream fingerprint consistent with the browser User-Agent we forward.
const SETTINGS = {
  enablePush: false,
  initialWindowSize: 6_291_456,
  maxFrameSize: 16_384,
  maxHeaderListSize: 262_144
};

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "transfer-encoding",
  "upgrade", "http2-settings", "host"
]);

function unsupported(message, cause) {
  return Object.assign(new Error(message), { code: H2_UNSUPPORTED, phase: "connect", cause });
}

function isClosed(session) {
  return !session || session.closed || session.destroyed;
}

function forget(origin, session) {
  const entry = pool.get(origin);
  if (entry && entry.session === session) pool.delete(origin);
}

function scheduleIdleClose(origin, session) {
  if (session.__veyraIdle) clearTimeout(session.__veyraIdle);
  session.unref?.();
  session.__veyraIdle = setTimeout(() => {
    try { session.close(); } catch {}
    forget(origin, session);
  }, IDLE_CLOSE_MS);
  session.__veyraIdle.unref?.();
}

function dropSession(origin, session) {
  try { session.__veyraIdle && clearTimeout(session.__veyraIdle); } catch {}
  try { session.destroy(); } catch {}
  forget(origin, session);
}

function openSession(origin, lookup) {
  return new Promise((resolve, reject) => {
    let session;
    try {
      session = http2.connect(origin, {
        settings: SETTINGS,
        lookup,
        servername: new URL(origin).hostname,
        maxSessionMemory: 64,
        maxHeaderListPairs: 200
      });
    } catch (error) {
      reject(unsupported("HTTP/2 connection could not be created.", error));
      return;
    }
    const onConnectError = error => {
      try { session.destroy(); } catch {}
      reject(unsupported("HTTP/2 connection failed.", error));
    };
    session.once("error", onConnectError);
    session.once("connect", () => {
      session.off("error", onConnectError);
      if (session.alpnProtocol !== "h2") {
        try { session.destroy(); } catch {}
        reject(unsupported("Server did not negotiate HTTP/2."));
        return;
      }
      // The session stays referenced while it serves requests; it is unref'd
      // once idle so a keep-alive socket never holds the process open.
      session.on("error", () => dropSession(origin, session));
      session.on("goaway", () => dropSession(origin, session));
      session.on("close", () => forget(origin, session));
      resolve(session);
    });
  });
}

async function getSession(origin, lookup) {
  const entry = pool.get(origin);
  if (entry?.session && !isClosed(entry.session)) {
    // A live request keeps the process (and the socket) referenced; idle
    // keep-alive sessions get unref'd by scheduleIdleClose.
    entry.session.ref?.();
    if (entry.session.__veyraIdle) clearTimeout(entry.session.__veyraIdle);
    return entry.session;
  }
  if (entry?.pending) return entry.pending;
  if (pool.size >= MAX_POOL) {
    const oldest = pool.keys().next().value;
    if (oldest) {
      const victim = pool.get(oldest);
      if (victim?.session) dropSession(oldest, victim.session);
      else pool.delete(oldest);
    }
  }
  const pending = openSession(origin, lookup).then(session => {
    pool.set(origin, { session });
    session.ref?.();
    return session;
  }).catch(error => {
    pool.delete(origin);
    throw error;
  });
  pool.set(origin, { pending });
  return pending;
}

function headerObject(headers) {
  const out = {};
  if (!headers) return out;
  const entries = typeof headers.entries === "function" ? [...headers.entries()] : Object.entries(headers);
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName).toLowerCase();
    if (!name || name.startsWith(":") || HOP_BY_HOP.has(name)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    const value = String(rawValue);
    if (name === "te" && value !== "trailers") continue;
    out[name] = out[name] === undefined ? value : `${out[name]}, ${value}`;
  }
  return out;
}

function responseHeaders(raw) {
  const headers = new Headers();
  for (const [rawName, rawValue] of Object.entries(raw || {})) {
    const name = rawName.toLowerCase();
    if (name.startsWith(":") || HOP_BY_HOP.has(name)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    if (Array.isArray(rawValue)) for (const one of rawValue) headers.append(name, String(one));
    else headers.append(name, String(rawValue));
  }
  return headers;
}

function decompressorFor(encoding) {
  const name = String(encoding || "").toLowerCase().trim();
  if (name === "gzip" || name === "x-gzip") return zlib.createGunzip();
  if (name === "deflate") return zlib.createInflate();
  if (name === "br") return zlib.createBrotliDecompress();
  return null;
}

function bodyIsStream(body) {
  return !!body && typeof body === "object" && typeof body.pipe === "function";
}

function canSendBody(method, body) {
  if (body === undefined || body === null) return false;
  return method !== "GET" && method !== "HEAD";
}

/**
 * Perform one HTTP/2 request and resolve with a fetch-style Response.
 * Redirects are not followed here; fetchBuffer owns that logic.
 */
async function h2Fetch(url, opts = {}) {
  const target = new URL(url);
  if (target.protocol !== "https:") throw unsupported("HTTP/2 transport requires HTTPS.");
  const method = String(opts.method || "GET").toUpperCase();
  const origin = target.origin;
  const session = await getSession(origin, opts.lookup);
  const hasBody = canSendBody(method, opts.body);

  let stream;
  try {
    stream = session.request(
      {
        ":method": method,
        ":path": `${target.pathname}${target.search}`,
        ":authority": target.host,
        ":scheme": "https",
        ...headerObject(opts.headers)
      },
      { endStream: !hasBody }
    );
  } catch (error) {
    dropSession(origin, session);
    throw unsupported("HTTP/2 request could not be started.", error);
  }

  const signal = opts.signal;
  const onAbort = () => {
    try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  if (hasBody) {
    const body = opts.body;
    if (bodyIsStream(body)) {
      body.on("error", error => { try { stream.destroy(error); } catch {} });
      body.pipe(stream);
    } else {
      try { stream.end(body); } catch (error) { try { stream.destroy(error); } catch {} }
    }
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    // The session is only unref'd once the stream is finished, so a response
    // body still in flight keeps both the socket and the process alive.
    const finished = () => {
      signal?.removeEventListener("abort", onAbort);
      scheduleIdleClose(origin, session);
    };
    stream.once("end", finished);
    stream.once("close", finished);
    stream.once("response", raw => {
      const status = Number(raw[":status"]) || 502;
      const headers = responseHeaders(raw);
      const encoding = headers.get("content-encoding") || "";
      const decoder = decompressorFor(encoding);
      let bodyStream = stream;
      if (decoder) {
        headers.delete("content-encoding");
        headers.delete("content-length");
        bodyStream = stream.pipe(decoder);
        // A decode failure must not kill the shared session.
        bodyStream.on("error", error => {
          if (!settled) { settled = true; reject(error); }
        });
      }
      if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
        stream.resume();
        settled = true;
        resolve(new Response(null, { status, headers }));
        return;
      }
      settled = true;
      try {
        resolve(new Response(Readable.toWeb(bodyStream), { status, headers }));
      } catch (error) {
        try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        reject(error);
      }
    });
    stream.once("error", error => {
      if (settled) return;
      settled = true;
      finished();
      // A refused/aborted stream is a real upstream failure; let fetchBuffer
      // retry or surface it rather than silently switching protocols.
      reject(Object.assign(error, { phase: "stream" }));
    });
    stream.once("aborted", () => {
      if (settled) return;
      settled = true;
      finished();
      reject(Object.assign(new Error("Upstream aborted the HTTP/2 stream."), { code: "H2_ABORTED", phase: "stream" }));
    });
  });
}

function closeAll() {
  for (const [origin, entry] of pool) {
    if (entry.session) dropSession(origin, entry.session);
  }
  pool.clear();
}

process.once("exit", () => {
  for (const entry of pool.values()) {
    try { entry.session?.destroy(); } catch {}
  }
});

module.exports = { h2Fetch, closeAll, H2_UNSUPPORTED };
