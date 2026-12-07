"use strict";

/**
 * Relay identities have to live on the durable data directory.
 *
 * A hosted deployment mounts a persistent disk at VEYRA_DATA_DIR and keeps
 * `users.json` there, so accounts survive a release. The relay store used to
 * default to a `data/` folder beside the code instead, which is the container
 * filesystem a deploy throws away. The identity was then lost while the account
 * survived, and the relay that was polling with its code was refused and
 * stopped. These checks pin the store to the same durable directory and prove a
 * restart on that disk keeps the same command working.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RelayIdentities } = require("../src/network/relay-identities");

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-data-dir-"));
  const dataDir = path.join(root, "data");
  const previousDataDir = process.env.VEYRA_DATA_DIR;
  const previousStore = process.env.VEYRA_RELAY_STORE;
  delete process.env.VEYRA_RELAY_STORE;
  process.env.VEYRA_DATA_DIR = dataDir;
  const log = () => {};

  try {
    // ---- the store follows the durable data directory ----------------------
    const first = new RelayIdentities({ log });
    assert.equal(
      first.file,
      path.join(dataDir, "relay-identities.json"),
      "the relay store is written under VEYRA_DATA_DIR, not beside the code"
    );

    const issued = first.forUser("acct-durable", { role: "user", origin: "https://neal.fun" });
    assert.ok(issued?.code && issued?.secret, "an account gets a code and secret");
    await first.writing;
    assert.ok(
      fs.existsSync(path.join(dataDir, "relay-identities.json")),
      "the identity lands on the durable data directory"
    );

    // ---- restart against the same disk ------------------------------------
    // A new process reads the file the previous one left behind; the relay that
    // is already polling with this code must still be accepted afterwards.
    const second = new RelayIdentities({ log });
    const restored = second.verify(issued.code, issued.secret);
    assert.equal(restored?.userId, "acct-durable", "the identity survives a restart on the data directory");
    const again = second.forUser("acct-durable", { role: "user" });
    assert.equal(again.code, issued.code, "the account gets the same relay code back, not a new one");
    assert.equal(again.secret, issued.secret, "and the same secret, so the running command keeps working");
    assert.equal(first.report().backing, "data-dir", "the report names the data directory as the backing store");

    // ---- a configured mirror is the strongest backing ---------------------
    const mirrored = new RelayIdentities({ file: path.join(root, "mirror.json"), log });
    await mirrored.attachPersistence({
      enabled: true,
      loadRelayIdentities: async () => null,
      saveRelayIdentities: async () => true
    });
    assert.equal(mirrored.report().backing, "mongodb", "an attached mirror is reported as MongoDB backing");

    // ---- an explicit store path still wins --------------------------------
    const custom = path.join(root, "custom", "relay.json");
    process.env.VEYRA_RELAY_STORE = custom;
    const overridden = new RelayIdentities({ log });
    assert.equal(overridden.file, custom, "VEYRA_RELAY_STORE overrides the default location");

    // ---- no durable configuration is named honestly -----------------------
    // Nothing can survive a full wipe without a disk or a database; the point
    // is that the server says so instead of implying the file is durable.
    delete process.env.VEYRA_RELAY_STORE;
    delete process.env.VEYRA_DATA_DIR;
    const ephemeral = new RelayIdentities({ log });
    assert.equal(
      ephemeral.report().backing,
      "app-directory",
      "an unconfigured store is reported as the replaceable application directory"
    );
    process.env.VEYRA_DATA_DIR = dataDir;
  } finally {
    if (previousDataDir === undefined) delete process.env.VEYRA_DATA_DIR;
    else process.env.VEYRA_DATA_DIR = previousDataDir;
    if (previousStore === undefined) delete process.env.VEYRA_RELAY_STORE;
    else process.env.VEYRA_RELAY_STORE = previousStore;
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log("relay-identities-data-dir: relay identities persist on the durable data directory");
})().then(
  () => {},
  error => { console.error(error); process.exitCode = 1; }
);
