"use strict";

/**
 * Relay durability across a deploy.
 *
 * A container's filesystem is replaced on every release, so an identity that
 * only lives on disk is dead the moment the site redeploys — which is exactly
 * the failure a permanent relay is supposed to end. These checks drive the
 * store against an in-memory stand-in for the MongoDB mirror: mint, restart
 * with an empty disk, hydrate, and confirm the same command still answers.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RelayIdentities } = require("../src/network/relay-identities");

function fakePersistence() {
  let doc = null;
  return {
    enabled: true,
    writes: 0,
    async loadRelayIdentities() {
      return doc ? { identities: doc.identities.map(row => ({ ...row })), updatedAt: doc.updatedAt } : null;
    },
    async saveRelayIdentities(state) {
      this.writes += 1;
      doc = { identities: state.identities.map(row => ({ ...row })), updatedAt: state.updatedAt };
      return true;
    },
    raw: () => doc
  };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-mongo-"));
  const fileFor = name => path.join(dir, name, "relay-identities.json");
  const logs = [];
  const log = (level, source, message) => logs.push(`${level} ${source} ${message}`);

  // ---- mint, then mirror ---------------------------------------------------
  const remote = fakePersistence();
  const first = new RelayIdentities({ file: fileFor("boot-1"), log });
  await first.attachPersistence(remote);
  const issued = first.forUser("acct-1", { role: "user", origin: "https://chess.com" });
  assert.ok(issued?.code && issued?.secret, "an account gets a code and secret");
  await first.writing;

  const mirrored = remote.raw();
  assert.ok(mirrored?.identities?.length === 1, "the identity is mirrored to the durable store");
  assert.equal(mirrored.identities[0].secret, undefined, "the mirror never holds the plain secret");
  assert.match(mirrored.identities[0].sealedSecret, /^[^.]+\.[^.]+\.[^.]+$/, "the mirror holds the sealed secret");

  // ---- redeploy: empty disk, same mirror -----------------------------------
  const second = new RelayIdentities({ file: fileFor("boot-2"), log });
  assert.equal(second.verify(issued.code, issued.secret), null, "nothing is known before hydration");
  const hyd = await second.attachPersistence(remote);
  assert.equal(hyd.hydrated, 1, "hydration reports the restored identity");
  const restored = second.verify(issued.code, issued.secret);
  assert.ok(restored, "the command started before the deploy still answers afterwards");
  assert.equal(restored.secret, issued.secret, "the same secret is handed back, so Settings can re-copy it");
  assert.equal(second.forUser("acct-1").code, issued.code, "the account keeps the same relay code across a deploy");
  assert.equal(fs.statSync(fileFor("boot-2")).mode & 0o777, 0o600, "the hydrated cache is still owner-only");

  // ---- revoke survives the next deploy ------------------------------------
  assert.equal(second.revoke(issued.code), true, "the visitor can turn the relay off");
  await second.writing;
  const third = new RelayIdentities({ file: fileFor("boot-3"), log });
  await third.attachPersistence(remote);
  assert.equal(third.verify(issued.code, issued.secret), null, "a revoked relay stays revoked after a redeploy");
  const fresh = third.forUser("acct-1");
  assert.ok(fresh?.code && fresh.code !== issued.code, "the next Settings visit mints a fresh identity");

  // ---- the mirror is fail-open --------------------------------------------
  const broken = {
    enabled: true,
    async loadRelayIdentities() { throw new Error("mongo down"); },
    async saveRelayIdentities() { throw new Error("mongo down"); }
  };
  const fourth = new RelayIdentities({ file: fileFor("boot-4"), log });
  const offline = await fourth.attachPersistence(broken);
  assert.equal(offline.hydrated, 0, "an unreachable mirror hydrates nothing");
  const local = fourth.forUser("acct-2");
  await fourth.writing;
  assert.ok(fourth.verify(local.code, local.secret), "the relay still works on disk alone");
  assert.ok(logs.some(line => /MongoDB relay hydration skipped/.test(line)), "the failure is logged, not thrown");

  // ---- a wiped disk and no mirror is the only thing that loses a relay ----
  const isolated = new RelayIdentities({ file: fileFor("boot-5"), log });
  assert.equal(isolated.report().mongo, false, "report says whether a durable mirror is attached");
  assert.equal(isolated.verify(issued.code, issued.secret), null, "with neither disk nor mirror, the code is unknown");

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("Veyra relay Mongo persistence tests passed.");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
