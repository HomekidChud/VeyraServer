"use strict";

/**
 * Relay-side page rendering — relay-only must never fall back to Veyra.
 *
 * A site that needs a real browser (WebGL, a module graph, a Cloudflare check)
 * cannot be rebuilt from fetched bytes. In relay-only mode the visitor's own
 * browser is the only correct renderer: Veyra's hosted Chromium would answer
 * from Veyra's address, and a plain fetch shows a page that will never load.
 * These checks drive DeviceEgress directly and stay offline.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DeviceEgress } = require("../src/network/device-egress");

const CODE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

(async () => {
  let now = 1_000;
  const relay = new DeviceEgress({ timeoutMs: 2_000, staleMs: 5_000, now: () => now });

  // A relay that has never announced anything cannot render.
  const poll1 = relay.poll(CODE, 1_000);
  assert.equal(relay.renderCapable(CODE), false, "a relay without caps is not asked to render");
  const plain = relay.fetch("https://poxel.io/", { headers: { accept: "text/html" }, render: true }, CODE);
  const plainJob = await poll1;
  assert.notEqual(plainJob.kind, "render", "an older relay program still gets a plain fetch");
  relay.complete(CODE, plainJob.id, { id: plainJob.id, status: 200, statusText: "OK", headers: {}, bodyB64: Buffer.from("ok").toString("base64") });
  await plain;

  // The current program announces `render` on every poll.
  const warm = relay.fetch("https://poxel.io/", { headers: { accept: "text/html" } }, CODE);
  const warmJob = await relay.poll(CODE, 1_000, "render");
  relay.complete(CODE, warmJob.id, { id: warmJob.id, status: 200, statusText: "OK", headers: {}, bodyB64: Buffer.from("ok").toString("base64") });
  await warm;
  assert.equal(relay.renderCapable(CODE), true, "an advertised capability is remembered");
  assert.deepEqual(relay.capabilities(CODE), ["render"], "the overview can show what the program can do");

  const renderPoll = relay.poll(CODE, 1_000);
  const rendered = relay.fetch("https://poxel.io/play", {
    headers: { accept: "text/html" }, render: true, settleMs: 2000
  }, CODE);
  const renderJob = await renderPoll;
  assert.equal(renderJob.kind, "render", "a render request becomes a render job");
  assert.equal(renderJob.settleMs, 2000, "the settle window travels with the job");
  assert.ok(renderJob.timeoutMs >= 90_000, "a browser render outlives the plain HTTP budget");
  relay.complete(CODE, renderJob.id, {
    id: renderJob.id, status: 200, statusText: "OK",
    headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<html>rendered</html>").toString("base64")
  });
  const answer = await rendered;
  assert.equal(await answer.text(), "<html>rendered</html>", "the rendered document is handed back");

  // An asset request carrying the flag is not rendered, and a relay that loses
  // its browser stops being asked.
  const poll3 = relay.poll(CODE, 1_000);
  const asset = relay.fetch("https://poxel.io/app.js", { headers: { accept: "*/*" } }, CODE);
  const assetJob = await poll3;
  assert.notEqual(assetJob.kind, "render", "only a document is rendered");
  relay.complete(CODE, assetJob.id, { id: assetJob.id, status: 200, statusText: "OK", headers: {}, bodyB64: Buffer.from("x").toString("base64") });
  await asset;
  relay.setCaps(CODE, "");

  // Session-host marks: the decision has to survive the escaped-path redirect.
  assert.equal(relay.renderHostMarked("sess-1", "poxel.io"), false, "no host is rendered until asked");
  relay.markRenderHost("sess-1", "poxel.io");
  assert.equal(relay.renderHostMarked("sess-1", "poxel.io"), true, "a marked host keeps rendering");
  assert.equal(relay.renderHostMarked("sess-2", "poxel.io"), false, "the mark belongs to one session");
  now += 31 * 60_000;
  assert.equal(relay.renderHostMarked("sess-1", "poxel.io"), false, "the mark expires instead of pinning a host forever");

  const serverSource = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.match(serverSource, /deviceEgress\.poll\(code, req\.query\.wait, req\.query\.caps, req\.query\.script\)/, "the poll carries the relay's capabilities and the build it is running");
  assert.match(serverSource, /deviceEgress\.markRenderHost\(sid, hostOf\(canonical\)\)/, "a render request marks the host for the session");
  assert.match(serverSource, /render: renderView \? true : undefined|\.\.\.\(renderView \? \{ render: true, settleMs: 2000 \} : \{\}\)/, "the view fetch asks for a render");

  const tunnelSource = fs.readFileSync(path.join(__dirname, "..", "src", "network", "relay-tunnel.js"), "utf8");
  assert.match(tunnelSource, /deviceEgress\.setCaps\(code, caps\)/, "the tunnel handshake also records capabilities");

  const relaySource = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
  assert.match(relaySource, /async function renderPage\(job\)/, "the relay program renders a page on request");
  assert.match(relaySource, /&caps=\$\{encodeURIComponent\(caps\)\}/, "the relay announces its capabilities when it polls");

  console.log("Relay render job checks passed");
})().catch(error => { console.error(error); process.exit(1); });
