"use strict";

// A session with a relay attached must not end on its own. It used to end on
// the idle/hard TTL (with a tunnel-only relay that never polls, nothing ever
// refreshed the hold), which visitors read as "the relay disconnected when my
// session ended". The plan's time limit goes with it: the work is running on
// the visitor's own computer, so the minutes are not being spent — the session
// is unlimited while the relay is held, and the limit returns when it stops.
const assert = require("node:assert/strict");
const http = require("node:http");
const { WebSocket } = require("ws");
const { SessionManager } = require("../src/core/session-manager");
const { DeviceEgress } = require("../src/network/device-egress");
const { RelayTunnel } = require("../src/network/relay-tunnel");

(async () => {
  // --- session manager: the time limit is skipped while a relay is held.
  let now = 1_000_000;
  const manager = new SessionManager({
    timeLimitMs: 60_000,
    idleTtlMs: 60_000,
    hardTtlMs: 60_000,
    relayHoldMs: 120_000,
    now: () => now,
    sweepMs: 0
  });

  const plain = manager.create("plain-session", {});
  const relayed = manager.create("relayed-session", {});
  plain.userId = "user-a";
  relayed.userId = "user-a";
  assert.equal(manager.markRelay("relayed-session"), true, "the relay hold is recorded");
  now += 90_000;

  assert.equal(manager.checkLimit("plain-session"), true, "a session without a relay still hits its limit");
  assert.equal(manager.checkLimit("relayed-session"), false, "a relayed session is past its plan minutes and still runs");
  assert.equal(manager.has("relayed-session"), true, "and is still there");
  assert.equal(manager.remainingMs(manager.peek("relayed-session")), null, "with nothing left to count down");
  assert.equal(manager.expiresAt(manager.peek("relayed-session")), null, "and no expiry to report");

  // Idle TTL, not the plan limit: a relayed session is never idle-expired.
  const idleManager = new SessionManager({ timeLimitMs: 0, idleTtlMs: 60_000, hardTtlMs: 60_000, relayHoldMs: 120_000, now: () => now, sweepMs: 0 });
  idleManager.create("held-idle", {});
  idleManager.markRelay("held-idle");
  now += 90_000;
  assert.equal(idleManager.checkLimit("held-idle"), false, "a relayed session is not idle-expired");
  assert.equal(idleManager.has("held-idle"), true, "and it is still there");
  await idleManager.sweep();
  assert.equal(idleManager.has("held-idle"), true, "the sweeper leaves a relayed session alone too");
  idleManager.stop();

  // Once the relay stops answering the hold lapses and normal expiry resumes.
  now += 5 * 60_000;
  assert.equal(idleManager.checkLimit("held-idle"), true, "once the relay stops, the idle TTL applies again");

  // --- tunnel: every frame proves the relay is alive and re-holds sessions.
  const deviceEgress = new DeviceEgress({ timeoutMs: 5_000, staleMs: 60_000 });
  const seen = [];
  const tunnel = new RelayTunnel({
    deviceEgress,
    authorize: async () => ({ ok: true, code: "holdtunnel123456" }),
    onSeen: code => seen.push(code)
  });
  const server = http.createServer((req, res) => res.end("ok"));
  assert.ok(tunnel.attach(server), "the tunnel attaches");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/device-relay?code=holdtunnel123456&caps=render&script=abc123def456`, {
    headers: { "x-veyra-relay-secret": "s".repeat(32) }
  });
  await new Promise((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(seen.length >= 1, "connecting the tunnel marks the relay as seen");
  assert.equal(deviceEgress.status("holdtunnel123456").script, "abc123def456", "the tunnel reports the build it is running");
  assert.equal(deviceEgress.status("holdtunnel123456").tunnel, true, "and is known to be connected");

  const before = seen.length;
  socket.send(JSON.stringify({ type: "ping" }));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(seen.length > before, "a ping keeps the hold fresh without any browsing");

  socket.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  server.close();
  manager.stop();
  console.log("relay-holds-session.test.js passed");
  process.exit(0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
