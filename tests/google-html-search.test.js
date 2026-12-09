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

const legacyHtml = `<div class="g"><a href="https://example.org/a"><h3>Example result</h3></a><div>A description.</div></div>`;
assert.equal(parseGoogleHtml(legacyHtml).length, 1, "classic div.g markup still parses");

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
  console.log("google-html-search ok");
})().catch(error => { console.error(error); process.exit(1); });
