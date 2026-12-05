"use strict";

// Webpack-style loaders (the aiptag/ad scripts on poxel.io) derive their chunk
// base from document.currentScript.src and then request sibling chunk files
// from it. Veyra rewrites the script tag to /api/resource?url=..., so the
// loader saw the proxy URL as its own address, built chunk URLs against the
// wrong base and every lazy chunk 404'd at the site root
// (poxel.io/455.tag.min.js instead of api.adinplay.com/.../455.tag.min.js).
//
// This runs the real rewritten document in Chromium and asserts that page code
// sees the site's own URL while the element still loads through the proxy.
//
// VEYRA_TEST_CHROMIUM_EXECUTABLE=/path/to/chrome node tests/script-src-fidelity.browser.js
const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const { chromium } = require("playwright");
process.env.VEYRA_CHROMIUM_ENABLED = "false";
process.env.GATE_ENABLED = "false";
const { rewriteHtml } = require("../src/server");

const SITE = "https://poxel.io/";
const SCRIPT = "https://api.adinplay.com/libs/aiptag/pub/LGP/poxel.io/loader.js";

test("a proxied script reports its real URL to the page, like the direct site", async () => {
  const page = rewriteHtml(
    `<!doctype html><html><head><script src="${SCRIPT}"></script></head><body>fixture</body></html>`,
    SITE,
    "sess-src-fidelity"
  );
  const server = http.createServer((req, res) => {
    if (req.url === "/" || req.url.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page);
      return;
    }
    // The proxy form of the script: answer as the CDN would, and record what
    // the script's own code reads back from document.currentScript.src.
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
    res.end("window.__scriptSrc = document.currentScript && document.currentScript.src;");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.VEYRA_TEST_CHROMIUM_EXECUTABLE || undefined;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    const context = await browser.newContext();
    const tab = await context.newPage();
    // The rewritten document points at absolute proxy paths; serve them from
    // the fixture origin so the proxy branch answers.
    await tab.route("**/api/**", route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/resource") {
        route.fulfill({
          status: 200,
          contentType: "text/javascript; charset=utf-8",
          body: "window.__scriptSrc = document.currentScript && document.currentScript.src;"
        });
        return;
      }
      route.fulfill({ status: 404, body: "" });
    });
    await tab.goto(`${origin}/`, { waitUntil: "load" });
    await tab.waitForFunction(() => window.__scriptSrc, null, { timeout: 5000 });
    const seen = await tab.evaluate(() => window.__scriptSrc);
    assert.equal(seen, SCRIPT, "the loader must see the CDN URL it was loaded from, not the proxy URL");
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
