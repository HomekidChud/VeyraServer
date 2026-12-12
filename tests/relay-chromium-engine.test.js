"use strict";

/**
 * The three relay page engines.
 *
 *   relay            Relay Proxy: every request is a plain relayed fetch, and
 *                    a page is only rendered when the client asks for it.
 *   relay-chromium   Relay Chromium: every document is rendered in the
 *                    Chromium on the visitor's computer, with no fallback.
 *   relay-both       Relay Chromium + Relay Proxy: Chromium first, and the
 *                    same relay fetches the bytes if it cannot render.
 *
 * Subresources are never rendered, whichever engine is chosen: a tab per
 * script would be the end of the visitor's computer.
 */

const assert = require("node:assert/strict");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, deviceEgress } = require("../src/server");

function listen() {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

const html = text => ({
  status: 200, statusText: "OK", headers: { "content-type": "text/html; charset=utf-8" },
  bodyB64: Buffer.from(text).toString("base64")
});

(async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = { "content-type": "application/json" };
  try {
    async function pairedSession(engine) {
      const session = await (await fetch(`${base}/api/session`, { method: "POST", headers: json, body: "{}" })).json();
      const sid = session.sessionId, code = session.relay.code;
      deviceEgress.pairSession(sid, code);
      const prefs = await fetch(`${base}/api/session/${sid}/prefs`, {
        method: "POST",
        headers: { ...json, ...(session.sessionSecret ? { "x-veyra-session-secret": session.sessionSecret } : {}) },
        body: JSON.stringify({ pageEngine: engine, relayOnly: true })
      });
      assert.equal(prefs.status, 200, `the server accepts the ${engine} engine`);
      assert.equal((await prefs.json()).prefs.pageEngine, engine, `${engine} is stored on the session`);
      // The relay program announces that it has a browser when it polls.
      const announce = deviceEgress.poll(code, 8000, "render");
      const warm = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/warm")}&sid=${encodeURIComponent(sid)}`, {
        headers: { accept: "text/html", "sec-fetch-dest": "empty" }
      });
      const warmJob = await announce;
      deviceEgress.complete(code, warmJob.id, html("<html>warm</html>"));
      await warm;
      assert.equal(deviceEgress.renderCapable(code), true, "the relay is known to have a browser");
      return { sid, code, secret: session.sessionSecret };
    }

    const view = (sid, url) => fetch(`${base}/api/view?url=${encodeURIComponent(url)}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });

    // Relay Proxy leaves a plain page as bytes.
    {
      const { sid, code } = await pairedSession("relay");
      const poll = deviceEgress.poll(code, 8000, "render");
      const request = view(sid, "https://example.com/plain");
      const job = await poll;
      assert.notEqual(job.kind, "render", "the Relay Proxy fetches a plain page as bytes");
      deviceEgress.complete(code, job.id, html("<html>bytes</html>"));
      assert.equal((await request).status, 200);
    }

    // Relay Chromium renders every document, without being asked.
    {
      const { sid, code } = await pairedSession("relay-chromium");
      const poll = deviceEgress.poll(code, 8000, "render");
      const request = view(sid, "https://example.com/plain");
      const job = await poll;
      assert.equal(job.kind, "render", "Relay Chromium renders a plain document in the browser");
      deviceEgress.complete(code, job.id, html("<html>built in chromium</html>"));
      const page = await request;
      assert.equal(page.status, 200);
      assert.match(await page.text(), /built in chromium/);

      // ...but never a script.
      const assetPoll = deviceEgress.poll(code, 8000, "render");
      const asset = fetch(`${base}/api/resource?url=${encodeURIComponent("https://example.com/app.js")}&sid=${encodeURIComponent(sid)}`, {
        headers: { accept: "*/*", "sec-fetch-dest": "script" }
      });
      const assetJob = await assetPoll;
      assert.notEqual(assetJob.kind, "render", "an asset is never rendered");
      deviceEgress.complete(code, assetJob.id, {
        status: 200, headers: { "content-type": "application/javascript" }, bodyB64: Buffer.from("1").toString("base64")
      });
      assert.equal((await asset).status, 200);
    }

    // Relay Chromium + Relay Proxy falls back to bytes when the browser fails.
    {
      const { sid, code } = await pairedSession("relay-both");
      const poll = deviceEgress.poll(code, 8000, "render");
      const request = view(sid, "https://example.com/stubborn");
      const first = await poll;
      assert.equal(first.kind, "render", "the combined engine tries Chromium first");
      const second = deviceEgress.poll(code, 8000, "render");
      deviceEgress.complete(code, first.id, {
        error: "This computer's browser could not render that page.", errorCode: "DEVICE_RELAY_RENDER_FAILED"
      });
      const retry = await second;
      assert.notEqual(retry.kind, "render", "then the same relay fetches the page as bytes");
      deviceEgress.complete(code, retry.id, html("<html>proxy copy</html>"));
      const page = await request;
      assert.equal(page.status, 200, "the page still loads");
      assert.match(await page.text(), /proxy copy/);
    }

    // A relay with no browser cannot render, so the engine does not pretend.
    {
      const session = await (await fetch(`${base}/api/session`, { method: "POST", headers: json, body: "{}" })).json();
      const sid = session.sessionId, code = session.relay.code;
      deviceEgress.pairSession(sid, code);
      await fetch(`${base}/api/session/${sid}/prefs`, {
        method: "POST",
        headers: { ...json, ...(session.sessionSecret ? { "x-veyra-session-secret": session.sessionSecret } : {}) },
        body: JSON.stringify({ pageEngine: "relay-chromium", relayOnly: true })
      });
      const poll = deviceEgress.poll(code, 8000);
      const request = view(sid, "https://example.com/phone");
      const job = await poll;
      assert.notEqual(job.kind, "render", "a relay without a browser is asked for bytes");
      deviceEgress.complete(code, job.id, html("<html>phone</html>"));
      assert.equal((await request).status, 200);
    }

    console.log("Relay Chromium engine checks passed");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
