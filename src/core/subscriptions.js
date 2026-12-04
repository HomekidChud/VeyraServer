"use strict";

/**
 * Veyra subscriptions.
 *
 * Two things are priced: Veyra Relay — the only route around a site that
 * refuses Veyra's address — and how long a browsing session may live. A plan is
 * a named bundle of both, so "what am I paying for" has one answer.
 *
 * Every account starts on Free, which carries no relay. An administrator
 * assigns a plan through the admin API, and an administrator is never gated:
 * the admin role always has relay, and its session limit comes from the session
 * policy, which accepts any duration including 0 for "forever".
 *
 * Plan assignments, per-account duration overrides and the session policy are
 * all persisted. A container filesystem does not survive a deploy, so MongoDB
 * backs the same state whenever it is configured; the file is the fallback for
 * a local run and the last good copy if the database is unreachable.
 */

const fs = require("fs");
const path = require("path");

const FREE_PLAN = "free";

/** 0 session minutes means "no time limit", which is how sessions already read 0. */
const PLANS = Object.freeze({
  free: Object.freeze({
    key: "free", label: "Free", order: 0, relay: false, sessionMinutes: null,
    summary: "Browsing and search. No relay, and the standard guest session length."
  }),
  plus: Object.freeze({
    key: "plus", label: "Plus", order: 1, relay: true, sessionMinutes: 240,
    summary: "Relay included. Sessions last up to 4 hours."
  }),
  pro: Object.freeze({
    key: "pro", label: "Pro", order: 2, relay: true, sessionMinutes: 720,
    summary: "Relay included. Sessions last up to 12 hours."
  }),
  max: Object.freeze({
    key: "max", label: "Max", order: 3, relay: true, sessionMinutes: 1440,
    summary: "Relay included. Sessions last up to 24 hours."
  })
});

const PLAN_KEYS = Object.freeze(Object.keys(PLANS));
const MAX_OVERRIDE_MINUTES = 10 * 365 * 24 * 60; // ten years is "any duration" for a session

function planKey(value) {
  const key = String(value || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PLANS, key) ? key : "";
}

function planList() {
  return PLAN_KEYS.map(key => ({ ...PLANS[key] }));
}

function cleanMinutes(value) {
  if (value === null || value === undefined || value === "") return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_OVERRIDE_MINUTES) {
    throw Object.assign(new Error(`A session duration must be between 0 (forever) and ${MAX_OVERRIDE_MINUTES} minutes.`), {
      code: "SUBSCRIPTION_DURATION_INVALID", status: 400
    });
  }
  return Math.round(minutes);
}

class SubscriptionStore {
  constructor({ dataDir, persistence = null, log = () => {}, now = Date.now } = {}) {
    this.dataDir = dataDir || path.join(__dirname, "..", "..", "data");
    this.file = path.join(this.dataDir, "subscriptions.json");
    this.persistence = persistence || null;
    this.log = log;
    this.now = now;
    this.state = { version: 1, accounts: {}, updatedAt: null };
    this.writing = Promise.resolve();
    this.loadFile();
    this.ready = this.loadRemote();
  }

  loadFile() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && typeof raw.accounts === "object" && raw.accounts) {
        this.state = { version: 1, accounts: raw.accounts, updatedAt: raw.updatedAt || null };
        this.log("info", "SUBSCRIPTION", `Loaded ${Object.keys(this.state.accounts).length} plan assignment(s) from ${this.file}.`);
      }
    } catch (error) {
      if (error.code !== "ENOENT") this.log("warn", "SUBSCRIPTION", `Could not read ${this.file}: ${error.message}`);
    }
  }

  async loadRemote() {
    if (!this.persistence?.enabled) return this;
    try {
      const remote = await this.persistence.loadSubscriptions();
      if (remote && typeof remote.accounts === "object" && remote.accounts) {
        // The database is the shared truth when a deploy replaced the container.
        this.state = { version: 1, accounts: remote.accounts, updatedAt: remote.updatedAt || null };
        this.log("info", "SUBSCRIPTION", `Loaded ${Object.keys(this.state.accounts).length} plan assignment(s) from MongoDB.`);
      }
    } catch (error) {
      this.log("warn", "SUBSCRIPTION", `MongoDB plan hydration skipped: ${error.message}`);
    }
    return this;
  }

  save() {
    const snapshot = JSON.stringify({ version: 1, accounts: this.state.accounts, updatedAt: this.state.updatedAt });
    this.writing = this.writing.then(async () => {
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    }).catch(error => this.log("warn", "SUBSCRIPTION", `Could not save plan assignments: ${error.message}`));
    void this.persistence?.saveSubscriptions?.({ accounts: this.state.accounts, updatedAt: this.state.updatedAt });
    return this.writing;
  }

  entryFor(userId) {
    const id = String(userId || "");
    if (!id) return null;
    const entry = this.state.accounts[id];
    return entry && typeof entry === "object" ? entry : null;
  }

  planKeyFor(userId) {
    const entry = this.entryFor(userId);
    return planKey(entry?.plan) || FREE_PLAN;
  }

  planFor(userId) {
    return PLANS[this.planKeyFor(userId)];
  }

  /** An administrator can pin one account to any duration, including forever (0). */
  overrideMinutesFor(userId) {
    const entry = this.entryFor(userId);
    const value = entry?.sessionMinutes;
    if (value === null || value === undefined) return null;
    const minutes = Number(value);
    return Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : null;
  }

  assign(userId, plan, { sessionMinutes = null, by = "", note = "" } = {}) {
    const id = String(userId || "").trim();
    if (!id) throw Object.assign(new Error("Which account should this plan apply to?"), { code: "SUBSCRIPTION_ACCOUNT_REQUIRED", status: 400 });
    const key = planKey(plan);
    if (!key) throw Object.assign(new Error(`Unknown plan "${plan}". Use one of: ${PLAN_KEYS.join(", ")}.`), { code: "SUBSCRIPTION_PLAN_UNKNOWN", status: 400 });
    const minutes = cleanMinutes(sessionMinutes);
    const entry = {
      plan: key,
      sessionMinutes: minutes,
      assignedAt: new Date(this.now()).toISOString(),
      assignedBy: String(by || "").slice(0, 190),
      note: String(note || "").slice(0, 240)
    };
    this.state.accounts[id] = entry;
    this.state.updatedAt = entry.assignedAt;
    this.save();
    this.log("info", "SUBSCRIPTION", `Plan "${key}" set for account ${id.slice(0, 12)}…${minutes === null ? "" : ` with a ${minutes === 0 ? "forever" : `${minutes} minute`} session limit`}.`);
    return { userId: id, ...entry, plan: PLANS[key] };
  }

  clear(userId) {
    const id = String(userId || "").trim();
    if (!id) return false;
    if (!this.state.accounts[id]) return false;
    delete this.state.accounts[id];
    this.state.updatedAt = new Date(this.now()).toISOString();
    this.save();
    this.log("info", "SUBSCRIPTION", `Plan assignment cleared for account ${id.slice(0, 12)}…`);
    return true;
  }

  /**
   * What one session may do. The administrator role is never gated: it always
   * has relay, and the session policy — not a plan — sets its duration.
   */
  describe({ userId = "", role = "user" } = {}) {
    const admin = role === "admin";
    const key = admin ? "admin" : this.planKeyFor(userId);
    const plan = admin ? { key: "admin", label: "Administrator", relay: true, sessionMinutes: null, admin: true } : PLANS[key];
    const override = admin ? null : this.overrideMinutesFor(userId);
    return {
      plan: key,
      label: plan.label,
      relay: admin ? true : !!plan.relay,
      admin,
      sessionMinutes: override !== null ? override : plan.sessionMinutes,
      sessionLimitedByOverride: override !== null && override !== plan.sessionMinutes
    };
  }

  relayAllowed({ userId = "", role = "user" } = {}) {
    return this.describe({ userId, role }).relay;
  }

  /**
   * The millisecond limit for a new session, and where it came from, so a
   * support question ("why did my session stop?") has a precise answer.
   * 0 means no limit.
   */
  sessionLimitMsFor({ userId = "", role = "user", policy = {} } = {}) {
    if (role === "admin") {
      return { limitMs: Math.max(0, Number(policy.adminTimeLimitMs) || 0), source: "admin-policy", plan: "admin" };
    }
    const minutes = this.describe({ userId, role }).sessionMinutes;
    if (minutes === null || minutes === undefined) {
      return { limitMs: Math.max(0, Number(policy.guestTimeLimitMs) || 0), source: "free-plan", plan: this.planKeyFor(userId) };
    }
    return { limitMs: Math.max(0, Number(minutes) * 60 * 1000), source: "plan", plan: this.planKeyFor(userId) };
  }

  report() {
    const accounts = Object.entries(this.state.accounts).map(([userId, entry]) => ({
      userId,
      plan: planKey(entry?.plan) || FREE_PLAN,
      sessionMinutes: entry?.sessionMinutes ?? null,
      assignedAt: entry?.assignedAt || null,
      assignedBy: entry?.assignedBy || "",
      note: entry?.note || ""
    }));
    return {
      plans: planList(),
      accounts,
      freePlan: PLANS[FREE_PLAN],
      updatedAt: this.state.updatedAt,
      persisted: { file: this.file, mongo: !!this.persistence?.enabled }
    };
  }
}

/**
 * The session policy is an operator setting, not a per-account one, but it has
 * the same durability problem: an administrator who sets a limit expects it to
 * still be there after the next deploy.
 */
class SessionPolicyFile {
  constructor({ dataDir, log = () => {} } = {}) {
    this.dataDir = dataDir || path.join(__dirname, "..", "..", "data");
    this.file = path.join(this.dataDir, "session-policy.json");
    this.log = log;
    this.writing = Promise.resolve();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    } catch (error) {
      if (error.code !== "ENOENT") this.log("warn", "SESSION", `Could not read ${this.file}: ${error.message}`);
      return null;
    }
  }

  save(policy) {
    const snapshot = JSON.stringify({ ...policy, savedAt: new Date().toISOString() });
    this.writing = this.writing.then(async () => {
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    }).catch(error => this.log("warn", "SESSION", `Could not save session policy: ${error.message}`));
    return this.writing;
  }
}

module.exports = {
  SubscriptionStore,
  SessionPolicyFile,
  PLANS,
  PLAN_KEYS,
  FREE_PLAN,
  MAX_OVERRIDE_MINUTES,
  planKey,
  planList,
  cleanMinutes
};
