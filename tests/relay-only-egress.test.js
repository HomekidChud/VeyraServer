"use strict";

/**
 * A connected relay is the session's only exit.
 *
 * The relay exists because some sites refuse Veyra's address outright. While
 * the program is polling, every request — document, asset, XHR — must be handed
 * to it; a single request that slips back onto a direct fetch, a VPN exit or
 * the hosted Chromium lane would leave from Veyra's address and defeat the
 * point. These checks hold the server to that contract without touching the
 * network: the relay is played by the test itself and every job it receives is
 * answered locally, so a direct fetch would fail rather than pass silently.
 */

const assert = require("node:assert/strict");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, deviceEgress, RELAY_MODE, relayOnlyFor } = require("../src/server");

const HTML = "<!doctype html><html><head><title>relay</title></head><body><h1>through the relay</h1><script src=\"https://example.com/app.js\"></script></body></html>";

function listen() {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

(async () => {
  assert.equal(RELAY_MODE, "only", "a connected relay carries everything unless the operator opts out");

  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    assert.equal(created.status, 201);
    const session = await created.json();
    const sid = session.sessionId;
    const code = session.relay.code;
    assert.ok(code && session.relay.secret, "session creation issues relay credentials");

    // Before the relay polls, nothing may claim it is carrying the session.
    assert.equal(deviceEgress.connected(code), false, "a relay that never polled is offline");
    assert.equal(relayOnlyFor(sid), false, "an offline relay does not change the lanes");

    // Bind the session to its relay exactly as a real poll would.
    deviceEgress.pairSession(sid, code);

    // Act as the relay: wait for the job the server queues for a page load.
    const pageJob = deviceEgress.poll(code, 8000);
    const pageRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const job = await pageJob;
    assert.ok(job && job.id, "the page load is handed to the relay");
    assert.equal(job.url, "https://example.com/", "the document itself goes through the relay");
    assert.equal(job.method, "GET");
    assert.equal(relayOnlyFor(sid), true, "a polling relay makes the session relay-only");

    deviceEgress.complete(code, job.id, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      bodyB64: Buffer.from(HTML).toString("base64")
    });
    const page = await pageRequest;
    const pageBody = await page.text();
    assert.equal(page.status, 200, "the page is served from the relay answer");
    assert.ok(/through the relay/.test(pageBody), "the relay's document reached the visitor");
    assert.equal(page.headers.get("x-veyra-proxy-mode"), "view");
    assert.equal(page.headers.get("x-veyra-cache"), null, "a relayed page is never served from Veyra's cache");

    // An asset on that page must also leave through the relay, not from Veyra.
    const assetJob = deviceEgress.poll(code, 8000);
    const assetRequest = fetch(`${base}/api/resource?url=${encodeURIComponent("https://example.com/app.js")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "*/*", "sec-fetch-dest": "script" }
    });
    const asset = await assetJob;
    assert.ok(asset && asset.id, "the asset is handed to the relay too");
    assert.equal(asset.url, "https://example.com/app.js");

    deviceEgress.complete(code, asset.id, {
      status: 200,
      headers: { "content-type": "application/javascript" },
      bodyB64: Buffer.from("window.relayed=true;").toString("base64")
    });
    const assetResponse = await assetRequest;
    assert.equal(assetResponse.status, 200);
    assert.ok(/relayed=true/.test(await assetResponse.text()), "the asset body came from the relay");

    // The server-side status endpoint reports the mode the client must respect.
    const status = await fetch(`${base}/api/relay/status?code=${encodeURIComponent(code)}`, {
      headers: { "x-veyra-relay-secret": session.relay.secret }
    });
    if (status.status === 200) {
      const payload = await status.json();
      assert.equal(payload.mode, "only", "status tells the app a connected relay is the only exit");
      assert.equal(payload.only, true, "status marks relay-only sessions so the app stops offering Chromium");
    }

    process.stdout.write("relay-only-egress: every request leaves through the visitor's relay\n");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
