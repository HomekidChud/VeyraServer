"use strict";
const assert = require("assert");
const fs = require("fs"), os = require("os"), path = require("path");
const { ServerRegistry } = require("../src/core/server-registry");

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-registry-"));
  const reg = new ServerRegistry({ dataDir: dir });
  await reg.ready();
  assert.deepEqual(reg.publicView().servers, []);
  await reg.update({ strategy: "round-robin", servers: [
    { name: "B", url: "https://b.fly.dev/", kind: "fly", priority: 20 },
    { name: "A", url: "https://a.onrender.com", kind: "render", priority: 10 },
    { name: "Off", url: "https://off.example", enabled: false },
    { name: "Local", url: "http://localhost:10000", kind: "local" }
  ] });
  const view = reg.publicView();
  assert.deepEqual(view.servers.map(s => s.name), ["A", "B"], "sorted, disabled and local hidden");
  assert.equal(view.strategy, "round-robin");
  assert.equal(view.revision, 1);
  await assert.rejects(reg.update({ servers: [{ url: "http://evil.example" }] }), e => e.code === "SERVERS_BAD_URL");
  await assert.rejects(reg.update({ servers: [{ url: "https://x.example" }, { url: "https://x.example/" }] }), e => e.code === "SERVERS_DUPLICATE");
  const again = new ServerRegistry({ dataDir: dir });
  await again.ready();
  assert.equal(again.state.servers.length, 4, "persists across restarts");
  console.log("server-registry ok");
})().catch(e => { console.error(e); process.exit(1); });
