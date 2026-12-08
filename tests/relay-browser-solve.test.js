"use strict";

/**
 * The relay's browser solver.
 *
 * A Cloudflare-style challenge cannot be answered by an HTTP client, and Veyra
 * must not start its own browser because that would leave from Veyra's address.
 * The relay therefore drives the browser already on the visitor's computer. This
 * test runs that solver against a page which behaves like a challenge: the first
 * response is a "Just a moment…" document whose script only reveals the real
 * page after a delay. A solver that returned the first response, or that raced
 * the script, would come back with the challenge — so the checks below are about
 * the thing that actually matters, that the finished page comes back.
 *
 * The browser binary is Chromium from the Playwright cache when VEYRA_RELAY_CHROME
 * is set; without a browser the test explains itself and skips.
 */

const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");

const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body>
<div id="cf">Checking your browser before accessing.</div>
<script>setTimeout(function () {
  document.title = "Solved Page";
  document.getElementById("cf").textContent = "the real page after the check";
  document.cookie = "cf_clearance=abc123; path=/";
}, 1200);</script></body></html>`;

const browser = (() => {
  const explicit = process.env.VEYRA_RELAY_CHROME || "";
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const candidate of (() => {
    try { return require("../relay/veyra-relay.js").findBrowser ? [require("../relay/veyra-relay.js").findBrowser()] : []; } catch { return []; }
  })()) if (candidate) return candidate;
  return "";
})();

(async () => {
  const relay = require("../relay/veyra-relay.js");

  // The marker check must not fire on ordinary pages, or the relay would open a
  // browser for every 403 (a paywall, a login wall, a deleted video).
  assert.equal(relay.looksChallenged(Buffer.from("<title>Just a moment...</title>"), {}, 403), true);
  assert.equal(relay.looksChallenged(Buffer.from("<title>Just a moment...</title>"), {}, 200), false, "a 200 is an answer, not a challenge");
  assert.equal(relay.looksChallenged(Buffer.from("<h1>Sign in</h1>"), {}, 403), false, "an ordinary refusal stays a refusal");
  assert.equal(relay.looksChallenged(Buffer.from("{}"), { "cf-mitigated": "challenge" }, 403), true, "the header alone is enough");
  // A managed-rule block is a challenge, not an answer: poxel.io serves it to a
  // plain Node fetch of its own build file while the page loads fine, and only a
  // real browser on this computer gets the file.
  assert.equal(relay.looksChallenged(Buffer.from('<!doctype html><html><head><title>Access denied | poxel.io used Cloudflare to restrict access</title></head></html>'), {}, 403), true, "a Cloudflare managed-rule block counts as a challenge");

  // Cookies collected by the browser belong to this computer, not to Veyra.
  relay.rememberCookies("example.com", ["cf_clearance=one; Path=/; Secure", "gone=1; Max-Age=0"]);
  assert.equal(relay.cookieHeaderFor("example.com"), "cf_clearance=one");
  assert.equal(relay.cookieHeaderFor("other.example"), "", "a jar is per host");

  if (!browser) {
    process.stdout.write("relay-browser-solve: no browser found (set VEYRA_RELAY_CHROME) — solver checks skipped\n");
    return;
  }

  // A page that only exists after its scripts run, which is what "needs a real
  // browser" means: no fetch of the bytes can produce this markup.
  const SCRIPTED = `<!doctype html><html><head><title>Game</title></head><body>
<div id="app">loading</div>
<script>setTimeout(function () {
  document.getElementById("app").innerHTML = "<canvas id='scene'></canvas><p>the game is running</p>";
}, 700);</script></body></html>`;
  // What the challenge itself can see: the user agent the relay's browser sends,
  // and whether the tab it opened believes anybody is looking at it. A managed
  // challenge reads both, and a tab that answers "HeadlessChrome, no focus" is
  // kept on the interstitial forever — which is exactly what happened on the
  // visitor's own machine.
  const PROBE = `<!doctype html><html><head><title>Probe</title></head><body><div id="p"></div>
<script>document.getElementById("p").textContent =
  navigator.userAgent + "|" + document.hasFocus() + "|" + document.visibilityState;</script></body></html>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const path = String(req.url || "");
    res.end(path.startsWith("/scripted") ? SCRIPTED : path.startsWith("/probe") ? PROBE : CHALLENGE);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    process.env.VEYRA_RELAY_BROWSER = "1";
    const solved = await relay.solveInBrowser(url);
    assert.ok(solved, "the solver returns a document");
    assert.match(solved.html, /the real page after the check/, "the finished page, not the challenge");
    assert.equal(/Just a moment/.test(solved.html), false, "the challenge is gone from what Veyra receives");
    assert.ok(solved.cookies.some(cookie => cookie.name === "cf_clearance"), "the cookies that cleared it come back too");
    // The tab the solver used must look like a window to the page, not a driver:
    // no "HeadlessChrome" in the user agent, and a foreground tab that reports
    // having focus.
    const probe = await relay.solveInBrowser(new URL("probe", url).href);
    assert.ok(probe, "the probe page loads");
    const seen = (probe.html.match(/<div id="p">([^<]*)<\/div>/) || [])[1] || "";
    const [agent, focused, visibility] = String(seen).split("|");
    assert.equal(/HeadlessChrome/i.test(agent), false, `the challenge must not see a headless user agent (saw "${agent}")`);
    assert.equal(focused, "true", "the tab reports having focus, or a managed challenge waits forever");
    assert.equal(visibility, "visible", "and it reports being visible");
    // Rendering: a site that needs a browser, in relay-only mode, is built by
    // this computer's browser and handed back as a finished document — never
    // fetched as bytes and never rendered on Veyra's engine.
    const rendered = await relay.runJob({ id: "job-render", kind: "render", url: new URL("scripted", url).href, settleMs: 900 });
    assert.equal(rendered.status, 200, "a render job answers with a page");
    const renderedHtml = Buffer.from(rendered.bodyB64, "base64").toString("utf8");
    assert.match(renderedHtml, /the game is running/, "the rendered document contains what the page's scripts built");
    assert.match(renderedHtml, /canvas id="scene"/, "the DOM the browser created is what Veyra receives");
    assert.match(relay.relayCaps(), /render/, "the relay advertises the capability so the server can ask for it");
    process.stdout.write("relay-browser-solve: the laptop's browser clears the check and its page is what Veyra gets\n");
  } finally {
    // The browser keeps its own connections open, so closing the fixture server
    // politely would wait for them and hang the suite (it did: the CI job sat
    // on this test until it was cancelled). Drop the connections, then end.
    try { server.closeAllConnections?.(); } catch {}
    await new Promise(resolve => server.close(() => resolve()));
    process.exit(0);
  }
})().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exit(1);
});
