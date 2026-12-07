"use strict";
// Two browser-lane gaps, pinned.
//
// 1. The DevTools panel speaks to Fast Proxy pages through an in-page runtime.
//    A streamed Chromium tab had no such channel, so every panel call answered
//    404 and the panel stayed empty. The same runtime is now installed into the
//    remote page and reached through POST /api/browser/session/:sid/devtools.
// 2. Chrome extensions were emulated as content scripts. They only get real
//    chrome.* APIs when the browser process loads them, which needs a package
//    on disk and a persistent profile. These checks cover the packaging rules
//    (path traversal, size caps, manifest requirement) and the extracted tree.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const chromiumExtensions = require("../src/browser/extensions");

const MANIFEST = JSON.stringify({ manifest_version: 3, name: "Probe", version: "2.1.0" });

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "veyra-ext-test-"));
}

test("extension packaging rejects traversal, oversize bundles, and missing manifests", () => {
  const root = tempRoot();
  try {
    const { dirs, details } = chromiumExtensions.materializeSessionExtensions([
      { name: "Good", files: { "manifest.json": MANIFEST, "scripts/probe.js": "document.title = 'x';" } },
      { name: "Traversal", files: { "manifest.json": MANIFEST, "../../etc/passwd": "nope" } },
      { name: "Empty", files: {} },
      { name: "NoManifest", files: { "scripts/probe.js": "1;" } },
      { name: "Absolute", files: { "manifest.json": MANIFEST, "/tmp/escape.js": "1;" } }
    ], root);

    // "Absolute" is sanitized into a relative path rather than rejected, so the
    // check below is that nothing lands outside the package directory.
    assert.equal(dirs.length, 2, "well-formed packages are written, malformed ones are not");
    const probeDir = details.find(item => item.name === "Probe").path;
    assert.equal(fs.readFileSync(path.join(probeDir, "manifest.json"), "utf8"), MANIFEST);
    assert.equal(fs.readFileSync(path.join(probeDir, "scripts", "probe.js"), "utf8"), "document.title = 'x';");
    const absoluteDir = dirs.find(dir => fs.existsSync(path.join(dir, "tmp", "escape.js")));
    assert.equal(fs.readFileSync(path.join(absoluteDir, "tmp", "escape.js"), "utf8"), "1;");
    assert.equal(fs.existsSync("/tmp/escape.js"), false, "an absolute key never escapes the package directory");
    for (const dir of dirs) assert.ok(dir.startsWith(root + path.sep), "every package stays under the store root");

    const good = details.find(item => item.name === "Probe");
    assert.equal(good.ok, true);
    assert.equal(good.version, "2.1.0");
    for (const name of ["Traversal", "Empty", "NoManifest"]) {
      const row = details.find(item => item.name === name);
      assert.ok(row, `${name} is reported back to the caller`);
      assert.equal(row.ok, false);
      assert.ok(row.reason, `${name} explains why it was dropped`);
    }
    assert.match(details.find(item => item.name === "Traversal").reason, /unsafe file path/);
    assert.match(details.find(item => item.name === "NoManifest").reason, /manifest\.json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("extension packaging accepts Tampermonkey-sized bundles and still refuses oversize ones", () => {
  const root = tempRoot();
  try {
    assert.ok(chromiumExtensions.MAX_BYTES_PER_EXTENSION >= 8 * 1024 * 1024, "per-package cap fits Tampermonkey");
    assert.ok(chromiumExtensions.MAX_TOTAL_BYTES >= 16 * 1024 * 1024, "total guard leaves room for a large package");

    const big = "x".repeat(5 * 1024 * 1024);
    const accepted = chromiumExtensions.materializeSessionExtensions([
      { name: "Tampermonkey-sized", files: { "manifest.json": MANIFEST, "background.js": big } }
    ], root);
    assert.equal(accepted.dirs.length, 1, "a 5 MB extension is written for Chromium");
    assert.equal(accepted.details[0].ok, true);

    const huge = "x".repeat(17 * 1024 * 1024);
    const refused = chromiumExtensions.materializeSessionExtensions([
      { name: "TooBig", files: { "manifest.json": MANIFEST, "background.js": huge } }
    ], root);
    assert.equal(refused.dirs.length, 0, "a package over 16 MB is still refused");
    assert.match(refused.details[0].reason, /larger than 16 MB/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("identical extension bundles reuse one content-addressed directory and decode data URLs", () => {
  const root = tempRoot();
  try {
    const files = {
      "manifest.json": MANIFEST,
      "icon.png": `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`,
      "bg.js": "data:text/javascript," + encodeURIComponent("self.ready = true;")
    };
    const first = chromiumExtensions.materializeSessionExtensions([{ name: "Probe", files }], root);
    const second = chromiumExtensions.materializeSessionExtensions([{ name: "Probe", files }], root);
    assert.equal(first.dirs.length, 1);
    assert.deepEqual(second.dirs, first.dirs, "the same package resolves to the same directory");
    assert.equal(fs.readFileSync(path.join(first.dirs[0], "icon.png"), "utf8"), "png-bytes");
    assert.equal(fs.readFileSync(path.join(first.dirs[0], "bg.js"), "utf8"), "self.ready = true;");
    assert.equal(fs.readdirSync(root).length, 1, "one directory per digest");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("operator-configured extension directories are only offered when they hold a manifest", () => {
  const good = tempRoot();
  const empty = tempRoot();
  const previous = process.env.VEYRA_CHROMIUM_EXTENSIONS;
  try {
    fs.writeFileSync(path.join(good, "manifest.json"), MANIFEST);
    process.env.VEYRA_CHROMIUM_EXTENSIONS = [good, empty, path.join(good, "missing")].join(path.delimiter);
    assert.deepEqual(chromiumExtensions.configuredExtensionDirs(), [good]);
  } finally {
    if (previous === undefined) delete process.env.VEYRA_CHROMIUM_EXTENSIONS;
    else process.env.VEYRA_CHROMIUM_EXTENSIONS = previous;
    fs.rmSync(good, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("prune keeps fresh bundles and anything still in use", () => {
  const root = tempRoot();
  try {
    const { dirs } = chromiumExtensions.materializeSessionExtensions([{ name: "Probe", files: { "manifest.json": MANIFEST } }], root);
    const stale = path.join(root, "stale-digest");
    fs.mkdirSync(stale);
    const old = Date.now() - 30 * 24 * 3600 * 1000;
    fs.utimesSync(stale, new Date(old), new Date(old));
    chromiumExtensions.prune(root, [], 7 * 24 * 3600 * 1000);
    assert.deepEqual(fs.readdirSync(root), [path.basename(dirs[0])], "only the aged, unused bundle is removed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("chromium devtools calls run through the installed page runtime", async () => {
  const { BrowserEngine } = require("../src/browser/browser-engine");
  const engine = new BrowserEngine({}, async () => {});
  const seen = [];
  const page = {
    isClosed: () => false,
    evaluate: async (fn, arg) => {
      if (arg === undefined) return true; // runtime already present
      seen.push(arg[0]);
      return { ok: true, result: { method: arg[0], params: arg[1] } };
    },
    addScriptTag: async () => {}
  };
  engine.sessions.set("s1", { id: "s1", page, console: [], network: [], lastUsed: 0 });

  const result = await engine.devtools("s1", "dom.children", { id: 4, depth: 2 });
  assert.deepEqual(result, { method: "dom.children", params: { id: 4, depth: 2 } });
  assert.deepEqual(seen, ["dom.children"]);

  await assert.rejects(() => engine.devtools("missing", "page.info"), /Browser session not found|not found/i);
});

test("console and network panels are answered from the session streams", async () => {
  const { BrowserEngine } = require("../src/browser/browser-engine");
  const engine = new BrowserEngine({}, async () => {});
  let evaluated = 0;
  const page = { isClosed: () => false, evaluate: async () => { evaluated += 1; return true; }, addScriptTag: async () => {} };
  engine.sessions.set("s2", {
    id: "s2",
    page,
    console: [{ time: "t1", level: "error", message: "boom" }],
    network: [{ time: "t2", type: "response", method: "GET", url: "https://example.com/", status: 200, resourceType: "document", headers: { "content-type": "text/html" } }],
    lastUsed: 0
  });
  const logs = await engine.devtools("s2", "logs.get");
  assert.equal(evaluated, 0, "the page is not touched for logs");
  assert.deepEqual(logs.console, [{ time: "t1", level: "error", message: "boom", url: "", line: 0, column: 0 }]);
  assert.equal(logs.network[0].status, 200);
  assert.equal(logs.network[0].url, "https://example.com/");
});

test("the devtools route needs the owning proxy session and returns the runtime result", async () => {
  process.env.VEYRA_CHROMIUM_ENABLED = "true";
  process.env.VEYRA_DEV_CONFIG_API = "false";
  const { app } = require("../src/server");
  const { browserEngine } = require("../src/server");

  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const session = await (await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const browserId = "d".repeat(32);
    const page = {
      isClosed: () => false,
      evaluate: async (fn, arg) => (arg === undefined ? true : { ok: true, result: { url: "https://example.com/", nodes: 23 } }),
      addScriptTag: async () => {}
    };
    browserEngine.sessions.set(browserId, {
      id: browserId, tabId: "tab-dt", proxySessionId: session.sessionId, page,
      pages: new Set([page]), canonicalUrl: "https://example.com/", title: "Example", status: "NORMAL",
      navigationActive: false, lastUsed: Date.now(), leaseLastSeen: Date.now(), leaseExpiresAt: Date.now() + 60000,
      console: [], network: [], downloads: []
    });

    const prove = {
      "content-type": "application/json",
      "x-veyra-session-secret": session.sessionSecret,
      "x-veyra-proxy-session": session.sessionId
    };
    const okResponse = await fetch(`${base}/api/browser/session/${browserId}/devtools`, {
      method: "POST", headers: prove, body: JSON.stringify({ method: "page.info", params: {} })
    });
    assert.equal(okResponse.status, 200);
    const okBody = await okResponse.json();
    assert.deepEqual(okBody.result, { url: "https://example.com/", nodes: 23 });

    const anonymous = await fetch(`${base}/api/browser/session/${browserId}/devtools`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: "page.info" })
    });
    assert.equal(anonymous.status, 404, "a browser id alone must not drive the panel");

    const noMethod = await fetch(`${base}/api/browser/session/${browserId}/devtools`, {
      method: "POST", headers: prove, body: JSON.stringify({})
    });
    assert.equal(noMethod.status, 400);
    assert.equal((await noMethod.json()).code, "BROWSER_DEVTOOLS_METHOD_REQUIRED");
  } finally {
    await new Promise(resolve => server.close(resolve));
    browserEngine.sessions.clear();
  }
});
