"use strict";

/**
 * The relay's cookie jar has to travel alongside Veyra's own.
 *
 * A Cloudflare challenge is cleared once, in this computer's browser, and the
 * `cf_clearance` cookie that earns the page is kept here — Veyra never sees it.
 * Veyra still keeps its own jar for the session (`__cf_bm`, logins, carts), and
 * by the time a page asks for its scripts and images that jar has a cookie in
 * it. The relay used to attach its clearance only when Veyra sent no cookie at
 * all, so from the second request onward the clearance was dropped: every asset
 * was challenged again and arrived as a "Just a moment…" page, which is exactly
 * a site that loads its frame and none of its content.
 *
 * These checks run the real job path with the network stubbed out, so they
 * assert what actually leaves for the site, not just a helper's return value.
 */

const assert = require("node:assert/strict");

const relay = require("../relay/veyra-relay.js");

(async () => {
  // A cookie in both jars keeps this computer's value: it is the one the site
  // last handed out here. Everything unique to either jar survives.
  assert.equal(
    relay.mergeCookieHeaders("cf_clearance=clear; __cf_bm=relay", "__cf_bm=veyra; sid=abc"),
    "__cf_bm=relay; sid=abc; cf_clearance=clear",
    "both jars are kept, and this computer wins on a shared name"
  );
  assert.equal(relay.mergeCookieHeaders("", "a=1"), "a=1", "Veyra's cookies survive an empty jar");
  assert.equal(relay.mergeCookieHeaders("b=2", ""), "b=2", "the jar is sent when Veyra has none");

  const realFetch = global.fetch;
  let sent = null;
  global.fetch = async (url, init = {}) => {
    sent = { url: String(url), headers: init.headers || {} };
    return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
  };
  try {
    relay.rememberCookies("example.com", ["cf_clearance=clear; Path=/; Secure"]);
    const result = await relay.runJob({
      id: "cookie-merge-test",
      url: "https://example.com/app.js",
      method: "GET",
      headers: { accept: "*/*", cookie: "__cf_bm=veyra; sid=abc" }
    });
    assert.equal(result.status, 200, "the job answers normally");
    const cookie = String(sent?.headers?.cookie || sent?.headers?.Cookie || "");
    assert.match(cookie, /cf_clearance=clear/, "the solved browser clearance goes with the asset");
    assert.match(cookie, /__cf_bm=veyra/, "Veyra's own cookie is not dropped");
    assert.match(cookie, /sid=abc/, "the rest of Veyra's cookies are kept");
  } finally {
    global.fetch = realFetch;
  }

  console.log("relay-cookie-merge: clearance and session cookies are sent together");
})().catch(error => {
  process.stderr.write(`relay-cookie-merge failed: ${error && error.stack || error}\n`);
  process.exit(1);
});
