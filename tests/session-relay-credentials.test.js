"use strict";
// Settings shows the relay command, so the browser needs this session's pairing
// code and secret on demand — not only once, in the page that a site refused.
// The secret proves the caller owns the session: a bare session id must never
// hand out a relay credential, because code plus secret lets its holder answer
// requests for that session.
const assert = require("node:assert/strict");

process.env.VEYRA_ENV = "test";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, sessionManager } = require("../src/server");

(async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    const created = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.ok(session.relay?.code && session.relay?.secret, "creation still issues relay credentials");

    const withSecret = key => ({ "x-veyra-session-secret": session.sessionSecret, "x-veyra-requester-key": key });

    // Versioned route: the one the browser actually calls.
    const relayed = await fetch(`${base}/api/v2/session/${session.sessionId}/relay`, { headers: withSecret("relay-read") });
    assert.equal(relayed.status, 200);
    const body = await relayed.json();
    assert.equal(body.ok, true);
    assert.equal(body.code, session.relay.code, "returns the same code creation issued");
    assert.equal(body.secret, session.relay.secret, "returns the same secret creation issued");
    assert.equal(body.connected, false, "nothing is relaying yet");
    assert.match(body.scriptUrl, /^https:\/\/raw\.githubusercontent\.com\/.+\/relay\/veyra-relay\.js$/, "names the script to run");

    // Legacy route behaves the same, as every other session route does.
    const legacy = await fetch(`${base}/api/session/${session.sessionId}/relay`, { headers: withSecret("relay-read-legacy") });
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).code, session.relay.code);

    // A session id alone is not a capability.
    const bare = await fetch(`${base}/api/v2/session/${session.sessionId}/relay`);
    assert.equal(bare.status, 403, "a bare session id is refused");
    assert.equal((await bare.json()).code, "SESSION_SECRET_REQUIRED");

    const wrong = await fetch(`${base}/api/v2/session/${session.sessionId}/relay`, {
      headers: { "x-veyra-session-secret": "x".repeat(session.sessionSecret.length) }
    });
    assert.equal(wrong.status, 403, "a wrong secret is refused");

    // A session without a relay identity says so instead of inventing one.
    const rec = sessionManager.peek(session.sessionId);
    assert.ok(rec, "session is live");
    const savedCode = rec.relayCode, savedSecret = rec.relaySecret;
    rec.relayCode = ""; rec.relaySecret = "";
    const missing = await fetch(`${base}/api/v2/session/${session.sessionId}/relay`, { headers: withSecret("relay-read-missing") });
    assert.equal(missing.status, 409);
    assert.equal((await missing.json()).code, "RELAY_NOT_ISSUED");
    rec.relayCode = savedCode; rec.relaySecret = savedSecret;

    // A closed session has no relay to hand out, and no credentials to leak.
    sessionManager.close(session.sessionId);
    const closed = await fetch(`${base}/api/v2/session/${session.sessionId}/relay`, { headers: withSecret("relay-read-closed") });
    assert.equal(closed.status, 410, "a closed session is refused");
    assert.equal((await closed.json()).code, "SESSION_EXPIRED");

    process.stdout.write("session-relay-credentials: settings can fetch a live session's relay command, and only with its secret\n");
  } finally {
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
