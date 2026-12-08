"use strict";
// A site's bot protection answers a bare relayed GET of a build file with its
// block page ("Access denied") while the same relay loads the page and its other
// payloads fine. Before this, a relayed refusal was final: the visitor got a 403
// for a file the page needed, and poxel.io stalled at 93%. The refusal now gets
// the same browser-shaped second attempt as a proxied one — through the relay,
// never through Veyra's own address — and the relay reports which build of the
// program it is running so a self-update can be seen from the server side.
const assert = require("node:assert/strict");

process.env.VEYRA_ENV = "test";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, sessionManager, deviceEgress, subscriptions } = require("../src/server");
subscriptions.describe = () => ({ plan: "admin", label: "Administrator", relay: true, admin: true, sessionMinutes: null });

(async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const created = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(created.status, 201);
    const session = await created.json();
    const sid = session.sessionId;
    const sessionSecret = session.sessionSecret;
    const relayCode = session.relay.code;
    const relaySecret = session.relay.secret;

    // The relay has to look alive for this session, or the refusal path is the
    // non-relayed one and the test would prove nothing.
    deviceEgress.markSeen(relayCode);
    assert.equal(deviceEgress.connected(relayCode), true, "the relay counts as running");

    // The build file: a Cloudflare block page first, the real script on the
    // browser-shaped retry.
    const calls = [];
    app.locals.veyraProxyFetchBuffer = async (target, options = {}) => {
      const dest = String(new URL(target).pathname);
      calls.push({ dest, referer: String(options.headers?.get?.("referer") || options.referrer || options.headers?.referer || ""), secDest: String(options.headers?.get?.("sec-fetch-dest") || options.headers?.["sec-fetch-dest"] || "") });
      // The site only serves the file to a request that names the page as its
      // Referer — the reason a bare fetch gets a block page in the first place.
      const referer = String(options.headers?.get?.("referer") || options.headers?.referer || options.referrer || "");
      if (!/^https:\/\/poxel\.io\/$/.test(referer)) {
        return { status: 403, finalUrl: target, contentType: "text/html", body: Buffer.from('<!doctype html><html><head><title>Access denied</title></head><body>Access denied | poxel.io used Cloudflare to restrict access</body></html>') };
      }
      return { status: 200, finalUrl: target, contentType: "application/javascript", body: Buffer.from("console.log('build');"), headers: {} };
    };

    const assetUrl = "https://poxel.io/Build/aef70f7345918ab38ed3a8e18d9ceba9.loader.js";
    const asset = await fetch(`${base}/api/resource?${new URLSearchParams({ url: assetUrl, sid })}`, {
      headers: { "x-veyra-session-secret": sessionSecret }
    });
    const assetBody = Buffer.from(await asset.arrayBuffer());
    assert.equal(asset.status, 200, "the refused build file is fetched on the second, browser-shaped attempt");
    assert.match(assetBody.toString(), /console\.log\('build'\)/);
    assert.equal(asset.headers.get("x-veyra-asset-lifted"), "browser-shaped");
    assert.equal(calls.length, 2, "exactly one retry, even though the relay is the session's exit");
    assert.equal(calls[1].referer, "https://poxel.io/", "the retry carries the page's own Referer, not the file's URL");
    assert.equal(calls[1].secDest, "script", "and the Sec-Fetch-Dest of a script");

    // The retry keeps the relay as the exit: no direct Veyra fetch is opened.
    assert.equal(deviceEgress.connected(relayCode), true, "the relay is still the session's exit afterwards");

    // Which build the relay is running: reported on every poll, exposed on status.
    const polled = await fetch(`${base}/api/relay/poll?${new URLSearchParams({ code: relayCode, wait: "1000", caps: "render", script: "abcabcabc123" })}`, {
      headers: { "x-veyra-relay-secret": relaySecret }
    });
    assert.ok([200, 204].includes(polled.status));
    const status = await fetch(`${base}/api/relay/status?${new URLSearchParams({ code: relayCode })}`, {
      headers: { "x-veyra-relay-secret": relaySecret }
    });
    const state = await status.json();
    assert.equal(state.script, "abcabcabc123", "the running relay build is visible");
    assert.match(String(state.scriptVersion || ""), /^[a-f0-9]{8,}$/i, "the served build is reported next to it");
    assert.equal(state.upToDate, false, "a stale build is not called up to date");

    delete app.locals.veyraProxyFetchBuffer;
    console.log("Relayed blocked-asset retry and relay build reporting tests passed");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exit(1); });
