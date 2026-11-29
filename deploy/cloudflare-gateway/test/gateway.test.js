import test from "node:test";
import assert from "node:assert/strict";
import { parseBackends, healthyBackends, handleRequest, resetHealthCache } from "../src/index.js";

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const html = (status = 503) => new Response("<!doctype html><title>Service Suspended</title>", { status, headers: { "content-type": "text/html" } });

function fakeFetch(routes) {
  return async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    for (const [prefix, handler] of routes) {
      if (url.startsWith(prefix)) return handler(url, init);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

test("parseBackends accepts JSON arrays and comma-separated values, deduplicates, and rejects unsafe URLs", () => {
  assert.deepEqual(parseBackends({ VEYRA_BACKENDS: '["https://a.example/","https://b.example","https://a.example"]' }), ["https://a.example", "https://b.example"]);
  assert.deepEqual(parseBackends({ VEYRA_BACKENDS: "https://a.example, https://b.example/" }), ["https://a.example", "https://b.example"]);
  assert.deepEqual(parseBackends({ VEYRA_BACKENDS: "javascript:alert(1), https://user:pass@a.example" }), []);
});

test("healthyBackends preserves configured priority and skips suspended HTML pages", async () => {
  resetHealthCache();
  const fetchImpl = fakeFetch([
    ["https://primary.example/health", () => html(503)],
    ["https://backup.example/health", () => json({ ok: true, api: "veyra", version: "8.21.0", persistence: { mode: "mongodb" } })],
  ]);
  assert.deepEqual(await healthyBackends(["https://primary.example", "https://backup.example"], {}, fetchImpl, true), ["https://backup.example"]);
});

test("a suspended primary is bypassed and the backup receives the request", async () => {
  resetHealthCache();
  const seen = [];
  const fetchImpl = fakeFetch([
    ["https://primary.example/health", () => html(503)],
    ["https://backup.example/health", () => json({ ok: true, api: "veyra" })],
    ["https://backup.example/api/status", () => { seen.push("backup"); return json({ ok: true, backend: "backup" }); }],
  ]);
  const response = await handleRequest(new Request("https://api.example/api/status"), { VEYRA_BACKENDS: "https://primary.example,https://backup.example" }, fetchImpl);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, backend: "backup" });
  assert.deepEqual(seen, ["backup"]);
  assert.equal(response.headers.get("x-veyra-gateway-backend"), "backup.example");
});

test("a proxy-style HTML 503 from the chosen backend retries on the next healthy backend", async () => {
  resetHealthCache();
  const fetchImpl = fakeFetch([
    ["https://primary.example/health", () => json({ ok: true, api: "veyra" })],
    ["https://backup.example/health", () => json({ ok: true, api: "veyra" })],
    ["https://primary.example/api/data", () => html(503)],
    ["https://backup.example/api/data", () => json({ ok: true, source: "backup" })],
  ]);
  const response = await handleRequest(new Request("https://api.example/api/data"), { VEYRA_BACKENDS: "https://primary.example,https://backup.example" }, fetchImpl);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).source, "backup");
});

test("a JSON 503 from Veyra is an application decision, not a failover trigger", async () => {
  resetHealthCache();
  let backupHits = 0;
  const fetchImpl = fakeFetch([
    ["https://primary.example/health", () => json({ ok: true, api: "veyra" })],
    ["https://backup.example/health", () => json({ ok: true, api: "veyra" })],
    ["https://primary.example/api/protected", () => json({ ok: false, error: "Access denied" }, 503)],
    ["https://backup.example/api/protected", () => { backupHits += 1; return json({ ok: true }); }],
  ]);
  const response = await handleRequest(new Request("https://api.example/api/protected"), { VEYRA_BACKENDS: "https://primary.example,https://backup.example" }, fetchImpl);
  assert.equal(response.status, 503);
  assert.equal(backupHits, 0);
});

test("no healthy backend returns a clean 503 instead of a host error page", async () => {
  resetHealthCache();
  const fetchImpl = fakeFetch([
    ["https://primary.example/health", () => html(503)],
    ["https://backup.example/health", () => html(502)],
  ]);
  const response = await handleRequest(new Request("https://api.example/", { headers: { accept: "text/html" } }), { VEYRA_BACKENDS: "https://primary.example,https://backup.example" }, fetchImpl);
  assert.equal(response.status, 503);
  assert.match(await response.text(), /switching servers/);
  assert.equal(response.headers.get("x-veyra-gateway"), "unavailable");
});
