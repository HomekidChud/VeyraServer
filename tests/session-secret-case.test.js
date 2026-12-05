"use strict";
// Regression: the session-secret guard must match routes the way Express does.
//
// requestSessionSid() used case-sensitive regexes, so /api/SESSION/<sid>/cookies
// (or /API/Session/<sid>/close) reached the handler with no secret check, and a
// leaked session id alone could read the cookie jar or drive the session. The
// patterns are case-insensitive now; this test pins both spellings.
const assert = require("node:assert/strict");
const { app } = require("../src/server");

(async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const created = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(created.status, 201);
    const session = await created.json();
    const sid = session.sessionId;

    for (const path of [`/api/session/${sid}/cookies`, `/api/SESSION/${sid}/cookies`, `/API/Session/${sid}/cookies`]) {
      const noSecret = await fetch(`${base}${path}`);
      assert.equal(noSecret.status, 403, `${path} without a secret must be refused`);
      const body = await noSecret.text();
      assert.match(body, /SESSION_SECRET_REQUIRED|session secret/i, `${path} must fail with SESSION_SECRET_REQUIRED`);
      const withSecret = await fetch(`${base}${path}`, { headers: { "x-veyra-session-secret": session.sessionSecret } });
      assert.ok(withSecret.status < 400, `${path} with the secret must be allowed (got ${withSecret.status})`);
    }
    console.log("session-secret-case: ok");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
