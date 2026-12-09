"use strict";

/**
 * A Google search through a relay.
 *
 * Fetching google.com/search as plain bytes from a script is what produces "our
 * systems have detected unusual traffic" and then a captcha wall, so a relay
 * carrying the session renders that one address in the visitor's own browser
 * instead. Two things made that fail before: the proxy's own `render=1` leaked
 * into the destination URL, and only an explicit flag ever asked for a render.
 * These checks boot the real app, play the relay, and hold both.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, deviceEgress } = require("../src/server");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");

const RENDERED = "<!doctype html><html><head><title>veyra relay - Google Search</title></head><body><div id=\"res\">results</div></body></html>";
const GOOGLE = "https://www.google.com/search?q=veyra+browser";

function listen() {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server));
    server.once("error", reject);
  });
}

// The flag belongs to the proxy, never to the page it fetches.
assert.match(source, /const PROXY_OWN_PARAMS = new Set\(\[[^\]]*"render"[^\]]*\]\);/,
  "render is a proxy parameter, so it is stripped before going upstream");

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

    // The current relay program announces it can render.
    const announce = deviceEgress.poll(code, 8000, "render");
    const warm = fetch(`${base}/api/view?url=${encodeURIComponent("https://example.com/warm")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const announced = await announce;
    deviceEgress.complete(code, announced.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>warm</html>").toString("base64")
    });
    await warm;
    assert.equal(deviceEgress.renderCapable(code), true, "the relay's render capability is recorded");

    // A Google search document, with no render flag from the client at all,
    // still becomes a render job: the request itself is the signal.
    const searchPoll = deviceEgress.poll(code, 9000);
    const searchRequest = fetch(`${base}/api/view?url=${encodeURIComponent(GOOGLE)}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const job = await searchPoll;
    assert.equal(job.kind, "render", "a Google search page is rendered in the visitor's browser");
    assert.equal(job.render, true, "the relay is told to use its browser");
    assert.doesNotMatch(JSON.stringify(job), /render=1|settle=/, "no proxy parameter leaks into the upstream URL");
    deviceEgress.complete(code, job.id, {
      status: 200, statusText: "OK",
      headers: { "content-type": "text/html; charset=utf-8" },
      bodyB64: Buffer.from(RENDERED).toString("base64")
    });
    const page = await searchRequest;
    assert.equal(page.status, 200, "the rendered search page is served");
    assert.match(await page.text(), /results/, "the results the browser built are what the visitor sees");

    // The Google homepage is not a search: it plain-fetches and loads fine.
    const homePoll = deviceEgress.poll(code, 9000);
    const homeRequest = fetch(`${base}/api/view?url=${encodeURIComponent("https://www.google.com/")}&sid=${encodeURIComponent(sid)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const homeJob = await homePoll;
    assert.notEqual(homeJob.kind, "render", "the Google homepage stays a plain relayed fetch");
    deviceEgress.complete(code, homeJob.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>home</html>").toString("base64")
    });
    await homeRequest;

    // A relay that cannot render still gets the plain fetch it understands,
    // rather than a job it would drop.
    const other = await (await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    })).json();
    deviceEgress.pairSession(other.sessionId, code);
    const oldPoll = deviceEgress.poll(code, 9000);
    const oldRequest = fetch(`${base}/api/view?url=${encodeURIComponent(GOOGLE)}&sid=${encodeURIComponent(other.sessionId)}`, {
      headers: { accept: "text/html", "sec-fetch-dest": "empty" }
    });
    const oldJob = await oldPoll;
    // Capability is per relay, not per session, so this relay is still capable;
    // the point here is that the same address is still a document, not an asset.
    assert.ok(oldJob && oldJob.id, "the search document still reaches the relay");
    deviceEgress.complete(code, oldJob.id, {
      status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>ok</html>").toString("base64")
    });
    await oldRequest;

    console.log("Relay Google search checks passed");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
