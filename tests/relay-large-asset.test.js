"use strict";

/**
 * Large assets and challenged subresources through the relay.
 *
 * poxel.io never finished loading in relay-only mode, and the reason was four
 * separate ceilings, each of which is pinned here:
 *
 *   1. a 12 MiB body cap, when the engine is a 25.4 MB wasm file;
 *   2. a 55 s request budget that expired while an 8.5 MB payload was still
 *      travelling back up the visitor's line;
 *   3. a plain fetch for every subresource, so Cloudflare answered a script or
 *      a data file with "Just a moment…" in HTML and the loader parsed it;
 *   4. no ordering, so eighteen engine files were delivered ahead of the
 *      document the visitor was actually waiting for.
 *
 * The relay is played by the test, so nothing here touches the network.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { DeviceEgress, isLargeAssetRequest, MAX_BODY_BYTES } = require("../src/network/device-egress");
const relay = require("../relay/veyra-relay.js");
const relaySource = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const serverSource = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

(async () => {
  // ── which requests are assets ────────────────────────────────────────────
  assert.equal(isLargeAssetRequest("https://poxel.io/Build/game.wasm.br", {}, {}), true,
    "a brotli-compressed wasm payload is an asset, not a page");
  assert.equal(isLargeAssetRequest("https://poxel.io/Build/game.data.br", {}, {}), true,
    "a game data archive is an asset");
  assert.equal(isLargeAssetRequest("https://poxel.io/", { "sec-fetch-dest": "document" }, {}), false,
    "the page itself must never get the asset budget");
  assert.equal(isLargeAssetRequest("https://neal.fun/", { accept: "text/html,application/xhtml+xml" }, {}), false,
    "an accept header naming html is a document even with no path hint");
  assert.equal(isLargeAssetRequest("https://cdn.example/x.js", { "sec-fetch-dest": "script" }, {}), true,
    "a script is fetched as a subresource");
  assert.equal(isLargeAssetRequest("https://poxel.io/", {}, { render: true }), false,
    "a rendered page is a document even if the URL looks like a file");

  // ── the caps ────────────────────────────────────────────────────────────
  assert.ok(MAX_BODY_BYTES >= 25.4 * 1024 * 1024,
    "the server cap has to clear poxel's 25.4 MB engine file");
  assert.ok(relay.MAX_BODY_BYTES >= 25.4 * 1024 * 1024,
    "the relay's own cap has to clear it too, or the file can never arrive");
  assert.match(relaySource, /const declared = Number\(response\.headers\.get\("content-length"\) \|\| 0\);/,
    "a declared size beyond the cap is refused before the body is downloaded");
  assert.match(relaySource, /async function readCapped\(response, cap\)/,
    "the body is read against the cap instead of buffered whole and then rejected");
  assert.match(relaySource, /errorCode: "DEVICE_RESPONSE_TOO_LARGE"/,
    "an over-cap answer is a real error, not a silent hang");

  // ── one budget for the whole path ───────────────────────────────────────
  assert.match(relaySource, /const budgetMs = Math\.max\(5000, Math\.min\(Number\(job\.deadlineMs\) \|\| REQUEST_TIMEOUT_MS, 300000\)\);/,
    "the relay uses the per-job asset deadline instead of its 20 s default");
  assert.match(serverSource, /relayAssetTimeoutMs: numberEnv\("RELAY_ASSET_TIMEOUT_MS", 120000/,
    "the server has a wider budget for subresources");
  assert.match(serverSource, /const assetThroughRelay = deviceFirst && isLargeAssetRequest\(normalized, assetHeaders/,
    "the proxy gives a relayed asset that wider budget");

  // ── challenged subresources ─────────────────────────────────────────────
  assert.match(relaySource, /const lifted = await liftAssetInBrowser\(job, target, requestHeaders, budgetMs\);/,
    "a challenged subresource is re-fetched instead of returned as challenge html");
  assert.match(relaySource, /await browser\.devtools\.send\("Runtime\.evaluate", \{\s*expression: ASSET_FETCH_SCRIPT/,
    "the re-fetch runs inside the tab that already has clearance");
  assert.equal(relay.liftableHeaders({ cookie: "a=1", "sec-fetch-dest": "script", referer: "https://x/", accept: "*/*" }).cookie, undefined,
    "a page is not allowed to set cookie, so it must not be handed to fetch");
  assert.equal(relay.liftableHeaders({ accept: "*/*", cookie: "a=1" }).accept, "*/*",
    "ordinary headers survive the filter");

  // ── delivery of a big answer ────────────────────────────────────────────
  assert.equal(relay.isBigResult({ bytes: 7 * 1024 * 1024, bodyB64: "" }), true,
    "a multi-megabyte answer does not travel as one tunnel frame");
  assert.equal(relay.isBigResult({ bytes: 2048, bodyB64: "" }), false,
    "a small answer still uses the tunnel");
  assert.match(relaySource, /async function answerRaw\(job, result\)/,
    "large bodies are posted as raw bytes with an envelope header");
  assert.match(relaySource, /"x-veyra-relay-answer": JSON\.stringify\(meta\)/,
    "the envelope names the job the bytes belong to");
  assert.match(serverSource, /const envelope = String\(req\.get\('x-veyra-relay-answer'\) \|\| ''\);/,
    "the server accepts the raw form as well as the old JSON one");

  // ── a press that fails must answer ──────────────────────────────────────
  assert.match(relaySource, /try \{\s*const tab = await actingTab\(key, job\.url, job\.viewport\);/,
    "opening the tab is inside the try, so a failure becomes an answer");
  assert.match(relaySource, /errorCode: String\(error && error\.code \|\| "DEVICE_RELAY_ERROR"\)/,
    "the tunnel reports a rejected job instead of swallowing it");
  assert.match(relaySource, /This computer's browser could not press that: \$\{/,
    "a failed press says why instead of timing out silently");
  assert.match(serverSource, /function inTopDocument\(\)\{/,
    "the runtime knows whether the click came from the top document");
  assert.match(serverSource, /selector:here\?selectorFor\(e\.target\):''/,
    "a selector from a consent frame is never applied to the top page");
  assert.match(serverSource, /fields:here\?fieldsHere\(\):\[\]/,
    "a field list is only sent from the document its selectors belong to");

  // ── ordering ────────────────────────────────────────────────────────────
  const egress = new DeviceEgress({ timeoutMs: 5_000, staleMs: 60_000 });
  const state = { queue: [] };
  egress.enqueue(state, { id: "a1", priority: 0 });
  egress.enqueue(state, { id: "a2", priority: 0 });
  egress.enqueue(state, { id: "doc", priority: 1 });
  egress.enqueue(state, { id: "a3", priority: 0 });
  egress.enqueue(state, { id: "act", priority: 2 });
  assert.deepEqual(state.queue.map(entry => entry.job.id), ["act", "doc", "a1", "a2", "a3"],
    "a page and a press go ahead of the assets behind them, and assets keep their order");

  // ── one asset request, end to end through the server ────────────────────
  const { app, deviceEgress, subscriptions } = require("../src/server");
  // A guest session has no plan, and the relay paywall is not what this test is
  // about: the session here stands in for a subscriber's.
  const realDescribe = subscriptions.describe;
  subscriptions.describe = () => ({ plan: "admin", label: "Administrator", relay: true, admin: true, sessionMinutes: null });
  const server = app.listen(0, "127.0.0.1");
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    const session = await created.json();
    const sid = session.sessionId;
    const code = session.relay.code;
    deviceEgress.pairSession(sid, code);
    // A live relay is one that has just been heard from.
    const idle = deviceEgress.poll(code, 1);
    deviceEgress.markSeen(code);
    await idle.catch(() => null);

    const payload = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d]), Buffer.alloc(2 * 1024 * 1024, 7)]);
    const assetRequest = fetch(`${base}/api/resource?url=${encodeURIComponent("https://poxel.io/Build/game.data.br")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "*/*", "sec-fetch-dest": "script" }
    });
    const job = await deviceEgress.poll(code, 8000);
    assert.ok(job && job.id, "the engine file is handed to the relay");
    assert.equal(job.asset, true, "the job is marked as an asset, so the relay knows to budget for it");
    assert.equal(job.deadlineMs, 120000, "the relay is told it may spend 120 s on this file");
    assert.ok(job.timeoutMs > job.deadlineMs, "the waiting side outlasts the relay's own deadline");
    assert.equal(job.priority, 0, "an asset never jumps ahead of a page");

    // Deliver it the way the relay now delivers a large answer: raw bytes plus
    // the envelope header, not a base64 JSON frame.
    const delivered = await fetch(`${base}/api/relay/result?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-veyra-relay-secret": session.relay.secret,
        "x-veyra-relay-answer": JSON.stringify({ id: job.id, status: 200, statusText: "OK", headers: { "content-type": "application/octet-stream" } })
      },
      body: payload
    });
    assert.equal(delivered.status, 200, "the raw-bytes answer is accepted");
    assert.equal((await delivered.json()).ok, true, "the server attaches it to the waiting job");

    const assetResponse = await assetRequest;
    assert.equal(assetResponse.status, 200);
    const received = Buffer.from(await assetResponse.arrayBuffer());
    assert.equal(received.length, payload.length, "all 2 MB of the engine file arrive intact");
    assert.deepEqual(received.subarray(0, 4), payload.subarray(0, 4), "the header bytes are the ones that were sent");

    // A document is not given the asset budget: the old 55 s ceiling still
    // applies to a page, because a page that has not answered is not coming.
    const docRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://neal.fun/")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "document" }
    });
    const docJob = await deviceEgress.poll(code, 8000);
    assert.ok(docJob && docJob.id, "the page is still handed to the relay");
    assert.equal(docJob.asset, undefined, "a document is not an asset");
    deviceEgress.complete(code, docJob.id, {
      status: 200, headers: { "content-type": "text/html" },
      bodyB64: Buffer.from("<!doctype html><title>Neal.fun</title>").toString("base64")
    });
    await docRequest;
  } finally {
    subscriptions.describe = realDescribe;
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }

  console.log("relay-large-asset: caps, budget, challenged subresources, ordering and raw delivery");
})().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
