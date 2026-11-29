#!/usr/bin/env node
// Probe one or more VeyraServer-compatible backends.
//
// Usage:
//   node scripts/check-backends.js https://primary.example https://backup.example
//   VEYRA_BACKENDS="https://primary.example,https://backup.example" node scripts/check-backends.js
//
// Exits non-zero only when no backend is healthy. A partially degraded pool is
// reported, but still exits zero because Veyra remains available.
import process from "node:process";

const DEFAULT_TIMEOUT_MS = 5000;

function normalizeOrigin(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return "";
    return url.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function parseBackends(input) {
  const values = Array.isArray(input) ? input : String(input || "").split(/[\s,]+/);
  return [...new Set(values.map(normalizeOrigin).filter(Boolean))];
}

export async function checkBackend(origin, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const startedAt = Date.now();
  const result = { origin, ok: false, status: 0, latencyMs: 0 };
  try {
    const response = await fetchImpl(`${origin}/health`, {
      headers: { accept: "application/json", "user-agent": "Veyra-Backend-Check/1.0" },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
    });
    result.status = response.status;
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    result.ok = response.ok && body?.ok === true && (!body.api || body.api === "veyra");
    result.version = typeof body?.version === "string" ? body.version : "";
    result.service = typeof body?.service === "string" ? body.service : "";
    result.persistence = body?.persistence?.mode || "";
    if (!result.ok) result.error = body?.error || (body ? `HTTP ${response.status}` : `HTTP ${response.status} non-JSON response`);
  } catch (error) {
    result.error = error?.name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : (error?.message || String(error));
  }
  result.latencyMs = Date.now() - startedAt;
  return result;
}

export async function checkBackends(origins, options = {}) {
  return Promise.all(parseBackends(origins).map(origin => checkBackend(origin, options)));
}

async function main() {
  const origins = parseBackends(process.argv.slice(2).join(",") || process.env.VEYRA_BACKENDS || "");
  if (!origins.length) {
    console.error("No valid HTTP(S) backends supplied. Pass URLs as arguments or set VEYRA_BACKENDS.");
    process.exitCode = 2;
    return;
  }
  const results = await checkBackends(origins);
  for (const row of results) {
    const detail = [row.version, row.persistence].filter(Boolean).join(" / ");
    console.log(`${row.ok ? "OK  " : "FAIL"}  ${row.origin}  ${row.status || "-"}  ${row.latencyMs}ms${detail ? `  ${detail}` : ""}${row.error ? `  ${row.error}` : ""}`);
  }
  process.exitCode = results.some(row => row.ok) ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
