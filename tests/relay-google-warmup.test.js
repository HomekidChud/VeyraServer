"use strict";

/**
 * The relay's side of a Google search.
 *
 * Google answers a cold fetch of /search with "our systems have detected unusual
 * traffic"; a browser that visited the homepage first and then asks for results
 * is treated as a person. The relay therefore warms the homepage, recognises the
 * captcha page as a challenge rather than a result, and — if it was running
 * quietly — reopens the page in a real window once, because a visible window is
 * the only form of the browser such a check accepts.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const relay = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");

assert.match(relay, /our systems have detected unusual traffic/, "the plain-fetch traffic page is recognised as a challenge");
assert.match(relay, /google is asking for a captcha/i, "the captcha title is recognised as a challenge");

assert.match(relay, /function isGoogleSearchTarget\(url\) \{/, "the relay can tell a Google search from any other page");
assert.match(relay, /GOOGLE_SEARCH_HOST\.test\(target\.hostname\) && target\.pathname === "\/search" && !!target\.searchParams\.get\("q"\)/,
  "only a real search query counts");
assert.match(relay, /if \(warm && isGoogleSearchTarget\(url\)\) \{/, "the homepage visit is limited to Google searches");
assert.match(relay, /await sleep\(900\);\n    \}\n    await browser\.devtools\.send\("Page\.navigate", \{ url \}, session\);/,
  "the homepage is loaded before the search itself");

assert.match(relay, /visibleRetry && !BROWSER_VISIBLE && BROWSER_MODE && canOpenWindow\(\) && looksChallengedTitle\(title\)/,
  "a quiet browser retries once in a real window");
assert.match(relay, /await relaunchVisible\(\);/, "the retry uses the existing visible relaunch");
assert.match(relay, /return loadInBrowserOnce\(url, \{ settleMs, timeoutMs, warm: false, visibleRetry: false, challengeMs, trace \}\)/,
  "the retry happens once, and does not warm the homepage twice");

// A check that never clears is usually a clearance the profile is holding past
// its signature: the widget settles, the next request is challenged again, and
// only asking again without those cookies gets through.
assert.match(relay, /const CLEARANCE_COOKIE_NAMES = \["cf_clearance"/,
  "expired clearance cookies are the thing the retry drops");
assert.match(relay, /await dropClearanceCookies\(url\);/, "the first retry drops them before trying again");
assert.match(relay, /loaded after dropping this profile's stale clearance/,
  "the log says which recovery worked");
assert.match(relay, /relaunchCleanProfile\(\)/, "a profile that is itself flagged falls back to a clean one");
assert.match(relay, /while \(browserLoads > 1 && Date\.now\(\) < waitUntil\)/,
  "swapping profiles waits for the pages already loading instead of killing them");
assert.match(relay, /browserLoads \+= 1;/, "every load is counted so the swap cannot interrupt one");
assert.match(relay, /if \(!cleanProfileDir\) cleanProfileDir = fs\.mkdtempSync/,
  "the clean profile is created once per run, not once per launch");

console.log("Relay Google warm-up checks passed");
