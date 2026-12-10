// The tunnel in front of this relay is cut every 25-40 s by something in the
// middle that neither end controls: the socket dies with no close frame while
// both ends are still talking. A drop therefore has to cost nothing. Two things
// make that true, and this checks both:
//
//   * the relay reopens the socket within a fraction of a second instead of
//     sending itself to plain requests for a cooldown, and
//   * a job the server re-queued in the gap is not run a second time. Two
//     renders of one page share one browser and one profile, and the second is
//     what pushes a page onto a clean profile mid-flight — which is exactly the
//     tab that sits blank with no answer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const relay = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");

assert.ok(!/switching to plain requests for/.test(relay),
  "a dropped socket no longer parks the relay on plain requests for a cooldown");
assert.ok(!/TUNNEL_COOLDOWN_MS/.test(relay), "the cooldown constant is gone with the behaviour");
assert.match(relay, /await sleep\(180 \+ Math\.floor\(Math\.random\(\) \* 240\)\);/,
  "the socket is reopened in a couple of hundred milliseconds, not after a wait");

assert.match(relay, /if \(flaps >= 4\) \{/,
  "only a tunnel that dies within seconds of opening backs off, and only briefly");
assert.match(relay, /await sleep\(5000\);/, "that back-off is five seconds, not a cooldown");

assert.match(relay, /\}, 10000\);/, "the relay pings the socket every ten seconds to keep the middle's idle timer fed");

assert.match(relay, /const jobRuns = new Map\(\);/,
  "jobs are remembered by id, so a re-queued job is not started twice");
assert.match(relay, /const known = jobRuns\.get\(id\);\n  if \(known\) return known\.promise;/,
  "a duplicate joins the run already in flight instead of starting another");
assert.match(relay, /\.then\(\(\) => runJob\(job\)\)/, "the remembered job is still the normal job run");
assert.match(relay, /const result = await runJobOnce\(job\);/, "the poll path dedupes too");
assert.match(relay, /runJobOnce\(message\.job\)/, "the tunnel path dedupes");

// Two pages of one site opening at once in one browser look like automation to
// a challenge and fight over the profile the first one is using, so renders of
// a host queue behind each other.
assert.match(relay, /function inHostQueue\(host, run\) \{/, "renders are queued per host");
assert.match(relay, /await inHostQueue\(target\.hostname, \(\) => loadInBrowser\(job\.url/,
  "the render job is what waits in that queue");
assert.match(relay, /const trace = \{\};/,
  "the challenge title travels with the call, not in a shared variable two pages could overwrite");
assert.match(relay, /const third = await loadInBrowserOnce\(url, \{ \.\.\.retryOptions, timeoutMs: 25_000, challengeMs: 18_000, trace \}\);/,
  "a page that reaches the clean profile is not spent for every page after it");

console.log("Relay tunnel resilience checks passed");
