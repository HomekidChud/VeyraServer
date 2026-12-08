"use strict";
/**
 * Regression — a site's bot protection can answer a proxied *asset* with its
 * block page instead of the file. poxel.io is the canonical case: its HTML
 * loads through the fast proxy, its Unity payload
 * (/Build/<hash>.data.br) is answered with Cloudflare's "Just a moment…"
 * challenge, and the game silently stalls at 93% with no explanation.
 *
 * The proxy asks for the file again the way the page itself would — same
 * origin Referer, Sec-Fetch-Dest for that kind of file — because a bare proxied
 * GET is exactly the shape bot protection scores as a bot. A retry that returns
 * the real file lifts the asset (X-Veyra-Asset-Lifted). Only a refusal that
 * survives the retry, of a page-critical file, is reported: /api/resource flags
 * it with X-Veyra-Challenge and the injected runtime tells the app once per
 * page, so the visitor sees the "blocked" notice instead of a dead spinner.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");

for (const name of ["AI_API_KEY", "AI_API_BASE_URL", "OPENAI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY", "MONGODB_URI"]) delete process.env[name];
process.env.VEYRA_CHROMIUM_ENABLED = "false";

const serverSource = fs.readFileSync(require.resolve("../src/server"), "utf8");
const { app, injectRuntime } = require("../src/server");

assert.match(serverSource, /blockedAsset[\s\S]{0,4000}isCosmeticAsset\(canonical/,
  "/api/resource must retry a refused asset before reporting it, and skip cosmetic files");
assert.match(serverSource, /sec-fetch-dest"[\s\S]{0,120}assetDestinationFor\(canonical\)/,
  "the retry must look like the page's own subresource request");
assert.match(serverSource, /"X-Veyra-Asset-Lifted", "browser-shaped"/,
  "a lifted asset must be marked so the frame knows it recovered");
assert.match(serverSource, /refusedCritical[\s\S]{0,220}"resource-blocked"/,
  "/api/resource must still flag a page-critical asset that stays blocked");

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
  // A caller-supplied session id must already exist (a forged or stale one is
  // a 404, never minted on demand), so the test owns a real session.
  const created = await fetch(`${base}/api/session`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}"
  }).then(r => r.json());
  const sid = String(created.id || created.sessionId || "");
  assert.match(sid, /^[A-Za-z0-9_-]{16,80}$/, "the test must own a real session");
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

    // Browser-shaped retry: the first answer is the block page, the retry is
    // the file itself, so the page finishes loading instead of showing an error.
    let seen = 0;
    app.locals.veyraProxyFetchBuffer = async (url, opts) => {
      seen += 1;
      if (seen === 1) {
        return { ok: true, status: 403, contentType: "text/html; charset=UTF-8",
          body: Buffer.from(challengeHtml(), "utf8"), finalUrl: url, cacheControl: "no-store" };
      }
      assert.equal(String(new Headers(opts.headers).get("referer") || ""), "https://poxel.io/",
        "the retry must carry the page's own origin as Referer");
      assert.equal(String(new Headers(opts.headers).get("accept") || ""), "*/*");
      return { ok: true, status: 200, contentType: "application/octet-stream",
        body: Buffer.from([0x00, 0x61, 0x73, 0x6d]), finalUrl: url, cacheControl: "no-store" };
    };
    r = await fetch(`${base}/api/resource?url=${encodeURIComponent(asset)}&sid=${sid}`);
    const lifted = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 200, "the retried file replaces the block page");
    assert.equal(lifted.length, 4);
    assert.equal(r.headers.get("x-veyra-asset-lifted"), "browser-shaped",
      "a recovered asset is marked as lifted");
    assert.equal(r.headers.get("x-veyra-challenge"), null,
      "a recovered asset must not raise the blocked notice");

    // A refused image is cosmetic: it never covers a working page with an error.
    seen = 0;
    app.locals.veyraProxyFetchBuffer = async (url) => {
      seen += 1;
      return { ok: true, status: 403, contentType: "text/html; charset=UTF-8",
        body: Buffer.from(challengeHtml(), "utf8"), finalUrl: url, cacheControl: "no-store" };
    };
    r = await fetch(`${base}/api/resource?url=${encodeURIComponent("https://poxel.io/art/logo.png")}&sid=${sid}`);
    await r.text();
    assert.equal(r.headers.get("x-veyra-challenge"), null,
      "a blocked image must not be reported as a broken page");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log("resource-challenge: ok");
})().catch((e) => { console.error(e); process.exit(1); });
