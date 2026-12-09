"use strict";
// A search must not wait for an engine that is still struggling once the page
// it has to show is already covered. One slow provider used to hold the answer
// for its whole timeout.
const assert = require("node:assert");
const { createWebSearch } = require("../src/services/websearch");

const bingHtml = (n) => `<html><body><ol id="b_results">${Array.from({ length: n }, (_, i) =>
  `<li class="b_algo"><h2><a href="https://example${i}.org/cardiff-weather">Cardiff weather ${i}</a></h2><p>Forecast for Cardiff ${i}</p></li>`).join("")}</ol></body></html>`;

const started = Date.now();
const search = createWebSearch({
  fetchText: async (url) => {
    if (/bing\.com/.test(url)) return { ok: true, status: 200, text: bingHtml(10) };
    if (/mojeek\.com/.test(url)) { await new Promise(r => setTimeout(r, 6000)); return { ok: true, status: 200, text: "<html></html>" }; }
    return { ok: false, status: 0, text: "", error: "unused" };
  },
  env: { WEB_SEARCH_ORDER: "bing,mojeek", WEB_SEARCH_PROVIDER_TIMEOUT_MS: "9000", WEB_SEARCH_DEADLINE_MS: "12000", WEB_SEARCH_EARLY_CANCEL_GRACE_MS: "600" }
});

(async () => {
  const answer = await search.search("cardiff weather", { feed: true, limit: 10 });
  const elapsed = Date.now() - started;
  assert.ok(answer.results.length >= 10, "the page is still full");
  assert.ok(elapsed < 4000, `the straggler did not hold the answer (took ${elapsed}ms)`);
  assert.equal(answer.provider, "bing");
  const mojeek = (answer.attempts || []).find(a => a.provider === "mojeek");
  assert.ok(!mojeek || !mojeek.error, "a cancelled straggler is not recorded as a failure");
  console.log(`search-straggler-cancel ok (${elapsed}ms)`);
})().catch(error => { console.error(error); process.exit(1); });
