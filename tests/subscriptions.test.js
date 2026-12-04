"use strict";

/**
 * Subscriptions decide two things: whether an account may use Veyra Relay, and
 * how long its sessions live. These checks stay offline — they drive the plan
 * store directly, including the parts that must survive a restart.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  SubscriptionStore, SessionPolicyFile, PLANS, planKey, cleanMinutes, MAX_OVERRIDE_MINUTES
} = require("../src/core/subscriptions");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "veyra-subscriptions-"));
}

(async () => {
  // The catalog itself: relay is what is being sold.
  assert.equal(PLANS.free.relay, false, "the free plan has no relay");
  assert.equal(PLANS.free.sessionMinutes, null, "the free plan keeps the configured guest limit");
  for (const key of ["plus", "pro", "max"]) {
    assert.equal(PLANS[key].relay, true, `${key} includes relay`);
    assert.ok(PLANS[key].sessionMinutes > 0, `${key} has a session duration`);
  }
  assert.ok(PLANS.plus.sessionMinutes < PLANS.pro.sessionMinutes, "plans get longer as they get bigger");
  assert.ok(PLANS.pro.sessionMinutes < PLANS.max.sessionMinutes, "the top plan is the longest");
  assert.equal(planKey("PLUS"), "plus", "plan names are case-insensitive");
  assert.equal(planKey("gold"), "", "an unknown plan has no key");
  assert.equal(cleanMinutes(0), 0, "zero minutes means forever");
  assert.equal(cleanMinutes(null), null, "no override is null");
  assert.throws(() => cleanMinutes(-1), /between 0/, "a negative duration is refused");
  assert.throws(() => cleanMinutes(MAX_OVERRIDE_MINUTES + 1), /between 0/, "an absurd duration is refused");

  const dir = tempDir();
  const policy = { guestTimeLimitMs: 0, adminTimeLimitMs: 0 };

  // A brand new account is on free, with no relay.
  const store = new SubscriptionStore({ dataDir: dir });
  await store.ready;
  assert.equal(store.planKeyFor("user-1"), "free", "an account with no assignment is free");
  assert.equal(store.relayAllowed({ userId: "user-1" }), false, "a free account cannot run a relay");
  const freeLimit = store.sessionLimitMsFor({ userId: "user-1", role: "user", policy });
  assert.equal(freeLimit.limitMs, 0, "the free plan inherits the guest limit");
  assert.equal(freeLimit.source, "free-plan", "and says so");

  // Assigning a paid plan turns relay on and sets the session duration.
  store.assign("user-1", "plus", { by: "admin@example.com" });
  assert.equal(store.planKeyFor("user-1"), "plus", "the assignment sticks");
  assert.equal(store.relayAllowed({ userId: "user-1" }), true, "a paid account can run a relay");
  const paid = store.sessionLimitMsFor({ userId: "user-1", role: "user", policy });
  assert.equal(paid.limitMs, PLANS.plus.sessionMinutes * 60 * 1000, "the plan's minutes become the session limit");
  assert.equal(paid.source, "plan", "and the source is the plan");
  assert.equal(store.describe({ userId: "user-1" }).sessionLimitedByOverride, false, "no override means the plan value");

  // An administrator can pin any duration, including forever.
  store.assign("user-1", "plus", { sessionMinutes: 0, by: "admin@example.com", note: "forever" });
  const forever = store.sessionLimitMsFor({ userId: "user-1", role: "user", policy });
  assert.equal(forever.limitMs, 0, "a pinned zero is a session with no limit");
  assert.equal(store.describe({ userId: "user-1" }).sessionLimitedByOverride, true, "the override is reported");
  store.assign("user-1", "pro", { sessionMinutes: 45, by: "admin@example.com" });
  assert.equal(store.sessionLimitMsFor({ userId: "user-1", role: "user", policy }).limitMs, 45 * 60 * 1000, "any duration can be pinned");

  // Bad input is refused rather than half-applied.
  assert.throws(() => store.assign("user-1", "platinum"), error => error.code === "SUBSCRIPTION_PLAN_UNKNOWN", "an unknown plan is refused");
  assert.throws(() => store.assign("user-1", "plus", { sessionMinutes: -5 }), error => error.code === "SUBSCRIPTION_DURATION_INVALID", "a bad duration is refused");
  assert.throws(() => store.assign("", "plus"), error => error.code === "SUBSCRIPTION_ACCOUNT_REQUIRED", "an account is required");
  assert.equal(store.planKeyFor("user-1"), "pro", "a refused change leaves the previous plan in place");

  // The admin role is never gated, and its duration comes from the policy so it
  // can be anything, including no limit at all.
  assert.equal(store.relayAllowed({ role: "admin" }), true, "an administrator always has relay");
  assert.equal(store.describe({ role: "admin" }).plan, "admin", "and is labelled as an administrator");
  assert.equal(store.sessionLimitMsFor({ role: "admin", policy: { adminTimeLimitMs: 0 } }).limitMs, 0, "an administrator may hold a session forever");
  assert.equal(store.sessionLimitMsFor({ role: "admin", policy: { adminTimeLimitMs: 90 * 60 * 1000 } }).limitMs, 90 * 60 * 1000, "or for any set duration");

  // Clearing an assignment returns the account to free.
  store.assign("user-2", "max");
  assert.equal(store.report().accounts.length, 2, "every assignment is listed");
  assert.equal(store.clear("user-2"), true, "an assignment can be cleared");
  assert.equal(store.planKeyFor("user-2"), "free", "and the account returns to free");
  assert.equal(store.clear("user-2"), false, "clearing twice reports nothing was there");

  // A restart must not lose a paid plan.
  await store.writing;
  const reopened = new SubscriptionStore({ dataDir: dir });
  await reopened.ready;
  assert.equal(reopened.planKeyFor("user-1"), "pro", "the plan survives a restart");
  assert.equal(reopened.describe({ userId: "user-1" }).sessionMinutes, 45, "so does the pinned duration");
  assert.equal(reopened.planKeyFor("user-2"), "free", "a cleared assignment stays cleared");

  // With MongoDB configured, the database is the shared truth after a deploy
  // and every change is written back to it.
  const written = [];
  const persistence = {
    enabled: true,
    async loadSubscriptions() { return { accounts: { "user-9": { plan: "max", sessionMinutes: null } }, updatedAt: null }; },
    async saveSubscriptions(state) { written.push(state); return true; }
  };
  const remote = new SubscriptionStore({ dataDir: tempDir(), persistence });
  await remote.ready;
  assert.equal(remote.planKeyFor("user-9"), "max", "the database restores assignments after a restart");
  remote.assign("user-9", "plus");
  assert.equal(written.length, 1, "an assignment is written back to the database");
  assert.equal(written[0].accounts["user-9"].plan, "plus", "and carries the new plan");

  // The session policy has the same durability requirement.
  const policyDir = tempDir();
  const policyFile = new SessionPolicyFile({ dataDir: policyDir });
  assert.equal(policyFile.load(), null, "no saved policy before one is written");
  await policyFile.save({ adminTimeLimitMs: 0, guestTimeLimitMs: 15 * 60 * 1000 });
  const restored = new SessionPolicyFile({ dataDir: policyDir }).load();
  assert.equal(restored.adminTimeLimitMs, 0, "a saved policy is read back");
  assert.equal(restored.guestTimeLimitMs, 15 * 60 * 1000, "with every field intact");

  console.log("VeyraServer subscription checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
