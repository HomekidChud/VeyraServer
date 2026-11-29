/* Veyra API gateway for Cloudflare Workers.
 *
 * One stable origin in front of several VeyraServer deployments:
 *   browser -> https://api.example.com -> Worker -> first healthy VeyraServer
 *
 * The Worker checks each configured /health endpoint, caches the result for a
 * short interval, and retries a request on the next backend when a host returns
 * a proxy-style HTML error (the shape Render uses while a service is suspended).
 * It forwards request bodies and WebSocket upgrades, so proxy browsing keeps
 * working through the gateway.
 */
const DEFAULT_HEALTH_TTL_MS = 15_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 4_000;
const DEFAULT_FAILOVER_STATUSES = [502, 503, 504];
const healthCache = new Map();

export function normalizeOrigin(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return "";
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function parseBackends(env = {}) {
  let raw = env.VEYRA_BACKENDS;
  if (!raw) return [];
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      raw = Array.isArray(parsed) ? parsed : raw.split(/[\s,]+/);
    } catch {
      raw = raw.split(/[\s,]+/);
    }
  }
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map(normalizeOrigin).filter(Boolean))];
}

function healthUrl(backend) {
  const base = backend.endsWith("/") ? backend : `${backend}/`;
  return new URL("health", base).toString();
}

function intEnv(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function failoverStatuses(env = {}) {
  const parsed = String(env.VEYRA_FAILOVER_STATUSES || "")
    .split(",")
    .map(value => Number(value.trim()))
    .filter(value => Number.isInteger(value) && value >= 400 && value <= 599);
  return parsed.length ? new Set(parsed) : new Set(DEFAULT_FAILOVER_STATUSES);
}

export async function checkBackend(backend, env = {}, fetchImpl = fetch, now = Date.now()) {
  const startedAt = now;
  const result = { origin: backend, ok: false, status: 0, latencyMs: 0, checkedAt: now };
  try {
    const response = await fetchImpl(healthUrl(backend), {
      headers: { accept: "application/json", "user-agent": "Veyra-Gateway/1.0" },
      redirect: "follow",
      signal: AbortSignal.timeout(intEnv(env.VEYRA_HEALTH_TIMEOUT_MS, DEFAULT_HEALTH_TIMEOUT_MS)),
    });
    result.status = response.status;
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    result.ok = response.ok && body?.ok === true && (!body.api || body.api === "veyra");
    result.version = typeof body?.version === "string" ? body.version : "";
    result.persistence = body?.persistence?.mode || "";
    if (!result.ok) result.error = body?.error || (body ? `HTTP ${response.status}` : `HTTP ${response.status} non-JSON response`);
  } catch (error) {
    result.error = error?.name === "TimeoutError" ? "health check timed out" : (error?.message || String(error));
  }
  result.latencyMs = Date.now() - startedAt;
  return result;
}

async function cachedHealth(backend, env, fetchImpl, force) {
  const ttl = intEnv(env.VEYRA_HEALTH_TTL_MS, DEFAULT_HEALTH_TTL_MS);
  const cached = healthCache.get(backend);
  if (!force && cached && Date.now() - cached.checkedAt < ttl) return cached;
  const result = await checkBackend(backend, env, fetchImpl);
  healthCache.set(backend, result);
  return result;
}

export async function backendStatuses(backends, env = {}, fetchImpl = fetch, force = false) {
  return Promise.all(backends.map(backend => cachedHealth(backend, env, fetchImpl, force)));
}

export async function healthyBackends(backends, env = {}, fetchImpl = fetch, force = false) {
  const statuses = await backendStatuses(backends, env, fetchImpl, force);
  return statuses.filter(status => status.ok).map(status => status.origin);
}

export function resetHealthCache() {
  healthCache.clear();
}

function corsHeaders(request, env = {}) {
  const origin = request.headers.get("origin") || "";
  const configured = String(env.VEYRA_FRONTEND_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  const allowed = configured.length === 0 || configured.includes("*") || configured.includes(origin);
  if (!allowed) return {};
  return {
    "access-control-allow-origin": configured.length === 0 || configured.includes("*") ? "*" : origin,
    "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": request.headers.get("access-control-request-headers") || "authorization, content-type, x-veyra-gate, x-veyra-admin-token, x-request-id",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}

function upstreamUrl(requestUrl, backend) {
  const target = new URL(requestUrl);
  const base = new URL(backend);
  const prefix = base.pathname.replace(/\/+$/, "");
  target.protocol = base.protocol;
  target.host = base.host;
  target.pathname = `${prefix}${target.pathname.startsWith("/") ? target.pathname : `/${target.pathname}`}`;
  return target;
}

function isProxyFailure(response, statuses) {
  if (!statuses.has(response.status)) return false;
  if (response.status === 502 || response.status === 504) return true;
  return String(response.headers.get("content-type") || "").toLowerCase().includes("text/html");
}

async function proxyToBackend(request, backend, env, fetchImpl = fetch) {
  const target = upstreamUrl(request.url, backend);
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cf-connecting-ip");
  headers.set("x-forwarded-host", new URL(request.url).host);
  headers.set("x-forwarded-proto", new URL(request.url).protocol.replace(":", ""));
  headers.set("x-veyra-gateway", "cloudflare");
  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  const response = await fetchImpl(new Request(target.toString(), init));
  if (response.status === 101) return response;
  const responseHeaders = new Headers(response.headers);
  const location = responseHeaders.get("location");
  if (location) {
    try {
      const redirect = new URL(location, target);
      if (redirect.origin === new URL(backend).origin) {
        redirect.protocol = new URL(request.url).protocol;
        redirect.host = new URL(request.url).host;
        responseHeaders.set("location", redirect.toString());
      }
    } catch {}
  }
  for (const [key, value] of Object.entries(corsHeaders(request, env))) responseHeaders.set(key, value);
  responseHeaders.set("x-veyra-gateway-backend", new URL(backend).host);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
}

function maintenanceResponse(request, env, statuses) {
  const wantsJson = new URL(request.url).pathname.startsWith("/api/")
    || new URL(request.url).pathname === "/health"
    || String(request.headers.get("accept") || "").includes("application/json");
  const detail = statuses.map(status => ({ origin: status.origin, ok: status.ok, status: status.status, error: status.error || "" }));
  if (wantsJson) {
    return new Response(JSON.stringify({ ok: false, error: "No healthy Veyra backend is available.", code: "GATEWAY_UNAVAILABLE", backends: detail }, null, 2), {
      status: 503,
      headers: { ...corsHeaders(request, env), "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "15", "x-veyra-gateway": "unavailable" },
    });
  }
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Veyra is switching servers</title><style>body{margin:0;background:#0b0d11;color:#e8ecf5;font:16px/1.6 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}main{max-width:560px;padding:32px}small{color:#8b95a7}a{color:#8fb0ff}</style></head><body><main><h1>Veyra is switching servers</h1><p>Every configured backup is temporarily unreachable. This page will not expose an error page from a single host.</p><p><a href="">Try again</a> in a few seconds.</p><small>Gateway checked ${detail.length} backend${detail.length === 1 ? "" : "s"}.</small></main></body></html>`, {
    status: 503,
    headers: { ...corsHeaders(request, env), "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "15", "x-veyra-gateway": "unavailable" },
  });
}

export async function handleRequest(request, env = {}, fetchImpl = fetch) {
  const url = new URL(request.url);
  const backends = parseBackends(env);
  if (!backends.length) {
    return new Response(JSON.stringify({ ok: false, error: "VEYRA_BACKENDS is not configured.", code: "GATEWAY_MISCONFIGURED" }), {
      status: 503,
      headers: { ...corsHeaders(request, env), "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }

  if (url.pathname === "/__veyra/gateway/health") {
    const statuses = await backendStatuses(backends, env, fetchImpl, true);
    return new Response(JSON.stringify({
      ok: statuses.some(status => status.ok),
      gateway: "cloudflare-worker",
      backends: statuses.map(status => ({ origin: status.origin, ok: status.ok, status: status.status, latencyMs: status.latencyMs, version: status.version || "", persistence: status.persistence || "", error: status.error || "" })),
      time: new Date().toISOString(),
    }, null, 2), { status: statuses.some(status => status.ok) ? 200 : 503, headers: { ...corsHeaders(request, env), "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  }

  const statuses = await backendStatuses(backends, env, fetchImpl);
  const ordered = [...statuses.filter(status => status.ok), ...statuses.filter(status => !status.ok)];
  let lastError = null;

  for (const backend of ordered.map(status => status.origin)) {
    try {
      const response = await proxyToBackend(request.clone(), backend, env, fetchImpl);
      if (!isProxyFailure(response, failoverStatuses(env))) return response;
      lastError = `HTTP ${response.status} from ${backend}`;
      // Consume the failed body so the runtime can release the connection
      // before the next attempt.
      try { await response.text(); } catch {}
    } catch (error) {
      lastError = error?.message || String(error);
    }
  }

  const finalStatuses = await backendStatuses(backends, env, fetchImpl, true);
  const response = maintenanceResponse(request, env, finalStatuses);
  if (lastError) response.headers.set("x-veyra-gateway-last-error", lastError.slice(0, 160).replace(/[\r\n]/g, " "));
  return response;
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, fetch);
  },
};
