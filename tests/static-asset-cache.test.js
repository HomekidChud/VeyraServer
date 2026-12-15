"use strict";
// Regression: how long a proxied static asset may stay in the browser.
//
// Every proxied asset used to leave with "private, max-age=600" whatever the
// site asked for, so a site whose build output is versioned and marked
// immutable (a year, by convention) was refetched through the proxy — and, for
// a relay-only session, back across the visitor's own uplink — every ten
// minutes. The proxy now keeps the site's own lifetime, capped, and only for
// responses that are already eligible for browser caching (no cookies, no
// auth, not marked private upstream).
const assert = require("node:assert/strict");

(async () => {
  const { staticAssetMaxAge } = require("../src/server");

  // --- the site's own lifetime is honoured, within the caps ----------------
  assert.equal(staticAssetMaxAge("public, max-age=31536000, immutable"), 86400, "immutable build output is kept for the day, not the year");
  assert.equal(staticAssetMaxAge("max-age=1800"), 1800, "a shorter lifetime the site asked for is kept as-is");
  assert.equal(staticAssetMaxAge("public, max-age=999999"), 3600, "a long lifetime without immutable is capped at an hour");
  assert.equal(staticAssetMaxAge("max-age=1"), 1, "a one-second lifetime is still respected");

  // --- no usable instruction means no change to the old default -----------
  assert.equal(staticAssetMaxAge(""), 0, "a response with no cache headers keeps the old ten minutes");
  assert.equal(staticAssetMaxAge(null), 0, "a missing header is not a cache instruction");
  assert.equal(staticAssetMaxAge("no-store"), 0, "no-store never becomes a lifetime");
  assert.equal(staticAssetMaxAge("no-cache"), 0, "no-cache never becomes a lifetime");
  assert.equal(staticAssetMaxAge("public"), 0, "public alone says nothing about how long");
  assert.equal(staticAssetMaxAge("max-age=0"), 0, "zero is not a lifetime");

  // --- other directives in the header do not confuse the parse ------------
  assert.equal(staticAssetMaxAge("public, s-maxage=600, max-age=1200"), 1200, "s-maxage is not mistaken for max-age");
  assert.equal(staticAssetMaxAge("must-revalidate, max-age=600"), 600, "other directives are ignored");
  assert.equal(staticAssetMaxAge("MAX-AGE=600"), 600, "the header is matched whatever its case");
  assert.equal(staticAssetMaxAge("max-age=abc"), 0, "a non-numeric lifetime is not a lifetime");

  console.log("static asset caching: ok");
})().catch(err => { console.error(err); process.exit(1); });
