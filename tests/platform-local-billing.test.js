"use strict";
// Key creation on a server running on this machine must not ask for a billing
// profile: there is nobody to invoice. The requirement stays for every other
// caller, which is what the hosted service relies on.
process.env.VEYRA_ENV = "test";
process.env.VEYRA_TEST_MODE = "true";
process.env.VEYRA_DATA_DIR = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "veyra-local-billing-"));
delete process.env.VEYRA_BILLING_OPTIONAL;
const assert = require("assert");

(async () => {
  const { app } = require("../src/server");
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, init = {}) => {
    const r = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...(init.headers || {}) } });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };

  try {
    const signup = await call("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({ email: `local-billing-${Date.now()}@local.test`, password: "local-test-pass1", name: "Local" }),
    });
    assert.strictEqual(signup.status, 201, "a local account can be created");
    const auth = { authorization: `Bearer ${signup.json.token}` };

    // ---- a local caller is not asked for billing ----
    const overview = await call("/api/platform/overview", { headers: auth });
    assert.strictEqual(overview.status, 200);
    assert.strictEqual(overview.json.billing.status, "not_required", "local callers are not billed");
    assert.strictEqual(overview.json.billing.provider, null);

    // ---- and can issue a key straight away ----
    const workspace = await call("/api/platform/workspaces", { method: "POST", headers: auth, body: JSON.stringify({ name: "Local" }) });
    assert.ok([200, 201].includes(workspace.status), `workspace creation should succeed: ${workspace.status}`);
    const workspaceId = workspace.json?.workspace?.id || workspace.json?.id;
    assert.ok(workspaceId, "workspace id is returned");

    const key = await call(`/api/platform/workspaces/${workspaceId}/keys`, { method: "POST", headers: auth, body: JSON.stringify({ name: "Local key" }) });
    assert.strictEqual(key.status, 201, "a key is created without a billing profile");
    assert.match(String(key.json?.key || ""), /^vyr_live_/, "the key is returned once");

    // ---- the requirement is still enforced elsewhere ----
    // The predicate reads the socket peer, so a non-loopback caller keeps the
    // gate. Checked directly: this process listens on loopback, and every local
    // connection would otherwise look local.
    const { platformBillingWaived } = require("../src/server");
    if (typeof platformBillingWaived === "function") {
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "127.0.0.1" } }), true);
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "::ffff:127.0.0.1" } }), true);
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "::1" } }), true);
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "203.0.113.9" } }), false);
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "10.0.0.4" } }), false);
      // A forwarded header cannot make a remote caller look local.
      assert.strictEqual(platformBillingWaived({ socket: { remoteAddress: "203.0.113.9" }, headers: { "x-forwarded-for": "127.0.0.1" }, ip: "127.0.0.1" }), false);
    }

    console.log("platform-local-billing: all checks passed");
  } finally {
    server.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
