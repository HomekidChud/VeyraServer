"use strict";

/**
 * Veyra Relay (device egress) — the server half of fetching a refused site
 * from the visitor's own connection. These checks stay offline: they drive the
 * pairing, the long poll, and the answer path directly.
 */

const assert = require("node:assert/strict");
const { DeviceEgress, normalizeRelayCode, relayTargetAllowed, sanitizeResponseHeaders } = require("../src/network/device-egress");

const CODE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

(async () => {
  assert.equal(normalizeRelayCode(CODE), CODE, "a session-shaped code pairs");
  assert.equal(normalizeRelayCode("short"), "", "a short code is rejected");
  assert.equal(normalizeRelayCode("bad code with spaces"), "", "a code with spaces is rejected");

  assert.equal(relayTargetAllowed("https://example.com/"), true, "public HTTPS is allowed");
  assert.equal(relayTargetAllowed("http://127.0.0.1/"), false, "loopback is refused");
  assert.equal(relayTargetAllowed("http://192.168.1.1/"), false, "a LAN address is refused");
  assert.equal(relayTargetAllowed("http://169.254.169.254/latest/meta-data"), false, "link-local metadata is refused");
  assert.equal(relayTargetAllowed("file:///etc/passwd"), false, "non-HTTP is refused");
  assert.equal(relayTargetAllowed("https://router.local/"), false, "mDNS names are refused");

  const headers = sanitizeResponseHeaders({
    "content-type": "text/html",
    "content-encoding": "gzip",
    "content-length": "999999",
    "bad header": "x",
    "set-cookie": "a=1"
  });
  assert.equal(headers["content-type"], "text/html", "content type survives");
  assert.equal(headers["content-encoding"], undefined, "the proxy owns body encoding");
  assert.equal(headers["content-length"], undefined, "the proxy owns body length");
  assert.equal(headers["bad header"], undefined, "malformed header names are dropped");

  // Pairing lifecycle: a relay is only usable while it keeps polling.
  let now = 1_000;
  const relay = new DeviceEgress({ timeoutMs: 400, staleMs: 5_000, now: () => now });
  assert.equal(relay.connected(CODE), false, "an unknown code is not connected");
  assert.equal(relay.status(CODE).connected, false);

  const poll = relay.poll(CODE, 1_000);
  assert.equal(relay.connected(CODE), true, "polling marks the relay present");
  const waiting = relay.fetch("https://example.com/", { headers: { accept: "text/html" } }, CODE);
  const job = await poll;
  assert.ok(job && job.id, "the relay receives a job");
  assert.equal(job.url, "https://example.com/", "the job carries the target");
  assert.equal(job.headers["accept-encoding"], "identity", "the relay is asked for a decoded body");
  assert.equal(job.headers.host, undefined, "host is left to the relay's own connection");

  relay.complete(CODE, job.id, { status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<h1>ok</h1>").toString("base64") });
  const response = await waiting;
  assert.equal(response.status, 200, "the answer becomes a real response");
  assert.equal(response.headers.get("content-type"), "text/html", "upstream headers survive");
  assert.equal(await response.text(), "<h1>ok</h1>", "the body round trips");

  // A refusal from the relay is an error, never a fake success.
  const failing = relay.fetch("https://example.com/refused", {}, CODE);
  const refusedJob = await relay.poll(CODE, 1_000);
  relay.complete(CODE, refusedJob.id, { error: "getaddrinfo ENOTFOUND", errorCode: "DEVICE_RELAY_ERROR" });
  await assert.rejects(failing, error => error.code === "DEVICE_RELAY_ERROR", "relay failures surface as errors");

  // Private targets never reach the relay at all.
  await assert.rejects(
    relay.fetch("http://192.168.0.10/admin", {}, CODE),
    error => error.code === "DEVICE_TARGET_REFUSED",
    "a LAN address is refused before a job is queued"
  );

  // A relay that stops polling stops being trusted.
  now += 6_000;
  assert.equal(relay.connected(CODE), false, "a stale relay is treated as offline");
  await assert.rejects(
    relay.fetch("https://example.com/", {}, CODE),
    error => error.code === "DEVICE_RELAY_OFFLINE",
    "fetching without a live relay fails clearly"
  );

  // Host memory: only after a refusal, and only for a while.
  relay.markHost("sid-1", "krunker.io");
  assert.equal(relay.hostMarked("sid-1", "krunker.io"), true, "a refused host is remembered");
  assert.equal(relay.hostMarked("sid-2", "krunker.io"), false, "host memory is per session");
  now += 31 * 60_000;
  assert.equal(relay.hostMarked("sid-1", "krunker.io"), false, "host memory expires");

  // The relay code names the session it answers for, which is what lets the
  // server decide whether that session's plan includes relay.
  relay.pairSession("session-abc", CODE);
  assert.equal(relay.codeForSession("session-abc"), CODE, "a paired session reports its relay code");
  assert.equal(relay.sessionForCode(CODE), "session-abc", "a paired code resolves back to its session");
  const unpaired = "ffffffffffffffffffffffffffffffff";
  assert.equal(relay.sessionForCode(unpaired), unpaired, "an unpaired code is its own session id");


  // Duplicate requests are one job, not three: a page that repeats a script tag
  // or retries a chunk should not make the visitor's machine fetch it again.
  let clock = 5_000;
  const dedupe = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const firstPoll = dedupe.poll("dupdupdupdupdupdup", 1_000);
  const a = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const b = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const c = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const jobA = await firstPoll;
  assert.ok(jobA && jobA.id, "the first duplicate gets a job");
  assert.equal(dedupe.status("dupdupdupdupdupdup").queued, 0, "the duplicates share it instead of queueing");
  dedupe.complete("dupdupdupdupdupdup", jobA.id, {
    status: 200, headers: { "content-type": "application/javascript", "cache-control": "public, max-age=120" },
    bodyB64: Buffer.from("console.log(1)").toString("base64")
  });
  const bodies = await Promise.all((await Promise.all([a, b, c])).map(response => response.text()));
  assert.deepEqual(bodies, ["console.log(1)", "console.log(1)", "console.log(1)"], "every caller gets the answer");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.coalesced, 2, "the extra callers were coalesced");

  // The same GET again is served from the relay cache, so a reload costs the
  // visitor's connection nothing.
  const cached = await dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  assert.equal(await cached.text(), "console.log(1)", "the cached body is intact");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.reused, 1, "the repeat was reused");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.jobs, 1, "no second relay job was made");
  assert.equal(await dedupe.poll("dupdupdupdupdupdup", 1_000), null, "nothing was queued for the repeat");

  // A different session never sees that entry.
  const other = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const otherPoll = other.poll("othersession1234567", 1_000);
  const otherFetch = other.fetch("https://example.com/app.js", {}, "othersession1234567");
  const otherJob = await otherPoll;
  assert.ok(otherJob, "another session fetches the file itself");
  other.complete("othersession1234567", otherJob.id, {
    status: 200, headers: { "content-type": "application/javascript" }, bodyB64: Buffer.from("x").toString("base64")
  });
  assert.equal(await (await otherFetch).text(), "x", "the second session gets its own answer");

  // no-store is respected, and so is an expired entry.
  const privateRelay = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const p1 = privateRelay.poll("privatesession12345", 1_000);
  const f1 = privateRelay.fetch("https://example.com/secret.json", {}, "privatesession12345");
  const j1 = await p1;
  privateRelay.complete("privatesession12345", j1.id, {
    status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await f1;
  assert.equal(privateRelay.status("privatesession12345").cachedResponses, 0, "no-store answers are not kept");
  const p2 = privateRelay.poll("privatesession12345", 1_000);
  const f2 = privateRelay.fetch("https://example.com/secret.json", {}, "privatesession12345");
  const j2 = await p2;
  assert.ok(j2, "a no-store URL is fetched again");
  privateRelay.complete("privatesession12345", j2.id, {
    status: 200, headers: { "content-type": "application/json" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await f2;

  // A cached miss does not hammer the relay on every retry.
  const missing = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const m1 = missing.poll("missingsession12345", 1_000);
  const mf1 = missing.fetch("https://example.com/31805.js", {}, "missingsession12345");
  const mj1 = await m1;
  missing.complete("missingsession12345", mj1.id, {
    status: 404, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("not found").toString("base64")
  });
  assert.equal((await mf1).status, 404, "the miss is passed through");
  const again = await missing.fetch("https://example.com/31805.js", {}, "missingsession12345");
  assert.equal(again.status, 404, "a repeated miss is answered from memory");
  assert.equal(missing.status("missingsession12345").metrics.jobs, 1, "a repeated miss makes no new job");
  clock += 31_000;
  const m2 = missing.poll("missingsession12345", 1_000);
  assert.ok(m2, "after the short window the miss is tried again");

  // A relay code carrying two live sessions is shared between people, so
  // nothing may be reused through it — not even a plain GET that repeats.
  const shared = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  shared.pairSession("alicesession1234", "sharedrelay123456");
  shared.pairSession("bobsession123456", "sharedrelay123456");
  assert.equal(shared.codeShared("sharedrelay123456"), true, "two sessions mean a shared relay");
  assert.equal(shared.codeShared("sharedrelay123456", sid => sid === "alicesession1234"), false, "one live session is not shared");
  const s1 = shared.poll("sharedrelay123456", 1_000);
  const sf1 = shared.fetch("https://example.com/shared.json", {}, "sharedrelay123456");
  const sj1 = await s1;
  shared.complete("sharedrelay123456", sj1.id, {
    status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=300" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await sf1;
  assert.equal(shared.status("sharedrelay123456").cachedResponses, 0, "a shared relay keeps no responses");
  const s2 = shared.poll("sharedrelay123456", 1_000);
  const sf2 = shared.fetch("https://example.com/shared.json", {}, "sharedrelay123456");
  assert.ok(await s2, "a shared relay fetches the same URL again");
  shared.complete("sharedrelay123456", sj1.id, { status: 200, headers: {}, bodyB64: "" });
  await sf2.catch(() => {});
  assert.equal(shared.status("sharedrelay123456").metrics.reused, 0, "no reuse while shared");

  // Bindings for sessions that are gone are pruned, so an ended session does
  // not look like a second person forever.
  shared.pruneSessions(sid => sid === "alicesession1234");
  assert.equal(shared.codeShared("sharedrelay123456"), false, "a stale binding no longer counts");

  console.log("VeyraServer device egress checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
