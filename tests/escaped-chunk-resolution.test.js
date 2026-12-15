"use strict";
// Regression: relative chunk imports from a proxied page.
//
// A page that imports a bundle by a relative path ("chunk~abc.js") makes the
// browser request that path from Veyra's own origin. The proxy works out which
// site directory the chunk really lives in by probing directories it saw the
// page load scripts from. Two defects made those requests fail in the browser:
//
// 1. Same-origin directories were sorted first and the candidate list was cut
//    to six, so on a site that loads several of its own scripts the CDN that
//    actually hosts the chunks (Steam's store.fastly.steamstatic.com, GitHub's
//    github.githubassets.com) was never probed. Steam's store page produced 14
//    failed chunk requests because of this.
// 2. Only the status was checked, so a site that answers an unknown path with
//    its home page (200 text/html) "succeeded" and a document was handed back
//    as JavaScript.
const assert = require("node:assert/strict");

(async () => {
  const { rankScriptDirs, chunkContentTypeMatches } = require("../src/server");

  // --- rankScriptDirs ------------------------------------------------------
  const pageOrigin = "https://store.steampowered.com";
  const sameOrigin = [
    "https://store.steampowered.com/public/javascript/",
    "https://store.steampowered.com/public/shared/javascript/",
    "https://store.steampowered.com/public/javascript/applications/",
    "https://store.steampowered.com/public/css/",
    "https://store.steampowered.com/sale/",
    "https://store.steampowered.com/login/",
  ];
  const cdn = "https://store.fastly.steamstatic.com/public/javascript/applications/store/";
  const ranked = rankScriptDirs([...sameOrigin, cdn], pageOrigin);

  assert.ok(ranked.includes(cdn), "a CDN directory is never crowded out by same-origin directories");
  const window8 = ranked.slice(0, 8);
  assert.ok(window8.includes(cdn), "the CDN directory is inside the probed window");
  assert.equal(ranked[0], sameOrigin[0], "the page's own origin is still tried first");
  assert.equal(new Set(ranked).size, ranked.length, "ranking does not duplicate directories");

  // A CDN seen for another session still gets a slot, after the page origin.
  const otherSessionCdn = "https://cdn.example.net/assets/";
  const mixed = rankScriptDirs([...sameOrigin, cdn, otherSessionCdn], pageOrigin);
  assert.ok(mixed.slice(0, 8).includes(cdn), "cross-origin directories fill the reserved slots");
  assert.ok(mixed.slice(0, 8).includes(otherSessionCdn), "more than one cross-origin directory is probed");

  // --- chunkContentTypeMatches --------------------------------------------
  assert.equal(chunkContentTypeMatches("chunk~1.js", "text/javascript;charset=UTF-8"), true, "JavaScript is accepted for a .js chunk");
  assert.equal(chunkContentTypeMatches("chunk~1.js?v=2", "application/javascript"), true, "a versioned .js query still matches");
  assert.equal(chunkContentTypeMatches("chunk~1.js", "text/html; charset=UTF-8"), false, "a home page is not served as a script");
  assert.equal(chunkContentTypeMatches("chunk~1.mjs", "text/html"), false, "a home page is not served as a module");
  assert.equal(chunkContentTypeMatches("chunk~1.css", "text/css"), true, "CSS is accepted for a .css chunk");
  assert.equal(chunkContentTypeMatches("chunk~1.css", "text/html"), false, "a home page is not served as CSS");
  assert.equal(chunkContentTypeMatches("asset.wasm", "text/html"), true, "unclassified extensions keep the status-only rule");
  assert.equal(chunkContentTypeMatches("chunk~1.js", ""), true, "a missing content type is not treated as a mismatch");

  console.log("escaped chunk resolution: ok");
})().catch(err => { console.error(err); process.exit(1); });
