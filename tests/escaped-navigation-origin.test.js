"use strict";
// Regression: escaped-path navigations must redirect on the API origin.
//
// requestOrigin() used CFG.frontendUrl (the browser app on Pages) as its
// fallback, so any site that keeps its own paths (pornhub video pages, MSN
// games, shop carts) was redirected to
//   https://<app>/view_video.php?...&__veyra_url=...
// which 404s on Pages and leaves the tab showing Veyra's landing page while the
// address bar claims the target site.
const assert = require("node:assert/strict");

(async () => {
  const { requestOrigin, CFG } = require("../src/server");

  const fakeReq = ({ host = "", proto = "https", forwarded = "" } = {}) => ({
    protocol: "http",
    get: name => ({
      host,
      "x-forwarded-proto": forwarded || proto
    })[String(name).toLowerCase()]
  });

  const frontendHost = new URL(CFG.frontendUrl).host;
  const previousRender = process.env.RENDER_EXTERNAL_URL;

  // A request served on the API host must answer on that host, never the
  // frontend app's origin.
  const apiHost = "veyraserver-xscy.onrender.com";
  const origin = requestOrigin(fakeReq({ host: apiHost }));
  assert.equal(origin, `https://${apiHost}`, "the API host is its own redirect origin");
  assert.ok(!origin.includes(frontendHost), "the frontend origin is never used for proxy redirects");

  // Local development keeps its own port.
  assert.equal(requestOrigin(fakeReq({ host: "localhost:4415", forwarded: "http" })), "http://localhost:4415", "loopback keeps its port");
  assert.equal(requestOrigin(fakeReq({ host: "127.0.0.1:5000", forwarded: "http" })), "http://127.0.0.1:5000", "loopback ip keeps its port");

  // The deployment's own API origin (RENDER_EXTERNAL_URL on Render) is a known
  // alias, and a request that arrives on the frontend host is still answered
  // from the API rather than redirected into the app.
  process.env.RENDER_EXTERNAL_URL = "https://api.veyra.example";
  try {
    // A Host we do not know is never reflected into Location (open redirect);
    // the canonical API origin answers instead.
    assert.equal(requestOrigin(fakeReq({ host: "internal-lb:3000" })), "https://api.veyra.example", "an unrecognised host resolves to the canonical API origin");
    assert.equal(requestOrigin(fakeReq({ host: "api.veyra.example" })), "https://api.veyra.example", "a configured alias resolves to its canonical origin");
    // X-Forwarded-Proto must not smuggle a scheme into Location.
    const smuggled = requestOrigin(fakeReq({ host: "api.veyra.example", forwarded: "https://evil.example" }));
    assert.equal(smuggled, "https://api.veyra.example", "a bogus forwarded proto falls back to https");
    assert.ok(!smuggled.includes("evil"), "no attacker-controlled scheme reaches the redirect");
    assert.equal(requestOrigin(fakeReq({ host: frontendHost })), "https://api.veyra.example", "a request on the frontend host redirects to the API instead");
  } finally {
    if (previousRender === undefined) delete process.env.RENDER_EXTERNAL_URL;
    else process.env.RENDER_EXTERNAL_URL = previousRender;
  }

  console.log("escaped-navigation-origin: ok");
})().catch(error => { console.error(error); process.exit(1); });
