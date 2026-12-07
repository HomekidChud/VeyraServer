"use strict";

/**
 * A page that needs a real browser is rendered by the relay, not by Veyra.
 *
 * In relay-only mode there is exactly one correct renderer: the visitor's own
 * browser, reached through their relay. Hosted Chromium would answer from
 * Veyra's address and a plain fetch shows a page that will never load. This
 * test boots the real app, plays the relay itself, and holds the whole path to
 * that rule: the document request, the job that arrives, the answered render,
 * and the assets that must stay plain fetches.
 */

const assert = require("node:assert/strict");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, deviceEgress } = require("../src/server");

const RENDERED = "<!doctype html><html><body><h1>built in your browser</h1><script src=\"/app.js\"></script></body></html>";

function listen() {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

(async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    const session = await created.json();
    const sid = session.sessionId, code = session.relay.code;
    deviceEgress.pairSession(sid, code);

    // A relay program from before this change advertises nothing, so the same
    // request stays a plain fetch: an older script must keep working.
    const oldJob = deviceEgress.poll(code, 8000);
    const oldView = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/old")}&sid=${encodeURIComponent(sid)}&render=1`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const plain = await oldJob;
    assert.ok(plain && plain.id, "the document still reaches the relay");
    assert.notEqual(plain.kind, "render", "a relay that cannot render is asked for bytes only");
    deviceEgress.complete(code, plain.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>plain</html>").toString("base64")
    });
    assert.equal((await oldView).status, 200);

    // The current program announces `render` when it polls.
    const announce = deviceEgress.poll(code, 8000, "render");
    const announcedView = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/warm")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const warmJob = await announce;
    deviceEgress.complete(code, warmJob.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>warm</html>").toString("base64")
    });
    await announcedView;
    assert.equal(deviceEgress.renderCapable(code), true, "the relay's capability is recorded from its poll");

    // A document with render=1 becomes a render job.
    const renderPoll = deviceEgress.poll(code, 8000);
    const renderRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/game")}&sid=${encodeURIComponent(sid)}&render=1`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const job = await renderPoll;
    assert.equal(job.kind, "render", "the page is rendered by the visitor's own browser");
    assert.equal(job.render, true);
    assert.ok(job.timeoutMs >= 90000, "a browser render gets its own budget");
    deviceEgress.complete(code, job.id, {
      status: 200, statusText: "OK",
      headers: { "content-type": "text/html; charset=utf-8" },
      bodyB64: Buffer.from(RENDERED).toString("base64")
    });
    const page = await renderRequest;
    const body = await page.text();
    assert.equal(page.status, 200, "the rendered document is served");
    assert.ok(/built in your browser/.test(body), "what the browser built is what the visitor sees");

    // The host is remembered for this session, so the next navigation keeps
    // rendering without the flag (the escaped-path redirect drops query flags).
    const followPoll = deviceEgress.poll(code, 8000);
    const followRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/game/level-2")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const followJob = await followPoll;
    assert.equal(followJob.kind, "render", "a marked host keeps rendering for the session");
    deviceEgress.complete(code, followJob.id, {
      status: 200, statusText: "OK", headers: { "content-type": "text/html; charset=utf-8" },
      bodyB64: Buffer.from(RENDERED).toString("base64")
    });
    await followRequest;

    // Assets on that same host must stay plain fetches: rendering a script in a
    // browser would open a tab for every file on the page.
    const assetPoll = deviceEgress.poll(code, 8000);
    const assetRequest = fetch(`${base}/api/resource?url=${encodeURIComponent("https://example.com/app.js")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "*/*", "sec-fetch-dest": "script" }
    });
    const assetJob = await assetPoll;
    assert.notEqual(assetJob.kind, "render", "an asset is never rendered");
    deviceEgress.complete(code, assetJob.id, {
      status: 200, headers: { "content-type": "application/javascript" }, bodyB64: Buffer.from("console.log(1)").toString("base64")
    });
    assert.equal((await assetRequest).status, 200);

    // Another session on the same relay is unaffected by this session's mark.
    const other = await (await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    })).json();
    deviceEgress.pairSession(other.sessionId, code);
    const otherPoll = deviceEgress.poll(code, 8000);
    const otherRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/game")}&sid=${encodeURIComponent(other.sessionId)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const otherJob = await otherPoll;
    assert.notEqual(otherJob.kind, "render", "the render mark belongs to one session");
    deviceEgress.complete(code, otherJob.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>other</html>").toString("base64")
    });
    await otherRequest;

    console.log("Relay render view checks passed");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
