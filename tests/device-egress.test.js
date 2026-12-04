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

  console.log("VeyraServer device egress checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
