"use strict";
const assert = require("node:assert/strict");
const { createWebSearch, parseGoogleHtml } = require("../src/services/websearch");

const modernHtml = `<!doctype html><html><body><div id="search">
  <div class="MjjYud"><div><a href="/url?q=https://www.bbc.co.uk/weather/2653822&sa=U"><h3>Cardiff weather forecast</h3></a>
    <div>Today will be cloudy with a chance of rain across Cardiff.</div></div></div>
  <div class="MjjYud"><div><a href="https://www.metoffice.gov.uk/weather/forecast/cardiff"><h3>Cardiff (Cardiff) weather</h3></a>
    <div>Seven day forecast for Cardiff from the Met Office.</div></div></div>
  <div class="MjjYud"><div><a href="https://www.google.com/preferences"><h3>Search settings</h3></a></div></div>
  <div class="MjjYud"><div><a href="https://maps.google.com/place/cardiff"><h3>Cardiff - Maps</h3></a></div></div>
</div></body></html>`;

const rows = parseGoogleHtml(modernHtml);
assert.equal(rows.length, 2, "only real organic results are kept");
assert.equal(rows[0].url, "https://www.bbc.co.uk/weather/2653822", "google /url?q= wrappers are unwrapped");
assert.equal(rows[0].source, "google");
assert.match(rows[0].snippet, /cloudy/);
assert.equal(rows[1].url, "https://www.metoffice.gov.uk/weather/forecast/cardiff");


// Modern Google (December 2026) hides every result behind an encrypted
// /goto?url=CAES... token; only the breadcrumb carries the real address.
const gotoToken = "CAESYAHEIkXXmpTOWJKHSNjbmZNvn4UOWauHA_yy5-4ZXggG6JRQIKmVRTIJiVonnNDLYBJtcMRsOZWGTclsGGpVNWjeT4d7g4weEboRZPQDI2LuyA5Md5uqtCCNdrsEthb3yw";
const encryptedHtml = `<!doctype html><html><body><div id="search"><div class="MjjYud"><div class="b8lM7"><span class="V9tjod"><a jsname="UWckNb" class="zReHs" href="https://www.google.com/goto?url=${gotoToken}&amp;gsessionid=Ob3nLduqO3Se5vsj"><h3 class="LC20lb MBeuO">Cardiff - BBC Weather</h3><br><div class="vY3ugf"><div class="q0vns"><div class="CA5RN"><div><span class="VuuXrf">BBC</span></div><div class="byrV5b"><cite class="qLRx3b tjvcx" role="text">https://www.bbc.co.uk<span class="ylgVCe"> &#8250; weather</span></cite></div></div></div></div></a></span></div><div class="VwiC3b yXK7lf">Cloudy this evening with rain and drizzle over the hills.</div></div><div class="MjjYud"><div class="b8lM7"><span class="V9tjod"><a class="zReHs" href="https://www.google.com/goto?url=${gotoToken}2"><h3 class="LC20lb">Cardiff Extended Forecast</h3><br><div><cite class="qLRx3b">https://www.timeanddate.com<span class="ylgVCe"> &#8250; ... &#8250; Cardiff</span></cite></div></a></span></div><div class="VwiC3b">Cardiff Extended Forecast with high and low temperatures.</div></div><div class="MjjYud"><div><a href="https://www.google.com/preferences"><h3>Search settings</h3></a></div></div></div></body></html>`;
const encrypted = parseGoogleHtml(encryptedHtml);
assert.equal(encrypted.length, 2, "results behind encrypted goto links are still returned");
assert.equal(encrypted[0].url, "https://www.bbc.co.uk/weather", "the breadcrumb becomes the result address");
assert.equal(encrypted[0].title, "Cardiff - BBC Weather");
assert.match(encrypted[0].snippet, /Cloudy this evening/);
assert.match(encrypted[1].url, /^https:\/\/www\.timeanddate\.com\/?$/, "a truncated breadcrumb falls back to the site root");
assert.ok(encrypted.every(r => !/google\.com/.test(r.url)), "no google.com links leak out");

// Breadcrumbs cut inside the last step used to survive as /collections/storage-and-… and reached
// the research queue as INVALID_URL. Each shape from a real report is checked: none may keep the
// cut text, none may be extended, and the row must say the address is not a page address.
const cutCases = [
  ["https://www.lakeland.co.uk", " \u203a collections \u203a storage-and-\u2026", "https://www.lakeland.co.uk/"],
  ["https://www.utilitygift.co.uk", " \u203a collections \u203a storage-org...", "https://www.utilitygift.co.uk/"],
  ["https://www.houseandgarden.co.uk", " \u203a gallery \u203a best-inde\u2026", "https://www.houseandgarden.co.uk/"],
  ["https://aliceinscandiland.com", " \u203a blog \u203a post \u203a house-and\u2026", "https://aliceinscandiland.com/"],
];
const cutHtml = `<div id="search">${cutCases.map(([host, tail], i) => `<div class="MjjYud"><a href="https://www.google.com/goto?url=${gotoToken}${i}"><h3>Result ${i} storage</h3><cite>${host}<span> ${tail.replace(/\u203a/g, "&#8250;")}</span></cite></a><div class="VwiC3b">A shop description.</div></div>`).join("")}</div>`;
const cutRows = parseGoogleHtml(cutHtml);
assert.equal(cutRows.length, 4);
cutRows.forEach((r, i) => {
  assert.ok(!/\u2026|\.\.\./.test(r.url), "no ellipsis in a returned url");
  assert.equal(r.url.replace(/\/$/, ""), cutCases[i][2].replace(/\/$/, ""), "only the site root is trusted");
  assert.equal(r.urlTruncated, true);
  assert.equal(r.urlSource, "breadcrumb_root");
  assert.match(r.displayUrl, /\u2026|\.\.\./, "the cut text stays visible as displayUrl only");
});
// A complete breadcrumb and a real href are still passed through, with their origin recorded.
assert.equal(encrypted[0].urlSource, "breadcrumb");
assert.equal(encrypted[0].urlTruncated, false);
const realHref = parseGoogleHtml(`<div class="g"><a href="/url?q=https%3A%2F%2Fwww.lakeland.co.uk%2Fcollections%2Fstorage-and-organisation&amp;sa=U"><h3>Storage</h3></a><div>desc</div></div>`);
assert.equal(realHref[0].url, "https://www.lakeland.co.uk/collections/storage-and-organisation");

const legacyHtml = `<div class="g"><a href="https://example.org/a"><h3>Example result</h3></a><div>A description.</div></div>`;
assert.equal(parseGoogleHtml(legacyHtml).length, 1, "classic div.g markup still parses");

// A rendered Google page talks about captchas in its own scripts. That must
// not be read as a challenge on a page that carries real results.
const withCaptchaWords = modernHtml.replace("</body>", '<script>var captchaNote = "/sorry/index recaptcha consent.google.com";</script></body>');
assert.equal(parseGoogleHtml(withCaptchaWords).length, 2, "captcha words in page scripts do not hide results");

(async () => {
  // A lane with no key and no renderer must not claim Google.
  const plain = createWebSearch({ fetchText: async () => { throw new Error("should not be called"); } });
  const plainAnswer = await plain.search("weather in cardiff", { feed: true });
  assert.ok(plainAnswer.attempts.some(a => a.provider === "google" && a.skipped === "not-configured"), "google stays unconfigured without a key or a relay browser");

  // A lane with a renderer runs the query in that browser and reads results.
  const calls = [];
  const relay = createWebSearch({
    fetchText: async (url) => { calls.push(url); return { ok: false, status: 0, text: "", error: "not used" }; },
    renderText: async (url) => { calls.push(url); return { ok: true, status: 200, text: modernHtml }; },
    env: { WEB_SEARCH_ORDER: "google", WEB_SEARCH_PROVIDER_TIMEOUT_MS: "9000" }
  });
  const answer = await relay.search("weather in cardiff", { feed: true, limit: 10 });
  assert.ok(calls.some(u => u.startsWith("https://www.google.com/search?")), "google is queried through the renderer");
  assert.equal(answer.results.length, 2);
  assert.equal(answer.provider, "google");
  assert.deepEqual(answer.providersUsed, ["google"]);

  // Same render, plus a script that merely mentions captchas: results stand.
  const captchaRelay = createWebSearch({
    fetchText: async () => { throw new Error("not used"); },
    renderText: async () => ({ ok: true, status: 200, text: withCaptchaWords }),
    env: { WEB_SEARCH_ORDER: "google", WEB_SEARCH_PROVIDER_TIMEOUT_MS: "9000" }
  });
  const captchaAnswer = await captchaRelay.search("weather in cardiff", { feed: true, limit: 10 });
  assert.equal(captchaAnswer.results.length, 2, "a page with results is not reported as a challenge");

  // A real interstitial, with nothing on it, is named for what it is.
  const walled = createWebSearch({
    fetchText: async () => { throw new Error("not used"); },
    renderText: async () => ({ ok: true, status: 429, text: "<html><head><title>Sorry...</title></head><body>Our systems have detected unusual traffic</body></html>" }),
    env: { WEB_SEARCH_ORDER: "google", WEB_SEARCH_PROVIDER_TIMEOUT_MS: "9000" }
  });
  const walledAnswer = await walled.search("weather in cardiff", { feed: true, limit: 10 });
  assert.equal(walledAnswer.results.length, 0);
  assert.equal(walledAnswer.attempts.find(a => a.provider === "google").error, "google-challenge", "a blank challenge page is reported as a challenge");
  console.log("google-html-search ok");
})().catch(error => { console.error(error); process.exit(1); });
