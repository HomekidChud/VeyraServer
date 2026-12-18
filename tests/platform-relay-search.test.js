"use strict";
// /api/v1/search and /api/v1/discover may name a paired relay. The query is then
// run by that relay (Google read from the visitor's own Chrome) instead of by
// Veyra's address or the Programmable Search API, and a relay that is named but
// not running is an error, never a quiet fallback.
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
process.env.VEYRA_ENV = "test";
process.env.VEYRA_TEST_MODE = "true";
process.env.VEYRA_FRONTEND_URL = "https://example.com/web/";
process.env.VEYRA_DEV_CONFIG_API = "false";
process.env.VEYRA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-platform-relay-"));
const { app, deviceEgress, subscriptions } = require("../src/server");
subscriptions.describe = () => ({ plan: "admin", label: "Administrator", relay: true, admin: true, sessionMinutes: null });

(async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const json = async (p, init = {}) => { const r = await fetch(base + p, { ...init, headers: { "content-type": "application/json", ...(init.headers || {}) } }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  try {
    const email = `relayv1-${Date.now()}@example.com`;
    const signup = await json("/api/auth/signup", { method: "POST", body: JSON.stringify({ email, password: "RelayV1Test2026!", name: "R" }) });
    const auth = { Authorization: `Bearer ${signup.body.token}` };
    await json("/api/platform/billing/setup", { method: "POST", headers: auth, body: JSON.stringify({ billingEmail: email }) });
    const ws = (await json("/api/platform/workspaces", { method: "POST", headers: auth, body: JSON.stringify({ name: "Relay WS" }) })).body.workspace;
    const kc = await json(`/api/platform/workspaces/${ws.id}/keys`, { method: "POST", headers: auth, body: JSON.stringify({ name: "Relay key" }) }); const key = kc.body.key;
    const keyAuth = { Authorization: `Bearer ${key}` };

    const created = await (await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const code = created.relay.code, secret = created.relay.secret;
    const relayHeaders = { ...keyAuth, "x-veyra-relay-code": code, "x-veyra-relay-secret": secret };

    // Named relay that is not running: refused, not answered from Veyra's address.
    const offline = await json("/api/v1/search?q=shops", { headers: relayHeaders });
    assert.equal(offline.status, 503, JSON.stringify(offline.body));
    assert.equal(offline.body.code, "RELAY_NOT_CONNECTED");

    // Wrong secret: refused.
    const wrong = await json("/api/v1/search?q=shops", { headers: { ...relayHeaders, "x-veyra-relay-secret": "nope" } });
    assert.ok([401, 410].includes(wrong.status), "a wrong relay secret is refused");

    // Running relay: the relay fetches Google, results come from its page.
    delete app.locals.veyraWebSearch;
    deviceEgress.markSeen(code);
    const seen = [];
    deviceEgress.fetchFor = c => async (url) => {
      seen.push(String(url));
      return new Response('<html><body><div class="g"><a href="https://www.stdavidscardiff.com/shops"><h3>Shops in Cardiff | St David\'s</h3></a></div></body></html>', { status: 200, headers: { "content-type": "text/html" } });
    };
    const ok = await json("/api/v1/search?q=shops+cardiff", { headers: relayHeaders });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.viaRelay, true, "the reply says the relay carried the query");
    assert.ok(seen.length > 0, "the relay made the provider request");

    // No relay named: unchanged behaviour, never claims the relay.
    app.locals.veyraWebSearch = { async search() { return { provider: "fake", results: [{ url: "https://plain.example/x", title: "x" }] }; } };
    const plain = await json("/api/v1/search?q=plain", { headers: keyAuth });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.viaRelay, false);
  } finally { await new Promise(r => server.close(r)); }
  console.log("Platform relay search checks passed");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
