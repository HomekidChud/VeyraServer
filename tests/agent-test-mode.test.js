"use strict";

/**
 * The agent test credential is a server-held secret, not a client claim. It may
 * mint a relay-entitled session for review work, but it must not sign anyone
 * in, grant an administrator role, or accept a query string as proof.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-agent-test-"));
const origin = "https://agent-test.example";
const token = "agent-test-".padEnd(64, "x");
Object.assign(process.env, {
  VEYRA_ENV: "test", NODE_ENV: "test",
  VEYRA_DATA_DIR: dir, GATE_ENABLED: "false",
  FRONTEND_ORIGIN: origin, MONGODB_URI: "",
  VEYRA_CHROMIUM_ENABLED: "false",
  VEYRA_AGENT_TEST_TOKEN: token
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
    return [response.status, body];
  };

  try {
    const [freeStatus, free] = await request("/api/session", { json: {} });
    assert.equal(freeStatus, 201);
    assert.equal(free.plan.plan, "free", "a caller without the token stays on Free");
    assert.equal(free.plan.relay, false);

    const [lieStatus, lie] = await request("/api/session", {
      json: {}, "User-Agent": "Perplexity", "X-Veyra-Agent": "true"
    });
    assert.equal(lieStatus, 201);
    assert.equal(lie.plan.plan, "free", "a user-agent or client label is not proof");

    const [queryStatus, query] = await request(`/api/session?agentTest=${encodeURIComponent(token)}`, { json: {} });
    assert.equal(queryStatus, 201);
    assert.equal(query.plan.plan, "free", "a query string cannot carry the test credential");

    const [wrongStatus, wrong] = await request("/api/session", {
      json: {}, "X-Veyra-Agent-Test": "x".repeat(token.length)
    });
    assert.equal(wrongStatus, 201);
    assert.equal(wrong.plan.plan, "free", "a wrong secret is just a normal guest");

    const [testStatus, test] = await request("/api/session", { json: {}, "X-Veyra-Agent-Test": token });
    assert.equal(testStatus, 201);
    assert.equal(test.guest, true, "the test session is not attached to an account");
    assert.equal(test.plan.plan, "agent-test");
    assert.equal(test.plan.relay, true, "the test session may use relay");
    assert.equal(test.plan.admin, false, "the test session is not an administrator");
    assert.equal(test.sessionLimitSource, "agent-test");
    assert.equal(test.timeLimitMs, 10 * 60 * 1000, "the test session starts with a ten-minute limit");

    const [relayStatus, relay] = await request(
      `/api/relay/status?code=${encodeURIComponent(test.relay.code)}&secret=${encodeURIComponent(test.relay.secret)}`
    );
    assert.equal(relayStatus, 200, "the test session's relay credential is accepted");
    assert.equal(relay.plan, "agent-test");
    assert.equal(relay.relay, true);

    const [adminStatus, admin] = await request("/api/admin/session-policy", {
      "X-Veyra-Agent-Test": token
    });
    assert.equal(adminStatus, 403, "the test token cannot stand in for an admin credential");
    assert.equal(admin.code, "ADMIN_REQUIRED");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().then(
  () => console.log("agent test mode: server-held token grants relay review only"),
  error => { console.error(error); process.exitCode = 1; }
);
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
