"use strict";
// Regression: HLS/DASH children must carry the page as their referer.
//
// rewriteMediaManifest() used the manifest URL as the referer for every child
// playlist and segment. CDNs with hotlink protection (phncdn among them) 404 a
// segment whose Referer is the manifest host, so a video played its ad, skipped
// it, and then never loaded the main stream. Children now keep the embedding
// page's URL, while relative URIs still resolve against the manifest.
const assert = require("node:assert/strict");
const { rewriteMediaManifest } = require("../src/server");

const page = "https://www.pornhub.com/view_video.php?viewkey=694b0c31206f6";
const base = "https://ev-h.phncdn.com/hls/c1/videos/202512/23/33628265/1080P.mp4/master.m3u8?hash=abc";
const sid = "abc123";

const master = [
  "#EXTM3U",
  "#EXT-X-STREAM-INF:BANDWIDTH=2848572,RESOLUTION=1920x1080",
  "1080P.mp4/index-v1-a1.m3u8?hash=abc",
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin?hash=abc"',
  ""
].join("\n");

const out = rewriteMediaManifest(master, base, sid, page);
const fromPage = `from=${encodeURIComponent(page)}`;
const fromManifest = `from=${encodeURIComponent(base)}`;

assert.ok(out.includes(fromPage), "child URIs carry the page as referer");
assert.ok(!out.includes(fromManifest), "the manifest itself is never the referer");
assert.ok(out.includes("/api/resource?url=https%3A%2F%2Fev-h.phncdn.com%2Fhls%2Fc1%2Fvideos%2F202512%2F23%2F33628265%2F1080P.mp4%2F1080P.mp4%2Findex-v1-a1.m3u8%3Fhash%3Dabc"), "relative URIs still resolve against the manifest");
assert.ok(out.includes(`sid=${sid}`), "the session id is preserved");
assert.ok(out.includes('URI="/api/resource?url='), "EXT-X-KEY URIs are rewritten too");

// Without a page referer the previous behaviour is kept.
const fallback = rewriteMediaManifest(master, base, sid);
assert.ok(fallback.includes(fromManifest), "no page referer falls back to the manifest base");

// An unusable referer is ignored rather than emitted.
const bogus = rewriteMediaManifest(master, base, sid, "javascript:alert(1)");
assert.ok(!bogus.includes("javascript"), "non-http referers are dropped");
assert.ok(bogus.includes(fromManifest), "and the manifest base is used instead");

console.log("media-manifest-referer: ok");
