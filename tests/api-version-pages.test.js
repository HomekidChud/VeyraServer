"use strict";
// Each browsing API version must be openable in a browser: the root renders a
// landing card naming the version, and /doc renders that version's
// documentation. These pages are the only human-facing part of the versioned
// surface, so they must not shadow the JSON API behind them (v2/venues, v1).
const assert = require("node:assert/strict");

process.env.VEYRA_DEV_CONFIG_API = "false";
const { app } = require("../src/server");

(async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    for (const version of [1, 2, 3, 4]) {
      for (const suffix of ["/", ""]) {
        const res = await fetch(`${base}/api/v${version}${suffix}`);
        assert.equal(res.status, 200, `v${version}${suffix} renders`);
        assert.match(res.headers.get("content-type"), /text\/html/);
        const html = await res.text();
        assert.match(html, new RegExp(`V${version} API`), `v${version} names itself in the title`);
        assert.match(html, new RegExp(`href="/api/v${version}/doc"`), `v${version} links to its docs`);
        assert.match(html, new RegExp(`/api/v${version}/?`), `v${version} shows its base path`);
        // No inline script: the page is static, so the CSP can stay strict.
        assert.equal(/<script/i.test(html), false, "landing page carries no script");
        assert.match(res.headers.get("content-security-policy") || "", /default-src 'none'/);
      }

      const doc = await fetch(`${base}/api/v${version}/doc`);
      assert.equal(doc.status, 200, `v${version} docs render`);
      const docHtml = await doc.text();
      assert.match(docHtml, new RegExp(`V${version} API documentation`));
      assert.match(docHtml, /Authentication/);
      assert.match(docHtml, /SESSION_SECRET_REQUIRED/);
      assert.match(docHtml, new RegExp(`/api/v${version}/?`));
    }

    // The v3 docs describe the signature scheme, the v4 docs the capability scopes.
    const v3 = await (await fetch(`${base}/api/v3/doc`)).text();
    assert.match(v3, /x-veyra-signature/);
    assert.match(v3, /SIGNATURE_REPLAYED/);
    const v4 = await (await fetch(`${base}/api/v4/doc`)).text();
    assert.match(v4, /x-veyra-capability/);
    assert.match(v4, /capability|CAPABILITY/);

    // Unknown versions still fail as JSON, not as a page.
    const unknown = await fetch(`${base}/api/v9/`);
    assert.equal(unknown.status, 404);
    assert.match(unknown.headers.get("content-type"), /application\/json/);

    // The landing routes must not swallow real API routes that share the prefix.
    const venues = await fetch(`${base}/api/v2/venues/search?q=test`);
    assert.notEqual(venues.headers.get("content-type"), "text/html; charset=utf-8");
    const v1 = await fetch(`${base}/api/v1/models`);
    assert.match(v1.headers.get("content-type") || "", /application\/json/);

    // /api/versions advertises where each version lives.
    const versions = await (await fetch(`${base}/api/versions`)).json();
    assert.equal(versions.current, 2);
    for (const entry of versions.versions) {
      assert.equal(entry.landing, `/api/v${entry.version}/`);
      assert.equal(entry.docs, `/api/v${entry.version}/doc`);
    }

    console.log("api-version-pages: ok");
  } finally {
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
