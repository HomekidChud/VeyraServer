"use strict";
// Letting go of a relay is a decision, not a timeout, and it is not the same as
// revoking it: the program may still be running for the account, so a later
// pairing must not need a new command. Disconnecting ends this session's
// binding only, and a session id alone must not be able to do it.
const assert = require("node:assert/strict");

process.env.VEYRA_ENV = "test";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, sessionManager, deviceEgress, subscriptions } = require("../src/server");
// The relay paywall is not what this test is about: the session here stands in
// for a subscriber's.
subscriptions.describe = () => ({ plan: "admin", label: "Administrator", relay: true, admin: true, sessionMinutes: null });

(async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const created = await fetch(`${base}/api/session`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    assert.equal(created.status, 201);
    const session = await created.json();
    const sid = session.sessionId;
    const code = session.relay.code;

    // Bind the session the way a pairing does, so there is something to end.
    deviceEgress.pairSession(sid, code);
    assert.equal(deviceEgress.codeForSession(sid), code, "the session is bound to its relay");
    assert.equal(sessionManager.peek(sid).relayCode, code, "and the session record names it");

    // A bare session id is not a capability.
    const bare = await fetch(`${base}/api/session/${sid}/relay/unpair`, { method: "POST" });
    assert.equal(bare.status, 403, "a bare session id cannot end a relay");
    assert.equal((await bare.json()).code, "SESSION_SECRET_REQUIRED");
    assert.equal(deviceEgress.codeForSession(sid), code, "a refused call leaves the binding alone");

    // With the secret, the versioned route the browser actually calls works.
    const done = await fetch(`${base}/api/v2/session/${sid}/relay/unpair`, {
      method: "POST",
      headers: { "x-veyra-session-secret": session.sessionSecret }
    });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { ok: true, unpaired: true });
    assert.equal(deviceEgress.codeForSession(sid), "", "the session no longer has a relay exit");
    const rec = sessionManager.peek(sid);
    assert.equal(rec.relayCode, "", "the record no longer names the old code");
    assert.equal(rec.relaySecret, "", "and the secret is not left behind");

    // The session does not hand back the old code as if it were still live:
    // it says it has none, and the card mints one on the next visit.
    const again = await fetch(`${base}/api/v2/session/${sid}/relay`, {
      headers: { "x-veyra-session-secret": session.sessionSecret }
    });
    assert.equal(again.status, 409, "the disconnected session claims no relay");
    assert.equal((await again.json()).code, "RELAY_DISCONNECTED", "and says it was disconnected, not lost");

    // Pairing again is the visitor reconnecting, so the decision is undone.
    const rep = await fetch(`${base}/api/session/${sid}/relay/unpair`, { method: "POST" });
    assert.equal(rep.status, 403, "still guarded");
    rec.relayCode = code; rec.relaySecret = session.relay.secret;
    const paired = await fetch(`${base}/api/v2/session/${sid}/relay/pair`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-session-secret": session.sessionSecret, "x-veyra-relay-secret": session.relay.secret },
      body: JSON.stringify({ code })
    });
    assert.equal(paired.status, 200);
    assert.equal(sessionManager.peek(sid).relayOff, false, "pairing clears the opt-out");

    // An unknown session is a 404, not a silent success.
    const ghost = await fetch(`${base}/api/session/${"a".repeat(24)}/relay/unpair`, { method: "POST" });
    assert.equal(ghost.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  console.log("relay-disconnect: separating from a relay, not revoking it");
})().catch(error => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
