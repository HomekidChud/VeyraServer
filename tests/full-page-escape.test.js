"use strict";
// Text extracted from a page's embedded state is text, not markup. It must
// never be re-serialised as HTML: doing so let an origin site's safely-escaped
// description become live markup on Veyra's own origin.
const assert = require("node:assert/strict");
const { enhanceFullPage } = require("../src/browser/full-page");

const payload = {
  props: {
    pageProps: {
      results: [
        {
          title: "Search results",
          description: "No results for that query. Try <img src=x onerror=alert(document.domain)> instead, or <svg/onload=alert(1)>."
        },
        {
          title: "Another result",
          description: "A second paragraph that is long enough for the extractor to keep it, with <details open ontoggle=alert(2)> inside it."
        }
      ]
    }
  }
};

const html = `<!doctype html><html><head><title>Shop</title></head><body>
<div id="__next"></div>
<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script>
</body></html>`;

const result = enhanceFullPage(html, "https://shop.example/search");
assert.equal(result.enhanced, true, "the shell should be enhanced from its embedded state");
// The page's own state script is carried through untouched and stays inert;
// what matters is the block this module adds, which is the only markup it
// writes on Veyra's origin.
const added = result.html.slice(result.html.indexOf('<div id="veyra-fullpage"'));
assert.ok(added.length > 0, "the rendered block should be present");
assert.equal(/<img\b/i.test(added), false, "an <img> in state text must not become an element");
assert.equal(/<svg\b/i.test(added), false, "an <svg> in state text must not become an element");
assert.equal(/<details\b/i.test(added), false, "a <details> in state text must not become an element");
assert.ok(added.includes("&lt;img"), "the text should be present but escaped");
assert.ok(added.includes("onerror=alert"), "the text should be preserved as text");

console.log("full-page: embedded state text cannot inject markup");
