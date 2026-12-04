"use strict";
/**
 * Regression — a site's bot protection can answer a proxied *asset* with its
 * block page instead of the file. poxel.io is the canonical case: its HTML
 * loads through the fast proxy, its Unity payload
 * (/Build/<hash>.data.br) is answered with Cloudflare's "Just a moment…"
 * challenge, and the game silently stalls at 93% with no explanation.
 *
 * Nothing in Veyra can fetch that file — the refusal is made on the proxy's
 * network address — so the proxy must say so: /api/resource flags the
 * challenged asset with X-Veyra-Challenge, and the injected runtime reports it
 * to the app once per page so the user gets the existing "blocked" notice
 * (with the open-in-a-new-tab way through) instead of a dead spinner.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");

for (const name of ["AI_API_KEY", "AI_API_BASE_URL", "OPENAI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY", "MONGODB_URI"]) delete process.env[name];
process.env.VEYRA_CHROMIUM_ENABLED = "false";

const serverSource = fs.readFileSync(require.resolve("../src/server"), "utf8");
const { app, injectRuntime } = require("../src/server");

assert.match(serverSource, /mode === "resource"[\s\S]{0,220}"resource-blocked"/,
  "/api/resource must flag an asset answered with a block page");

const out = injectRuntime("<html><head></head><body></body></html>", "https://poxel.io/", "resc-challenge-test");
const runtime = out.match(/<script data-veyra-runtime>([\s\S]*?)<\/script>/)?.[1] || "";
assert.ok(runtime, "the runtime script must be injected");
new Function(runtime);
assert.match(runtime, /reportBlockedResource\(responseHeaders\)/,
  "every proxied resource response must be checked for a blocked asset");
assert.match(runtime, /kind:'blocked'/,
  "a blocked asset must raise the app's blocked notice, not a Chromium handoff");

function challengeHtml() {
  return `<!DOCTYPE html><html><head><title>Just a moment...</title></head>
<body><h1>Checking your browser before accessing poxel.io</h1></body></html>`;
}

(async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const sid = "reschallengetestsid0000000001";
  try {
    const asset = "https://poxel.io/Build/b21a58e799b3d1e9814513959246f5ed.data.br";

    // The site's bot protection answers the payload request with its page.
    app.locals.veyraProxyFetchBuffer = async () => ({
      ok: true, status: 403, contentType: "text/html; charset=UTF-8",
      body: Buffer.from(challengeHtml(), "utf8"),
      finalUrl: asset, cacheControl: "no-store",
    });
    let r = await fetch(`${base}/api/resource?url=${encodeURIComponent(asset)}&sid=${sid}`);
    await r.text();
    assert.equal(r.status, 403, "the blocked asset mirrors the upstream status");
    assert.equal(String(r.headers.get("x-veyra-challenge") || ""), "resource-blocked",
      "a challenged asset must be flagged so the frame can report it");

    // An ordinary binary asset keeps the header off.
    app.locals.veyraProxyFetchBuffer = async () => ({
      ok: true, status: 200, contentType: "application/octet-stream",
      body: Buffer.from([0x1f, 0x8b, 0x08, 0x00]),
      finalUrl: asset, cacheControl: "no-store",
    });
    r = await fetch(`${base}/api/resource?url=${encodeURIComponent(asset)}&sid=${sid}`);
    await r.arrayBuffer();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-veyra-challenge"), null,
      "a healthy asset must not be flagged as a challenge");

    // A 403 that is not HTML (an API/asset-level denial) is not a block page.
    app.locals.veyraProxyFetchBuffer = async () => ({
      ok: true, status: 403, contentType: "application/json",
      body: Buffer.from('{"error":"forbidden"}', "utf8"),
      finalUrl: asset, cacheControl: "no-store",
    });
    r = await fetch(`${base}/api/resource?url=${encodeURIComponent(asset)}&sid=${sid}`);
    await r.text();
    assert.equal(r.headers.get("x-veyra-challenge"), null,
      "a JSON 403 is a normal asset error, not a block page");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log("resource-challenge: ok");
})().catch((e) => { console.error(e); process.exit(1); });
