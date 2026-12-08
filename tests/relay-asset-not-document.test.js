"use strict";

/**
 * An asset behind a challenge is an asset, not a page.
 *
 * Every challenge answer is an HTML document, whatever was asked for. The relay
 * decided "is this a document?" by looking at what came back, so a request for
 * poxel.io's 25 MB engine was classified as a page: it went to the document
 * solver, which opened the interstitium at the wasm's own URL, waited 25 s,
 * printed `! poxel.io still shows "a challenge" in this browser`, and handed the
 * 5 kB challenge page back as the engine. The loader gave up and the relay
 * looked broken from the outside.
 *
 * Classification now happens before the answer: the Accept header the page's
 * loader sent, then Sec-Fetch-Dest, then the file's own extension.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const { wantsDocumentRequest } = require("../relay/veyra-relay.js");

const at = href => new URL(href);

// ---------- a wasm, a loader and a data archive are subresources -------------
assert.equal(
  wantsDocumentRequest(at("https://poxel.io/Build/7b5857b1a64eeb70ab44cda3e69b747b.wasm.br"), { accept: "*/*", "sec-fetch-dest": "empty" }),
  false,
  "a wasm request is a subresource even when the site answers it with a challenge page"
);
assert.equal(
  wantsDocumentRequest(at("https://poxel.io/Build/aef70f7345918ab38ed3a8e18d9ceba9.loader.js"), { "sec-fetch-dest": "script" }),
  false,
  "a loader script is a subresource"
);
assert.equal(
  wantsDocumentRequest(at("https://game.example/data/game.data"), { accept: "*/*" }),
  false,
  "an extension the browser downloads is a subresource even with no Sec-Fetch-Dest"
);
assert.equal(
  wantsDocumentRequest(at("https://game.example/Build/app.wasm"), { accept: "*/*", "sec-fetch-dest": "document" }),
  false,
  "the extension still wins over a dest a proxy guessed wrong"
);

// ---------- a page stays a page ---------------------------------------------
assert.equal(
  wantsDocumentRequest(at("https://poxel.io/"), { accept: "text/html,application/xhtml+xml,*/*" }),
  true,
  "a navigation asking for html is a document"
);
assert.equal(
  wantsDocumentRequest(at("https://poxel.io/play"), { accept: "*/*", "sec-fetch-dest": "document" }),
  true,
  "a path with no extension and a document dest is a page"
);
assert.equal(
  wantsDocumentRequest(at("https://example.com/article?id=2"), {}),
  true,
  "a request that says nothing at all is still treated as a page"
);
assert.equal(
  wantsDocumentRequest(at("https://api.example.com/v1/items"), { accept: "application/json" }),
  false,
  "a json call is not a page for the solver to sit on"
);

// ---------- and the response is no longer the signal ------------------------
assert.match(source, /const wantsDocument = wantsDocumentRequest\(target, requestHeaders\);/, "the job classifies before it fetches");
assert.doesNotMatch(
  source,
  /const wantsDocument = [^;]*content-type/,
  "the response's content type never decides whether a request was a document"
);

process.stdout.write("relay-asset-not-document: a wasm request is lifted, not solved as a page\n");
