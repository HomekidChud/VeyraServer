"use strict";

const assert = require("node:assert/strict");
const { BrowserEngine } = require("../src/browser/browser-engine");

function makeSession(currentUrl) {
  const page = {
    goto: async () => { throw new Error("Timeout 30000ms exceeded."); },
    url: () => currentUrl,
    waitForLoadState: async () => {},
    title: async () => "Just a moment...",
    evaluate: async () => null,
  };
  return {
    id: "session-test", tabId: "tab-test", jobId: "", page, context: {},
    createdAt: Date.now(), lastUsed: Date.now(), canonicalUrl: currentUrl,
    title: "", status: "LOADING", error: "", verification: null,
    vpnProfileId: null, proxySessionId: "", navigationActive: true,
    console: [], network: [], downloads: [], pages: new Set([page]),
    screenshot: null, screenshotAt: 0,
  };
}

(async () => {
  const engine = new BrowserEngine({ browserNavigationTimeoutMs: 30000, browserPageTimeoutMs: 100 }, async () => {});
  engine.capture = async () => {};
  engine.detectVerification = async () => ({ type: "security-verification", provider: "cloudflare" });

  const target = "https://poxel.io/";
  const reached = makeSession(target);
  const result = await engine.navigateSession(reached, target, { fast: true });
  assert.equal(result.status, "VERIFICATION_REQUIRED", "a partial Cloudflare page must remain available for user verification");
  assert.equal(result.error, "", "a navigation timeout after reaching the target must not poison the session");
  assert.match(result.console.at(-1)?.message || "", /keeping the partial page available/);

  const stale = makeSession("https://example.com/");
  await assert.rejects(engine.navigateSession(stale, target), error => error.code === "BROWSER_NAVIGATION_TIMEOUT");
  assert.equal(stale.status, "ERROR", "an unrelated page timeout must still be reported as an error");

  console.log("Browser navigation timeout regression checks passed");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
