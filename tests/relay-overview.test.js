"use strict";

/**
 * Veyra Relay overview — the live view behind veyra://relay-overview.
 *
 * The overview exists because a relay runs on somebody else's computer: the
 * only way to tell whether it is working is to show what it actually fetched.
 * These checks stay offline and drive DeviceEgress directly, then assert that
 * the server endpoint and the session preference that pins the relay exist.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DeviceEgress } = require("../src/network/device-egress");

const CODE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const OTHER = "ffffffffffffffffffffffffffffffff";

(async () => {
  let now = 1_000;
  const relay = new DeviceEgress({ timeoutMs: 2_000, staleMs: 5_000, now: () => now });

  const empty = relay.overview(CODE);
  assert.equal(empty.paired, true, "a shaped code is accepted");
  assert.equal(empty.connected, false, "nothing is connected before the first poll");
  assert.deepEqual(empty.recent, [], "no requests are invented");
  assert.equal(empty.counters.tunnel, 0);
  assert.equal(empty.counters.poll, 0);

  const poll = relay.poll(CODE, 1_000);
  assert.equal(relay.connected(CODE), true, "polling marks the relay present");

  const response = relay.fetch("https://example.com/index.html", { headers: { accept: "text/html" } }, CODE);
  const job = await poll;
  assert.ok(job && job.id, "the relay receives the job");
  relay.complete(CODE, job.id, {
    id: job.id,
    status: 200,
    statusText: "OK",
    headers: { "content-type": "text/html" },
    bodyB64: Buffer.from("<h1>hi</h1>").toString("base64")
  });
  const body = await response;
  assert.equal(await body.text(), "<h1>hi</h1>", "the answered body still reaches the caller");

  const view = relay.overview(CODE);
  assert.equal(view.connected, true, "the overview reports the live connection");
  assert.equal(view.recent.length, 1, "the finished request is recorded");
  const entry = view.recent[0];
  assert.equal(entry.host, "example.com", "the host is named");
  assert.equal(entry.path, "/index.html", "the path is named");
  assert.equal(entry.status, 200, "the status is recorded");
  assert.ok(entry.bytes > 0, "the response size is recorded");
  assert.equal(entry.via, "poll", "the transport is recorded");
  assert.equal(entry.cookie, undefined, "no header or cookie is ever recorded");
  assert.equal(entry.headers, undefined, "no header set is ever recorded");
  assert.equal(view.counters.byHost[0].host, "example.com", "counters are grouped by host");
  assert.ok(view.upMs >= 0, "uptime is reported from first contact");

  // A failed job is visible too, and never counts as a successful request.
  const failing = relay.fetch("https://blocked.example/x", {}, CODE);
  const failJob = await relay.poll(CODE, 1_000);
  relay.complete(CODE, failJob.id, { id: failJob.id, error: "refused", errorCode: "DEVICE_RELAY_ERROR" });
  await assert.rejects(failing, /refused/);
  const afterFailure = relay.overview(CODE);
  assert.equal(afterFailure.recent[0].error, "DEVICE_RELAY_ERROR", "a failure is recorded with its code");
  assert.equal(afterFailure.counters.blocked, 0, "a transport failure is not counted as a blocked page");

  // A blocked status is counted separately so a challenged site is obvious.
  const blocked = relay.fetch("https://protected.example/", {}, CODE);
  const blockedJob = await relay.poll(CODE, 1_000);
  relay.complete(CODE, blockedJob.id, {
    id: blockedJob.id, status: 403, statusText: "Forbidden", headers: { "content-type": "text/html" },
    bodyB64: Buffer.from("no").toString("base64")
  });
  await blocked;
  assert.equal(relay.overview(CODE).counters.blocked, 1, "403s are counted as blocked");

  // The overview is per relay: another code sees an empty view.
  const other = relay.overview(OTHER);
  assert.equal(other.recent.length, 0, "another relay code never sees this relay's traffic");
  assert.equal(other.connected, false);

  // Stale relays fall out of the connected state without losing their history.
  now += 10_000;
  const stale = relay.overview(CODE);
  assert.equal(stale.connected, false, "a relay that stopped polling is offline");
  assert.equal(stale.recent.length, 3, "history survives the relay going quiet");

  const source = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.match(source, /app\.get\('\/api\/relay\/overview'/, "the overview has an endpoint");
  assert.match(source, /app\.get\('\/api\/relay\/overview'[\s\S]{0,200}relayAccessFor\(req\.query\.code, req\)/, "the overview is authenticated exactly like the relay");
  assert.match(source, /if \(typeof req\.body\?\.relayOnly === "boolean"\) prefs\.relayOnly = req\.body\.relayOnly;/, "a session can pin every request to its relay");
  assert.match(source, /\["relay", "relay-chromium", "relay-both", "proxy", "browser", "auto"\]\.includes\(req\.body\.pageEngine\)/, "the page engine choice is stored with the session");

  console.log("Veyra relay overview checks passed");
})().catch(error => { console.error(error); process.exit(1); });
