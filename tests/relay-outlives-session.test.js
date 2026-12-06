"use strict";

// A relay must not die with the browsing session that issued it. This drives the
// real HTTP surface: issue an identity for an account, create a session, close
// that session, and confirm the same code + secret still answers the relay
// endpoints, then confirm revoking it is what actually ends it.
const assert = require("node:assert/strict");

process.env.VEYRA_ENV = "test";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, relayIdentities, sessionManager, subscriptions, authStore } = require("../src/server");

(async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    // An account entitled to relay. Administrators are never paywalled, so this
    // does not depend on a plan fixture.
    const admin = { email: "relay-fixture@veyra.local", id: "relay-fixture-user" };
    subscriptions.planKeyFor = () => "admin";
    subscriptions.describe = () => ({ plan: "admin", label: "Administrator", relay: true, admin: true, sessionMinutes: null });
    authStore.userById = id => (id === admin.id ? { id: admin.id, email: admin.email } : null);
    authStore.roleFor = () => "admin";

    const identity = relayIdentities.forUser(admin.id, { role: "admin" });
    assert.ok(identity?.code && identity?.secret, "the account has a durable relay identity");

    const created = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.ok(session.relay?.code, "session creation issues relay credentials");

    // The session is closed, which is exactly the case that used to answer 410.
    sessionManager.close(session.sessionId);

    const status = await fetch(`${base}/api/relay/status?code=${encodeURIComponent(identity.code)}`, {
      headers: { "x-veyra-relay-secret": identity.secret }
    });
    assert.equal(status.status, 200, "a relay outlives the session that issued it");
    const body = await status.json();
    assert.equal(body.permanent, true, "and reports itself as permanent");
    assert.equal(body.relay, true);

    const wrongSecret = await fetch(`${base}/api/relay/status?code=${encodeURIComponent(identity.code)}`, {
      headers: { "x-veyra-relay-secret": "x".repeat(identity.secret.length) }
    });
    assert.equal(wrongSecret.status, 401, "the durable code still needs its secret");

    const unknown = await fetch(`${base}/api/relay/status?code=${encodeURIComponent("nope-nope-nope-nope")}`, {
      headers: { "x-veyra-relay-secret": identity.secret }
    });
    assert.equal(unknown.status, 410, "an unknown code is still refused");

    // Turning it off is the one thing that ends it.
    const revoked = await fetch(`${base}/api/relay/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: identity.code, secret: identity.secret })
    });
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).revoked, true);

    const after = await fetch(`${base}/api/relay/status?code=${encodeURIComponent(identity.code)}`, {
      headers: { "x-veyra-relay-secret": identity.secret }
    });
    assert.equal(after.status, 410, "a revoked relay is refused");

    const revokeAgain = await fetch(`${base}/api/relay/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: identity.code, secret: identity.secret })
    });
    assert.equal(revokeAgain.status, 404, "revoking twice reports nothing to do");

    const fresh = relayIdentities.forUser(admin.id, { role: "admin" });
    assert.ok(fresh?.code && fresh.code !== identity.code, "a new identity is minted afterwards");

    process.stdout.write("relay-outlives-session: a relay keeps working after its session ends, and revoking ends it\n");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
