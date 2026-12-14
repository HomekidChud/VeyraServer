"use strict";

/**
 * The phone's Relay Chromium.
 *
 * A phone has no desktop browser to drive, so the app lends its own System
 * WebView to the relay over a loopback bridge. This test stands in for that
 * bridge: it accepts a render with the token the app generated, refuses one
 * without it, and answers like a challenge first and like the site second.
 * What it checks is the relay's half of the contract — that a token is sent,
 * that the settle time is asked for, that a page still showing a challenge is
 * not mistaken for the site, and that the cookies come back — because that is
 * the half that can be exercised without a phone.
 */

const assert = require("node:assert/strict");
const http = require("node:http");

const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head>` +
  `<body>Checking your browser before accessing.</body></html>`;
const SOLVED = `<!doctype html><html><head><title>Solved Page</title></head>` +
  `<body>the real page after the check</body></html>`;

const TOKEN = "test-render-token";

const received = [];
let attempt = 0;

const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const send = (status, payload) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    if (request.method !== "POST" || request.url !== "/render") return send(404, { ok: false, error: "not found" });
    if (request.headers["x-veyra-render-token"] !== TOKEN) return send(403, { ok: false, error: "forbidden" });
    let job = {};
    try { job = JSON.parse(body); } catch { return send(400, { ok: false, error: "bad body" }); }
    received.push(request.headers["x-veyra-render-token"] ? job : null);
    attempt += 1;
    // The first render comes back while the check is still on screen; the app
    // would need a second, longer look before the real page is there.
    if (attempt === 1) return send(200, { ok: true, html: CHALLENGE, url: job.url, cookies: [] });
    return send(200, {
      ok: true,
      html: SOLVED,
      url: job.url,
      cookies: [{ name: "cf_clearance", value: "abc123", path: "/" }]
    });
  });
});

(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const bridgeUrl = `http://127.0.0.1:${port}/render`;

  process.env.VEYRA_RELAY_BROWSER = "auto";
  process.env.VEYRA_RELAY_RENDER_URL = bridgeUrl;
  process.env.VEYRA_RELAY_RENDER_TOKEN = TOKEN;

  const relay = require("../relay/veyra-relay.js");

  // A check that clears on the second look is solved, and the site's cookies
  // travel back with it so the next request for that host is already allowed.
  const solved = await relay.solveInRenderBridge("https://example.com/private");
  assert.ok(solved, "a page that clears its check in the app's Chromium comes back");
  assert.match(solved.html, /the real page after the check/, "and it is the finished page, not the challenge");
  assert.equal(solved.cookies.length, 1, "the cookie that cleared the check comes back");
  assert.equal(solved.cookies[0].name, "cf_clearance", "named as the site named it");
  assert.equal(solved.cookies[0].value, "abc123", "with its value intact");
  assert.equal(solved.cookies[0].path, "/", "and a path the relay can send it to");

  assert.equal(received.length, 2, "the challenge was given two looks before it was accepted");
  assert.ok(received[1].settleMs > received[0].settleMs, "the second look waits longer than the first");
  assert.equal(received[1].url, "https://example.com/private", "the app was asked for the page that was challenged");
  assert.ok(received[1].timeoutMs >= 5000, "and told how long it has, so the WebView cannot hang forever");

  // A bridge that answers without the token is not the app, and its page must
  // not be handed back as if the relay had rendered it.
  process.env.VEYRA_RELAY_RENDER_TOKEN = "wrong-token";
  const refused = await relay.solveInRenderBridge("https://example.com/private");
  assert.equal(refused, null, "a bridge that refuses the token yields nothing");

  // Only loopback counts as the app. An address elsewhere is another machine
  // wearing a bridge, and the relay does not send a render there.
  process.env.VEYRA_RELAY_RENDER_TOKEN = TOKEN;
  process.env.VEYRA_RELAY_RENDER_URL = `http://10.0.0.5:${port}/render`;
  const elsewhere = await relay.solveInRenderBridge("https://example.com/private");
  assert.equal(elsewhere, null, "a render bridge off this device is not used");

  server.close();
  console.log("relay-render-bridge: ok");
})().catch(error => {
  server.close();
  console.error(error);
  process.exit(1);
});
