"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

for (const name of ["AI_API_KEY", "AI_API_BASE_URL", "OPENAI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY", "MONGODB_URI"]) delete process.env[name];
const browserRoot = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-poxel-chromium-"));
fs.mkdirSync(path.join(browserRoot, "chromium-installed-fixture"));
process.env.PLAYWRIGHT_BROWSERS_PATH = browserRoot;
process.env.BROWSER_ENABLED = "true";
process.env.VEYRA_CHROMIUM_ENABLED = "true";
process.env.YT_FAST_PROXY_ONLY = "false";

const { app, CFG } = require("../src/server");

(async () => {
  assert.equal(CFG.browserEnabled, true, "an explicitly enabled browser image with Chromium must expose the browser lane");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const base = `http://127.0.0.1:${server.address().port}`;
  app.locals.veyraProxyFetchBuffer = async () => ({
    ok: true,
    status: 403,
    contentType: "text/html; charset=utf-8",
    serverHeader: "cloudflare",
    cfRay: "poxel-fixture",
    finalUrl: "https://poxel.io/",
    body: Buffer.from("<!doctype html><title>Just a moment...</title><body>Checking your browser</body>", "utf8")
  });
  try {
    const response = await fetch(`${base}/api/browser/capability`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://poxel.io/" })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.cloudflareChallenge, true);
    assert.equal(result.forceBrowser, true);
    assert.equal(result.mode, "BROWSER_ENGINE");
  } finally {
    app.locals.veyraProxyFetchBuffer = null;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(browserRoot, { recursive: true, force: true });
  }
  console.log("Poxel browser capability regression passed");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
