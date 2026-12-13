"use strict";

/**
 * Opening a pairing link must end in the app browsing through the relay, not in
 * a page of instructions. These checks cover the two halves of that handoff:
 * the /relay page points at the app with the pairing, and the pair endpoint
 * lets a new session adopt a relay that is already running.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-pair-"));
const origin = "https://pair-test.example";
Object.assign(process.env, {
  VEYRA_ENV: "test", NODE_ENV: "test", VEYRA_TEST_MODE: "true",
  VEYRA_DATA_DIR: dir, VEYRA_ALLOW_SIGNUP: "true", VEYRA_SIGNUP_KEY: "pair-fixture",
  VEYRA_ADMIN_EMAILS: "relay-admin@example.com",
  VEYRA_ADMIN_TOKEN: "pair-fixture-admin-token",
  FRONTEND_ORIGIN: origin, GATE_ENABLED: "false",
  MONGODB_URI: "", VEYRA_CHROMIUM_ENABLED: "false",
  VEYRA_FRONTEND_URL: "https://app.example.test/web/"
});

(async () => {
  const { app } = require("../src/server");
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (route, { json, method, ...headers } = {}) => {
    const opts = { method: method || (json ? "POST" : "GET"), headers: { Origin: origin, "Content-Type": "application/json", ...headers } };
    if (json) opts.body = JSON.stringify(json);
    const response = await fetch(`${base}${route}`, opts);
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return [response.status, body, response.headers];
  };

  try {
    const credentials = { email: "relay-admin@example.com", password: "PairFixture7!" };
    const [signupStatus, signupBody] = await request("/api/auth/signup", { json: { ...credentials, signupKey: "pair-fixture" }, "X-Veyra-Admin-Token": "pair-fixture-admin-token" });
    assert.equal(signupStatus, 201, `admin account signs up: ${JSON.stringify(signupBody)}`);
    const [loginStatus, login] = await request("/api/auth/login", { json: credentials });
    assert.equal(loginStatus, 200);
    assert.equal(login.user.role, "admin", "the fixture account is an administrator, so relay is allowed");
    const auth = { Authorization: `Bearer ${login.token}` };

    // The pairing page hands the fragment to the app instead of printing commands.
    const [pageStatus, page] = await request("/relay");
    assert.equal(pageStatus, 200);
    assert.ok(String(page).includes("https://app.example.test/web/browse"), "the page targets the browser, not the app's landing page");
    assert.equal(String(page).includes("/web/web/"), false, "the app path is joined once, not twice");
    assert.ok(String(page).includes("#relay="), "the pairing is carried in the fragment the app reads");
    assert.equal(/veyra-relay\.js --code/.test(String(page)), false, "the page no longer prints the run command");
    assert.equal(/<script[^>]+src=/i.test(String(page)), false, "the handoff page loads no external script");
    assert.equal(/fetch\(|XMLHttpRequest|sendBeacon/i.test(String(page)), false, "the handoff page never sends the secret anywhere");

    const [ownStatus, own] = await request("/api/session", { ...auth, json: {} });
    assert.equal(ownStatus, 201);
    assert.match(own.relay.code, /^[A-Za-z0-9_-]{16,}$/, "the session mints a relay code");

    const [targetStatus, target] = await request("/api/session", { ...auth, json: {} });
    assert.equal(targetStatus, 201);

    const pairRoute = `/api/session/${target.sessionId}/relay/pair`;
    const [wrongStatus, wrong] = await request(pairRoute, { ...auth, json: { code: own.relay.code }, "X-Veyra-Relay-Secret": "x".repeat(own.relay.secret.length) });
    assert.equal(wrongStatus, 401, "a wrong secret cannot pair");
    assert.equal(wrong.code, "RELAY_SECRET_REQUIRED");

    const [missingStatus] = await request(`/api/session/${target.sessionId}/relay/pair`, { ...auth, json: { code: "nope" }, "X-Veyra-Relay-Secret": own.relay.secret });
    assert.equal(missingStatus, 400, "a malformed code is refused before any pairing");

    const [ghostStatus, ghost] = await request(`/api/session/${target.sessionId}/relay/pair`, { ...auth, json: { code: "a".repeat(24) }, "X-Veyra-Relay-Secret": own.relay.secret });
    assert.equal(ghostStatus, 410, "a code with no live session is refused");
    assert.equal(ghost.code, "RELAY_SESSION_GONE");

    const [unknownSession] = await request("/api/session/not-a-session/relay/pair", { ...auth, json: { code: own.relay.code }, "X-Veyra-Relay-Secret": own.relay.secret });
    assert.equal(unknownSession, 404, "pairing needs a live caller session");

    const [pairedStatus, paired] = await request(pairRoute, { ...auth, json: { code: own.relay.code }, "X-Veyra-Relay-Secret": own.relay.secret });
    assert.equal(pairedStatus, 200, "the pairing link pairs the new session");
    assert.equal(paired.paired, true);
    assert.equal(paired.code, own.relay.code);

    // The app upgrades session routes to /api/v2 once it holds the secret, so
    // the versioned spelling is the one a pairing link actually calls. It used
    // to miss the route and answer "Unknown Veyra API route".
    const [versionedStatus, versioned] = await request(`/api/v2/session/${target.sessionId}/relay/pair`, {
      ...auth, json: { code: own.relay.code },
      "X-Veyra-Relay-Secret": own.relay.secret,
      "X-Veyra-Session-Secret": target.sessionSecret
    });
    assert.equal(versionedStatus, 200, "the versioned pairing route the app calls resolves");
    assert.equal(versioned.paired, true);

    // Pairing a different relay must replace the session's old one, not leave
    // Settings handing back the previous code. An incognito session gives a
    // live, non-permanent code for an admin account, so this also proves the
    // account-identity upgrade does not overwrite a deliberate pairing.
    const [otherStatus, other] = await request("/api/session", { ...auth, json: { incognito: true } });
    assert.equal(otherStatus, 201);
    assert.notEqual(other.relay.code, own.relay.code, "the second relay has its own code");
    const [replaceStatus] = await request(`/api/v2/session/${target.sessionId}/relay/pair`, {
      ...auth, json: { code: other.relay.code },
      "X-Veyra-Relay-Secret": other.relay.secret,
      "X-Veyra-Session-Secret": target.sessionSecret
    });
    assert.equal(replaceStatus, 200, "a session can pair a different live relay");
    const [replacedCode, replaced] = await request(`/api/v2/session/${target.sessionId}/relay`, {
      ...auth, "X-Veyra-Session-Secret": target.sessionSecret
    });
    assert.equal(replacedCode, 200);
    assert.equal(replaced.code, other.relay.code, "Settings reads back the relay that was actually paired");
    assert.notEqual(replaced.code, own.relay.code, "the previous relay is not resurrected");

    const [statusCode, status] = await request(`/api/relay/status?code=${encodeURIComponent(own.relay.code)}&secret=${encodeURIComponent(own.relay.secret)}`);
    assert.equal(statusCode, 200, "the paired relay answers for the code");
    assert.equal(status.relay, true);

    // Free callers still hit the paywall rather than pairing.
    const [freeStatus, freeSession] = await request("/api/session", { json: {} });
    assert.equal(freeStatus, 201);
    const [paywallStatus, paywall] = await request(`/api/session/${freeSession.sessionId}/relay/pair`, { json: { code: freeSession.relay.code }, "X-Veyra-Relay-Secret": freeSession.relay.secret });
    assert.equal(paywallStatus, 402, "a plan without relay cannot pair");
    assert.equal(paywall.code, "RELAY_PAYWALL");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().then(
  () => console.log("relay pairing: the link hands the pairing to the app and the app adopts it"),
  error => { console.error(error); process.exitCode = 1; }
);
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
