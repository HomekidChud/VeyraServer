"use strict";
// A browser session id must not be a browsing capability on its own.
//
// /api/browser/status used to publish every live tab id to anyone, and a
// caller holding only that id could read and drive the tab, which carries the
// visitor's cookies. These checks pin the two halves of the fix: the public
// status response carries no session list, and a browser-session route needs
// the proxy session that owns the tab as well as the browser id.
const assert = require("node:assert/strict");

process.env.VEYRA_CHROMIUM_ENABLED = "true";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, CFG } = require("../src/server");
const { browserEngine } = require("../src/server");

(async () => {
  assert.equal(CFG.browserEnabled, true);
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    // Create a real proxy session so the browser session has a live owner.
    const sessionResponse = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(sessionResponse.status, 201);
    const session = await sessionResponse.json();
    assert.match(session.sessionId, /^[a-f0-9]{32}$/);
    assert.ok(session.sessionSecret && session.sessionSecret.length >= 32, "session creation issues a session secret");
    assert.ok(session.capabilities?.token, "session creation issues a scoped capability token");
    const secret = { "x-veyra-session-secret": session.sessionSecret };

    // Register a browser tab for that session directly in the engine map.
    const browserId = "b".repeat(32);
    browserEngine.sessions.set(browserId, {
      id: browserId,
      tabId: "tab-1",
      proxySessionId: session.sessionId,
      pages: new Map(),
      page: null,
      canonicalUrl: "https://example.com/",
      title: "Example",
      status: "NORMAL",
      navigationActive: false,
      lastUsed: Date.now(),
      leaseLastSeen: Date.now(),
      leaseExpiresAt: Date.now() + 60000,
      console: [],
      network: [],
      downloads: []
    });

    // 0. The operator report names every live session, so it must be gated.
    const debugResponse = await fetch(`${base}/api/debug/status`);
    assert.equal(debugResponse.status, 403, "/api/debug/status must not be public");
    const debugBody = await debugResponse.json();
    assert.equal(debugBody.code, "ADMIN_REQUIRED");

    // 0b. The relay must not accept the session id as its pairing code, and
    // must require the secret issued with the real code.
    assert.ok(session.relay && session.relay.code && session.relay.secret, "session creation issues a relay code and secret");
    assert.notEqual(session.relay.code, session.sessionId, "relay code must differ from the session id");
    const sidAsCode = await fetch(`${base}/api/relay/status?code=${session.sessionId}`, { headers: { "x-veyra-relay-secret": session.relay.secret } });
    assert.equal(sidAsCode.status, 410, "a session id must not work as a relay code");
    const noSecret = await fetch(`${base}/api/relay/status?code=${session.relay.code}`);
    assert.equal(noSecret.status, 401, "a relay code without its secret must be refused");
    assert.equal((await noSecret.json()).code, "RELAY_SECRET_REQUIRED");
    const paidGate = await fetch(`${base}/api/relay/status?code=${session.relay.code}`, { headers: { "x-veyra-relay-secret": session.relay.secret } });
    // A guest is on the free plan, so identity passes and the paywall answers.
    assert.equal(paidGate.status, 402);
    assert.equal((await paidGate.json()).code, "RELAY_PAYWALL");

    // 1. The public status endpoint must not name the tab.
    const statusResponse = await fetch(`${base}/api/browser/status`);
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.sessionList, undefined, "public status must not expose session ids");
    assert.equal(JSON.stringify(status).includes(browserId), false, "public status must not contain a browser session id");

    // 2. A caller holding only the browser id is refused.
    // 2a. The session id alone must not read session metadata or cookies.
    const bare = await fetch(`${base}/api/session/${session.sessionId}`);
    assert.equal(bare.status, 403, "a session id alone must not read a session");
    assert.equal((await bare.json()).code, "SESSION_SECRET_REQUIRED");
    const withSecret = await fetch(`${base}/api/session/${session.sessionId}`, { headers: secret });
    assert.equal(withSecret.status, 200, "the session secret reads the session");
    const v2 = await fetch(`${base}/api/v2/session/${session.sessionId}`, { headers: secret });
    assert.equal(v2.status, 200, "v2 accepts the session secret");
    assert.equal(v2.headers.get("veyra-api-version"), "2");
    const v2NoSecret = await fetch(`${base}/api/v2/session/${session.sessionId}`);
    assert.equal(v2NoSecret.status, 403, "v2 refuses a bare session id");

    // v3 signs the request; the secret never travels in the header.
    const ts = Date.now(), nonce = "n".repeat(32);
    const bodyDigest = require("node:crypto").createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    const canonical = `GET\n/api/v3/session/${session.sessionId}\n${ts}\n${nonce}\n${bodyDigest}`;
    const signature = require("node:crypto").createHmac("sha256", session.sessionSecret).update(canonical).digest("base64url");
    const v3 = await fetch(`${base}/api/v3/session/${session.sessionId}`, { headers: { "x-veyra-timestamp": String(ts), "x-veyra-nonce": nonce, "x-veyra-signature": signature } });
    assert.equal(v3.status, 200, "v3 accepts a signed request");
    const replay = await fetch(`${base}/api/v3/session/${session.sessionId}`, { headers: { "x-veyra-timestamp": String(ts), "x-veyra-nonce": nonce, "x-veyra-signature": signature } });
    assert.equal(replay.status, 403, "v3 refuses a replayed nonce");
    const v4 = await fetch(`${base}/api/v4/session/${session.sessionId}`, { headers: { "x-veyra-capability": session.capabilities.token } });
    assert.equal(v4.status, 200, "v4 accepts a scoped capability token");
    const v4Bare = await fetch(`${base}/api/v4/session/${session.sessionId}`);
    assert.equal(v4Bare.status, 403, "v4 refuses a bare session id");

    const alone = await fetch(`${base}/api/browser/session/${browserId}?summary=1`);
    assert.equal(alone.status, 404, "browser id alone must not read a tab");
    const aloneBody = await alone.json();
    assert.equal(aloneBody.code, "BROWSER_SESSION_NOT_FOUND");
    assert.equal(JSON.stringify(aloneBody).includes(session.sessionId), false, "the refusal must not leak the owner id");

    // 3. A wrong owner id is refused the same way.
    const wrong = await fetch(`${base}/api/browser/session/${browserId}?summary=1`, {
      headers: { "x-veyra-proxy-session": "0".repeat(32) }
    });
    assert.equal(wrong.status, 404);

    // 4. The owner can still read the tab.
    const owner = await fetch(`${base}/api/browser/session/${browserId}?summary=1`, {
      headers: { "x-veyra-proxy-session": session.sessionId, ...secret }
    });
    assert.equal(owner.status, 200, "the owning proxy session must still be able to read its tab");
    const ownerBody = await owner.json();
    assert.equal(ownerBody.session.id, browserId);
    assert.equal("proxySessionId" in ownerBody.session, false, "the response must not echo the owner id");

    // 5. The query form exists only for responses a browser loads without a
    // custom header, so it must work on the screenshot path.
    const screenshot = await fetch(`${base}/api/browser/session/${browserId}/screenshot?proxySessionId=${session.sessionId}`, { headers: secret });
    assert.notEqual(screenshot.status, 404, "the owner query form must pass the ownership check");

    browserEngine.sessions.delete(browserId);
    await fetch(`${base}/api/session/${session.sessionId}`, { method: "DELETE", headers: secret });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log("VeyraServer browser-session ownership checks passed");
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
