"use strict";
// Two things the relay app needs from the server that only make sense together:
// the list of VPN exits this session could use, and a way to hand a file back to
// Veyra. Both are answered for the session behind a relay code, because the
// machine that holds the tunnel is not the machine holding the browser session.
const assert = require("node:assert/strict");

process.env.VEYRA_ENV = "test";
process.env.VEYRA_DEV_CONFIG_API = "false";
const { app, subscriptions } = require("../src/server");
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
    const code = session.relay.code;
    const secret = session.relay.secret;
    assert.ok(code && secret, "a pairing carries a code and a secret");

    // The secret is what proves the program is the one that was paired.
    const wrong = await fetch(`${base}/api/relay/vpn?code=${encodeURIComponent(code)}`, {
      headers: { "x-veyra-relay-secret": "not-the-secret" }
    });
    assert.equal(wrong.status, 401, "a wrong secret is refused");

    const exits = await fetch(`${base}/api/relay/vpn?code=${encodeURIComponent(code)}`, {
      headers: { "x-veyra-relay-secret": secret }
    });
    assert.equal(exits.status, 200);
    const catalogue = await exits.json();
    assert.equal(catalogue.ok, true);
    assert.ok(Array.isArray(catalogue.profiles), "every exit is listed");
    assert.equal(typeof catalogue.connected, "boolean");
    assert.ok("enabled" in catalogue);

    // Connecting an exit this server does not offer is refused, not guessed at.
    const unknown = await fetch(`${base}/api/relay/vpn/connect?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-relay-secret": secret },
      body: JSON.stringify({ profileId: "no-such-exit" })
    });
    assert.ok([400, 404, 503].includes(unknown.status), "an unknown exit is refused");
    assert.notEqual(unknown.status, 200, "and nothing is connected");

    // A handoff: bytes in, a link out, the same bytes back.
    const payload = Buffer.from("veyra handoff test payload");
    const posted = await fetch(`${base}/api/relay/share?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-veyra-relay-secret": secret,
        "x-veyra-relay-file": JSON.stringify({ name: "note.txt", type: "text", size: payload.length })
      },
      body: payload
    });
    assert.equal(posted.status, 200);
    const share = await posted.json();
    assert.equal(share.ok, true);
    assert.equal(share.name, "note.txt");
    assert.equal(share.size, payload.length);
    assert.ok(share.expiresAt > Date.now(), "a handoff expires rather than living forever");

    const fetched = await fetch(share.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(Buffer.from(await fetched.arrayBuffer()).toString(), payload.toString());

    // A name cannot climb out of the link.
    const sneaky = await fetch(`${base}/api/relay/share?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-veyra-relay-secret": secret,
        "x-veyra-relay-file": JSON.stringify({ name: "../../etc/passwd" })
      },
      body: payload
    });
    assert.equal((await sneaky.json()).name.includes("/"), false, "the stored name has no path in it");

    // An empty upload is a mistake, not a file.
    const empty = await fetch(`${base}/api/relay/share?code=${encodeURIComponent(code)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-veyra-relay-secret": secret, "x-veyra-relay-file": "{}" },
      body: Buffer.alloc(0)
    });
    assert.equal(empty.status, 400);

    console.log("relay-handoff: ok");
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exit(1); });
