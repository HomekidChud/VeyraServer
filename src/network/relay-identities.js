"use strict";

/**
 * Veyra Relay — durable relay identities.
 *
 * A browsing session is deliberately short-lived: it is a capability, it idles
 * out, and a paid plan puts a hard minute limit on it. A relay is the opposite
 * kind of thing. It is a program the visitor started on their own computer, and
 * its useful lifetime is "until they stop it". Tying the relay code to a
 * session meant that closing the tab, idling for a minute, or reaching the plan
 * limit silently killed a relay that was still running — and the next site that
 * refused Veyra had no fallback until the visitor copied a new code.
 *
 * This store separates the two. A relay identity is minted once per account and
 * kept here, on disk, so it survives new sessions, idling, plan-limit resets and
 * a server restart. It stops for exactly two reasons:
 *
 *   1. the visitor revokes it (the relay's own "stop" path, or Settings), or
 *   2. nothing is polling for it, so `DeviceEgress` already reports it as
 *      disconnected and the proxy simply stops using it.
 *
 * Verification uses a SHA-256 digest, so a leaked database row cannot be turned
 * into a working relay on its own. The identity also keeps a sealed copy of the
 * secret, encrypted with the server's own persistent secret, because Settings
 * has to be able to show the visitor the same command after a restart — the
 * whole point of a permanent relay is that the command keeps working and can be
 * copied again. See `seal()` below for the one file that holds it.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const CODE_BYTES = 12;
const SECRET_BYTES = 24;
const CODE_RE = /^[A-Za-z0-9_-]{12,64}$/;
const MAX_IDENTITIES = 5000;

function normalizeCode(value) {
  const code = String(value || "").trim();
  return CODE_RE.test(code) ? code : "";
}

function digest(secret) {
  return crypto.createHash("sha256").update(String(secret || "")).digest("hex");
}

/** Newest activity stamp for a row: the merge in `hydrate()` keeps the higher one. */
function stamp(row) {
  return Math.max(Number(row?.createdAt) || 0, Number(row?.lastSeenAt) || 0, Number(row?.revokedAt) || 0);
}

function sameDigest(a, b) {
  const left = Buffer.from(String(a || ""), "hex");
  const right = Buffer.from(String(b || ""), "hex");
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

class RelayIdentities {
  constructor(opts = {}) {
    // The store has to sit where the rest of the account data sits. User
    // accounts live under VEYRA_DATA_DIR (the mounted persistent disk in a
    // hosted deployment); a relay file left beside the code is on the container
    // filesystem, which a deploy replaces. That made a "permanent" relay stop on
    // the next release even though the disk holding accounts survived, because
    // its identity had been written to the throwaway path. Default to the same
    // durable directory, keeping an explicit file or VEYRA_RELAY_STORE first.
    this.file = String(
      opts.file ||
        process.env.VEYRA_RELAY_STORE ||
        path.join(
          process.env.VEYRA_DATA_DIR || path.join(__dirname, "..", "..", "data"),
          "relay-identities.json"
        )
    );
    this.now = opts.now || (() => Date.now());
    this.sealKey = crypto.createHash("sha256")
      .update(String(opts.sealKey || process.env.VEYRA_RELAY_SEAL_KEY || process.env.VEYRA_AUTH_SECRET || "veyra-relay-identities"))
      .digest();
    this.log = opts.log || (() => {});
    // Optional durable mirror (MongoDB). A container filesystem is replaced on
    // every deploy, and a relay command the visitor already started has to keep
    // answering afterwards, so the file is the cache and this is the record.
    this.persistence = opts.persistence || null;
    this.ready = Promise.resolve({ source: "file", hydrated: 0 });
    this.byCode = new Map();
    this.writing = Promise.resolve();
    this.load();
  }

  /** Attach the durable mirror and hydrate from it. Resolves once it is safe to answer. */
  attachPersistence(persistence) {
    this.persistence = persistence || null;
    if (!this.persistence?.enabled) return (this.ready = Promise.resolve({ source: "file", hydrated: 0 }));
    this.ready = this.hydrate();
    return this.ready;
  }

  row(raw) {
    if (!raw?.code || !raw?.secretHash || !CODE_RE.test(raw.code)) return null;
    return {
      code: raw.code,
      secretHash: String(raw.secretHash),
      sealedSecret: String(raw.sealedSecret || ""),
      userId: String(raw.userId || ""),
      role: raw.role === "admin" ? "admin" : "user",
      origin: String(raw.origin || "").slice(0, 120),
      createdAt: Number(raw.createdAt) || this.now(),
      lastSeenAt: Number(raw.lastSeenAt) || 0,
      revokedAt: Number(raw.revokedAt) || 0
    };
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const candidate of raw.identities || []) {
        const row = this.row(candidate);
        if (row) this.byCode.set(row.code, row);
      }
      this.log("info", "RELAY", `Loaded ${this.liveCount()} relay identity/identities.`);
    } catch (error) {
      if (error.code !== "ENOENT") this.log("warn", "RELAY", `Could not read ${this.file}: ${error.message}`);
    }
  }

  /**
   * Copy the durable record into the in-memory map. Newest wins per code, so a
   * revoke or a touch made just before a restart is not undone by an older copy
   * on the other side, and a code minted during this boot is not replaced.
   */
  async hydrate() {
    try {
      const remote = await this.persistence?.loadRelayIdentities?.();
      let merged = 0;
      for (const candidate of remote?.identities || []) {
        const row = this.row(candidate);
        if (!row) continue;
        const local = this.byCode.get(row.code);
        if (!local || stamp(row) > stamp(local)) { this.byCode.set(row.code, row); merged += 1; }
      }
      if (merged) {
        await this.save({ mirror: false });
        this.log("info", "RELAY", `Restored ${merged} relay identity/identities from MongoDB (${this.liveCount()} live).`);
      }
      return { source: "mongodb", hydrated: merged };
    } catch (error) {
      this.log("warn", "RELAY", `MongoDB relay hydration skipped: ${error.message}`);
      return { source: "file", hydrated: 0 };
    }
  }

  save({ mirror = true } = {}) {
    const rows = [...this.byCode.values()].filter(row => !row.revokedAt);
    const snapshot = JSON.stringify({ version: 1, identities: rows });
    this.writing = this.writing
      .then(async () => {
        await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
        await fs.promises.rename(tmp, this.file);
      })
      .then(() => {
        if (!mirror || !this.persistence?.enabled) return null;
        return this.persistence.saveRelayIdentities?.({ identities: rows, updatedAt: new Date().toISOString() }) || null;
      })
      .catch(error => this.log("warn", "RELAY", `Could not save relay identities: ${error.message}`));
    return this.writing;
  }

  liveCount() {
    let live = 0;
    for (const row of this.byCode.values()) if (!row.revokedAt) live += 1;
    return live;
  }

  /**
   * The relay identity for an account, minted once and reused. A second browser
   * tab, a new session after the last one idled out, and a server restart all
   * get the same code back, so the command already running on the visitor's
   * computer keeps working.
   */
  forUser(userId, { role = "user", origin = "" } = {}) {
    const id = String(userId || "");
    if (!id) return null;
    for (const row of this.byCode.values()) {
      if (!row.revokedAt && row.userId === id) {
        if (role === "admin" && row.role !== "admin") {
          row.role = "admin";
          void this.save();
        }
        return this.view(row, { withSecret: true });
      }
    }
    return this.mint({ userId: id, role, origin });
  }

  /**
   * Create a new identity. `secret` is returned once, here, to the caller that
   * minted it; only its digest is kept.
   */
  mint({ userId = "", role = "user", origin = "" } = {}) {
    if (this.byCode.size >= MAX_IDENTITIES) {
      const oldest = [...this.byCode.values()]
        .filter(row => row.revokedAt || !row.userId)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (oldest) this.byCode.delete(oldest.code);
      else return null;
    }
    const code = crypto.randomBytes(CODE_BYTES).toString("base64url");
    const secret = crypto.randomBytes(SECRET_BYTES).toString("base64url");
    const row = {
      code,
      secretHash: digest(secret),
      sealedSecret: this.seal(secret),
      userId: String(userId || ""),
      role: role === "admin" ? "admin" : "user",
      origin: String(origin || "").slice(0, 120),
      createdAt: this.now(),
      lastSeenAt: 0,
      revokedAt: 0
    };
    this.byCode.set(code, row);
    void this.save();
    return { ...this.view(row, { withSecret: true }), secret };
  }

  /**
   * Verify a relay's code + secret. Returns the identity, or null. Revoked and
   * unknown identities are indistinguishable on purpose: both mean "start a new
   * relay", and telling them apart would leak whether a code once existed.
   */
  verify(rawCode, secret) {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    const row = this.byCode.get(code);
    if (!row || row.revokedAt) return null;
    if (!sameDigest(row.secretHash, digest(secret))) return null;
    return this.view(row, { withSecret: true });
  }

  get(rawCode) {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    const row = this.byCode.get(code);
    if (!row || row.revokedAt) return null;
    return this.view(row, { withSecret: false });
  }

  touch(rawCode) {
    const row = this.byCode.get(normalizeCode(rawCode));
    if (!row || row.revokedAt) return null;
    row.lastSeenAt = this.now();
    return this.view(row, { withSecret: false });
  }

  revoke(rawCode) {
    const row = this.byCode.get(normalizeCode(rawCode));
    if (!row || row.revokedAt) return false;
    row.revokedAt = this.now();
    void this.save();
    return true;
  }

  revokeForUser(userId) {
    const id = String(userId || "");
    let revoked = 0;
    for (const row of this.byCode.values()) {
      if (!row.revokedAt && row.userId === id) {
        row.revokedAt = this.now();
        revoked += 1;
      }
    }
    if (revoked) void this.save();
    return revoked;
  }

  seal(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.sealKey, iv);
    const body = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
    return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
  }

  unseal(sealed) {
    try {
      const [iv, tag, body] = String(sealed || "").split(".");
      if (!iv || !tag || !body) return "";
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.sealKey, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    } catch { return ""; }
  }

  view(row, { withSecret = false } = {}) {
    const out = {
      code: row.code,
      userId: row.userId,
      role: row.role,
      origin: row.origin,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt || null,
      revoked: !!row.revokedAt,
      permanent: true
    };
    if (withSecret) out.secret = this.unseal(row.sealedSecret);
    return out;
  }

  report() {
    const rows = [...this.byCode.values()].filter(row => !row.revokedAt);
    // Where an identity is kept decides whether it survives a release. A MongoDB
    // mirror is the strongest option; otherwise the file is durable only when it
    // sits on the configured data directory. The default path is inside the
    // application directory, which a container deploy replaces, so name it
    // plainly instead of calling a file "durable" because it exists.
    const backing = this.persistence?.enabled
      ? "mongodb"
      : (process.env.VEYRA_DATA_DIR ? "data-dir" : "app-directory");
    return {
      stored: this.file,
      mongo: !!this.persistence?.enabled,
      backing,
      identities: rows.length,
      accounts: rows.filter(row => !!row.userId).length,
      since: rows.reduce((min, row) => (min && min < row.createdAt ? min : row.createdAt), 0) || null
    };
  }
}

module.exports = { RelayIdentities, normalizeCode, digest };
