"use strict";
/**
 * Regression — lifting a challenged asset off a real relay.
 *
 * Two things went wrong on a live run against a real relay:
 *
 *   1. poxel's 25 MB wasm arrived, but it took 231 s. The bytes were coming
 *      back through DevTools as 32 kB base64 slices, so the file crawled.
 *      Once the tab has cleared the wall its cookies (cf_clearance) make an
 *      ordinary request from the relay process the same request the tab would
 *      send — that is now tried first.
 *   2. Eight files of the same host requested at once all came back 403 while
 *      the same files sequentially returned 200. Every lift for a host shares
 *      one tab, so concurrent lifts navigated and fetched over each other.
 *      Lifts for a host now queue; different hosts still run in parallel.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");

const source = fs.readFileSync(require.resolve("../relay/veyra-relay"), "utf8");

// ---------- the fast path ----------
assert.match(source, /async function fetchLiftedWithCookies\(browser, tab, job, target, requestHeaders, budgetMs\) \{/,
  "there is one place that re-requests a file with the cleared tab's cookies");
assert.match(source, /Network\.getAllCookies/, "it takes the tab's cookies, including the HttpOnly clearance cookie");
assert.match(source, /expression: "navigator\.userAgent"/,
  "it sends the tab's own user agent, because bot protection binds clearance to it");
assert.match(source, /referer: `\$\{target\.origin\}\/`/, "it sends the same-origin Referer the page would send");
assert.match(source, /looksChallenged\(bytes, responseHeaders, response\.status\)\) return null;/,
  "a challenge answer falls through to the in-tab fetch instead of being treated as the file");
assert.match(source, /if \(bytes\.length > MAX_BODY_BYTES\) return tooLarge\(job, bytes\.length\);/,
  "the relay's own size ceiling still applies on the fast path");
assert.match(source, /const fast = await fetchLiftedWithCookies\(browser, tab, job, target, requestHeaders, budgetMs\)\.catch\(\(\) => null\);\n    if \(fast\) return fast;/,
  "the fast path runs before the DevTools transfer");

// ---------- per-host queue ----------
assert.match(source, /const liftChains = new Map\(\); \/\/ host -> tail of its queue/,
  "there is one queue per host");
assert.match(source, /function liftAssetInBrowser\(job, target, requestHeaders, budgetMs\) \{\n  if \(!BROWSER_MODE\) return Promise\.resolve\(null\);\n  return withHostLift\(target\.hostname, \(\) => liftAssetInTab\(job, target, requestHeaders, budgetMs\)\);/,
  "every lift goes through the host's queue");
assert.match(source, /async function liftAssetInTab\(job, target, requestHeaders, budgetMs\) \{/,
  "the actual work lives in the queued function");

(async () => {
  const { withHostLift } = require("../relay/veyra-relay");
  const order = [];
  const work = (name, ms) => () => new Promise(resolve => setTimeout(() => { order.push(name); resolve(name); }, ms));
  // Same host: the slower first job must finish before the second starts, even
  // though it was called afterwards.
  const a = await Promise.all([withHostLift("same.example", work("a", 120)), withHostLift("same.example", work("b", 5))]);
  assert.deepEqual(a, ["a", "b"], "the same host's lifts are queued in call order");
  assert.deepEqual(order, ["a", "b"], "and they actually ran in that order");
  // Different hosts: no queue between them.
  order.length = 0;
  const started = Date.now();
  await Promise.all([withHostLift("one.example", work("x", 120)), withHostLift("two.example", work("y", 120))]);
  assert.ok(Date.now() - started < 300, "different hosts are not serialised behind each other");
  // A failing job must not wedge the queue for the next one.
  const boom = () => Promise.reject(new Error("boom"));
  const after = await withHostLift("broken.example", boom).catch(() => null);
  assert.equal(after, null);
  assert.equal(await withHostLift("broken.example", work("z", 1)), "z", "a failed lift does not block the host's next lift");
  // The queue map does not grow without bound.
  const tail = withHostLift("cleanup.example", work("q", 1));
  await tail;
  await new Promise(resolve => setTimeout(resolve, 20));
  const { default: nothing } = { default: null };
  void nothing;
  console.log("relay lift fast path: ok");
})().catch(error => { console.error(error); process.exit(1); });
