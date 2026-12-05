"use strict";
// Regression: signed HLS playlists that the CDN refuses (phncdn's hv-h answers
// 410 to a request whose signature and Referer are both correct) are re-issued
// from a fresh render of the embedding page. harvestMediaCandidates() is what
// finds the replacement signature: it may only ever return a playlist that
// points at the same media path, with a different query string.
const assert = require("node:assert/strict");
const { harvestMediaCandidates } = require("../src/server");

const hv = "https://hv-h.phncdn.com/hls/c6251/videos/202512/23/33628265/1080P_4000K_33628265.mp4/master.m3u8?h=abc%3D&e=1796476003&f=1";
const ev = "https://ev-h.phncdn.com/hls/c6251/videos/202512/23/33628265/1080P_4000K_33628265.mp4/master.m3u8?validfrom=1796468126&validto=1796475326&ipa=1&hash=xyz%3D";
const other = "https://ev-h.phncdn.com/hls/c6251/videos/202512/23/33628265/720P_4000K_33628265.mp4/master.m3u8?hash=720";

// The page embeds the URL JSON-escaped, exactly like flashvars does.
const esc = (u) => u.replace(/\//g, "\\/");
const page = [
  '<script>flashvars_1 = {"mediaDefinitions":[',
  `{"format":"hls","videoUrl":"${esc(hv)}"},`,
  `{"format":"hls","videoUrl":"${esc(ev)}"},`,
  `{"format":"hls","videoUrl":"${esc(other)}"},`,
  `{"format":"hls","videoUrl":"${esc("https://ev-h.phncdn.com/hls/c6251/videos/202512/23/33628265/1080P_4000K_33628265.mp4/seg-1-v1-a1.ts?hash=xyz")}"}`,
  "]};</script>"
].join("\n");

const found = harvestMediaCandidates(page, hv);
assert.deepEqual(found, [ev], "only the same media path with a new signature is returned");

// The URL that failed is never offered back, even if it appears again.
assert.equal(harvestMediaCandidates(page, ev).includes(ev), false, "the failing URL is skipped");
assert.equal(harvestMediaCandidates(page, hv).some((u) => u.includes("720P")), false, "other qualities are ignored");

// A different video (same shape, different path) must never be substituted.
const alien = "https://hv-h.phncdn.com/hls/c6251/videos/202401/01/11111111/1080P_4000K_11111111.mp4/master.m3u8?h=zzz";
assert.deepEqual(harvestMediaCandidates(page, alien), [], "no cross-video substitution");

// Escaped and unescaped forms, HTML entities, and repeated entries collapse.
const mixed = `<a href="${hv}">x</a> ${hv} ${ev.replace("&", "&amp;")}`;
assert.deepEqual(harvestMediaCandidates(mixed, hv), [ev.replace("&", "&")], "duplicates collapse and entities decode");

// Nothing to harvest, or a nonsense target, stays empty instead of throwing.
assert.deepEqual(harvestMediaCandidates("<html></html>", hv), []);
assert.deepEqual(harvestMediaCandidates(page, "not a url"), []);

console.log("media-token-refresh: ok");
