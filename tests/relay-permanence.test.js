"use strict";

/**
 * Relay permanence — the relay is a program the visitor started, not a
 * capability of a browsing session. These checks stay offline: they drive the
 * identity store, the session hold and the relay-first host policy directly.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RelayIdentities } = require("../src/network/relay-identities");
const { SessionManager } = require("../src/core/session-manager");
const { createRelayFirstPolicy } = require("../src/network/relay-first-hosts");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-"));
  const file = path.join(dir, "relay-identities.json");

  // ---- identity store -----------------------------------------------------
  const store = new RelayIdentities({ file });
  const first = store.forUser("user-1", { role: "user" });
  assert.ok(first?.code && first?.secret, "a signed-in account gets code and secret");
  assert.equal(store.forUser("user-1").code, first.code, "a second look reuses the same identity");
  assert.equal(store.forUser("user-1").secret, first.secret, "the same command can be copied again");
  assert.notEqual(store.forUser("user-2").code, first.code, "another account gets its own identity");

  assert.ok(store.verify(first.code, first.secret), "the issued secret verifies");
  assert.equal(store.verify(first.code, "x".repeat(24)), null, "a wrong secret is refused");
  assert.equal(store.verify(first.code, ""), null, "a missing secret is refused");
  assert.equal(store.verify("nope", first.secret), null, "an unknown code is refused");

  await store.writing;
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(raw).identities[0].secret, undefined, "the secret is not stored in the clear");
  assert.match(JSON.parse(raw).identities[0].sealedSecret, /^[^.]+\.[^.]+\.[^.]+$/, "the secret is sealed, not plain");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the identity file is owner-only");

  // Restart: the same command keeps working, because the sealed copy is read back.
  const reloaded = new RelayIdentities({ file });
  assert.equal(reloaded.forUser("user-1").secret, first.secret, "a restart does not invalidate the relay");
  assert.ok(reloaded.verify(first.code, first.secret), "the running relay still authenticates after a restart");

  // Revoking is the only way an identity ends.
  assert.equal(reloaded.revoke(first.code), true, "revoke succeeds");
  assert.equal(reloaded.verify(first.code, first.secret), null, "a revoked relay is refused");
  const replaced = reloaded.forUser("user-1");
  assert.notEqual(replaced.code, first.code, "revoking mints a fresh identity next time");
  assert.equal(reloaded.revoke("unknown-code-000000"), false, "revoking an unknown code reports nothing to do");

  // ---- session hold -------------------------------------------------------
  let now = 1_000_000;
  const sessions = new SessionManager({ idleTtlMs: 60_000, hardTtlMs: 120_000, now: () => now });
  const rec = sessions.create("sess-1");
  assert.ok(rec, "session created");

  // Without a relay: the idle TTL still applies.
  now += 61_000;
  assert.equal(sessions.checkLimit("sess-1"), true, "an idle session without a relay still expires");
  assert.equal(sessions.peek("sess-1"), null, "and is gone");

  // With a relay polling: the same session survives well past the idle TTL.
  const held = sessions.create("sess-2");
  assert.ok(held, "second session created");
  for (let i = 0; i < 6; i += 1) {
    now += 50_000;
    assert.equal(sessions.markRelay("sess-2"), true, "relay poll marks the session");
    assert.equal(sessions.checkLimit("sess-2"), false, "a relayed session is not expired while it polls");
  }
  assert.ok(sessions.peek("sess-2"), "the relayed session still exists");

  // The relay stops: the hold lapses and normal TTLs return.
  now += 3 * 60_000;
  assert.equal(sessions.checkLimit("sess-2"), true, "once the relay stops, the session expires normally");

  // A relay-held session is not spending the plan's minutes: the work runs on
  // the visitor's own computer, so the limit is suspended while that relay
  // polls and applies again once it stops.
  const limited = sessions.create("sess-3", { timeLimitMs: 60_000 });
  assert.ok(limited, "limited session created");
  sessions.markRelay("sess-3");
  now += 61_000;
  assert.equal(sessions.remainingMs(limited), null, "a relay-held session has no countdown");
  assert.equal(sessions.checkLimit("sess-3"), false, "so the plan's limit does not end it");
  now += 3 * 60_000;
  assert.equal(sessions.checkLimit("sess-3"), true, "once the relay stops, the limit applies again");

  // ---- relay-first hosts --------------------------------------------------
  const policy = createRelayFirstPolicy();
  for (const host of ["accounts.google.com", "chess.com", "www.chess.com", "login.chess.com"]) {
    assert.equal(policy.matches(host), true, `${host} goes through the relay first`);
  }
  for (const host of ["notchess.com", "mail.google.com", "", "example.com"]) {
    assert.equal(policy.matches(host), false, `${host || "an empty host"} is not relay-first`);
  }
  assert.deepEqual(createRelayFirstPolicy({ hosts: "" }).list(), [], "an empty override disables relay-first");
  assert.deepEqual(createRelayFirstPolicy({ hosts: "example.com, Test.Example " }).list(), ["example.com", "test.example"], "overrides are normalized");

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("Veyra relay permanence tests passed.");
})().catch(error => { console.error(error); process.exit(1); });
