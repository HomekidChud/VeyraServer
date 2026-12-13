#!/usr/bin/env node
"use strict";

/**
 * End-to-end relay download check.
 *
 * This is the one path the unit tests could not exercise: a real relay worker
 * polling a real server, a real /api/relay/task job, a real file written to the
 * relay's download folder, and the open job that follows it. It runs entirely
 * against a local server the script starts itself, with an administrator
 * session so the relay plan gate is the same code a paid account uses.
 *
 * The file itself is fetched from the public URL you pass, because the relay
 * refuses loopback and LAN addresses on purpose. The default is the small
 * plain-text fixture the browser QA page uses.
 *
 *   node scripts/relay-download-e2e.js
 *   node scripts/relay-download-e2e.js https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-latest/Veyra-Setup.exe
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const URL_TO_FETCH = process.argv[2] || "https://raw.githubusercontent.com/HomekidChud/VeyraBrowser/main/web/qa-rendering/assets/fixture-download.txt";
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-e2e-"));
const DOWNLOADS = path.join(ROOT, "Downloads");
const ORIGIN = "https://relay-e2e.example";

Object.assign(process.env, {
  VEYRA_ENV: "test",
  NODE_ENV: "test",
  VEYRA_TEST_MODE: "true",
  VEYRA_DATA_DIR: ROOT,
  VEYRA_ALLOW_SIGNUP: "true",
  VEYRA_SIGNUP_KEY: "relay-e2e-key",
  VEYRA_ADMIN_EMAILS: "relay-e2e@example.com",
  VEYRA_ADMIN_TOKEN: "relay-e2e-admin-token",
  FRONTEND_ORIGIN: ORIGIN,
  GATE_ENABLED: "false",
  MONGODB_URI: "",
  VEYRA_CHROMIUM_ENABLED: "false",
  VEYRA_FRONTEND_URL: "https://app.example.test/web/"
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fileName(url) {
  try { return decodeURIComponent(new URL(url).pathname.split("/").pop() || ""); } catch { return ""; }
}

(async () => {
  const { app } = require("../src/server");
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let relay = null;

  const request = async (route, { json, method, ...headers } = {}) => {
    const opts = {
      method: method || (json ? "POST" : "GET"),
      headers: { Origin: ORIGIN, "Content-Type": "application/json", ...headers }
    };
    if (json) opts.body = JSON.stringify(json);
    const response = await fetch(`${base}${route}`, opts);
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };

  try {
    const credentials = { email: "relay-e2e@example.com", password: "RelayE2e7!" };
    const signup = await request("/api/auth/signup", {
      json: { ...credentials, signupKey: "relay-e2e-key" },
      "X-Veyra-Admin-Token": "relay-e2e-admin-token"
    });
    assert.equal(signup.status, 201, `admin signup failed: ${JSON.stringify(signup.body)}`);
    const login = await request("/api/auth/login", { json: credentials });
    assert.equal(login.status, 200, `admin login failed: ${JSON.stringify(login.body)}`);
    assert.equal(login.body.user.role, "admin", "the fixture account is an administrator");
    const auth = { Authorization: `Bearer ${login.body.token}` };

    const created = await request("/api/session", { ...auth, json: {} });
    assert.equal(created.status, 201, `session creation failed: ${JSON.stringify(created.body)}`);
    const session = created.body;
    assert.ok(session.relay?.code && session.relay?.secret, "the session issued relay credentials");

    const childEnv = {
      ...process.env,
      VEYRA_RELAY_WORKER: "1",
      VEYRA_RELAY_BROWSER: "0",
      VEYRA_RELAY_TUNNEL: "0",
      VEYRA_RELAY_POLLERS: "4",
      VEYRA_DOWNLOAD_DIR: DOWNLOADS,
      VEYRA_RELAY_MAX_BYTES: String(128 * 1024 * 1024)
    };
    relay = spawn(process.execPath, [
      path.join(__dirname, "..", "relay", "veyra-relay.js"),
      "--code", session.relay.code,
      "--secret", session.relay.secret,
      "--server", base
    ], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let relayLog = "";
    relay.stdout.on("data", chunk => { relayLog += chunk.toString(); });
    relay.stderr.on("data", chunk => { relayLog += chunk.toString(); });
    const exited = new Promise((_, reject) => {
      relay.once("exit", code => {
        if (code !== 0) reject(new Error(`relay exited with ${code}\n${relayLog}`));
      });
    });
    exited.catch(() => {});

    const secretHeader = { "x-veyra-relay-secret": session.relay.secret };
    let connected = false;
    for (let i = 0; i < 120; i += 1) {
      const status = await request(`/api/relay/status?code=${encodeURIComponent(session.relay.code)}`, secretHeader).catch(() => null);
      if (status?.status === 200 && status.body?.connected) { connected = true; break; }
      await sleep(250);
    }
    assert.ok(connected, `the relay never connected\n${relayLog}`);

    process.stdout.write(`downloading ${URL_TO_FETCH}\n`);
    const download = await request(`/api/relay/task?code=${encodeURIComponent(session.relay.code)}`, {
      ...secretHeader,
      json: { kind: "download", url: URL_TO_FETCH, name: fileName(URL_TO_FETCH) }
    });
    assert.equal(download.status, 200, `download task failed: ${JSON.stringify(download.body)}\n${relayLog}`);
    assert.equal(download.body.ok, true, "the relay reported the download as done");
    assert.ok(download.body.path, "the relay returned the path it wrote");
    assert.ok(fs.existsSync(download.body.path), `the file exists at ${download.body.path}`);
    const size = fs.statSync(download.body.path).size;
    assert.equal(size, download.body.size, "the size on disk matches the size the relay reported");
    assert.ok(size > 0, "the file is not empty");

    const opened = await request(`/api/relay/task?code=${encodeURIComponent(session.relay.code)}`, {
      ...secretHeader,
      json: { kind: "open", path: download.body.path }
    });
    assert.equal(opened.status, 200, `open task failed: ${JSON.stringify(opened.body)}\n${relayLog}`);
    assert.equal(opened.body.ok, true, "the relay accepted the open job");
    assert.equal(opened.body.path, download.body.path, "the same file was opened");

    process.stdout.write(JSON.stringify({
      ok: true,
      url: URL_TO_FETCH,
      path: download.body.path,
      name: download.body.name,
      size
    }, null, 2) + "\n");
  } finally {
    if (relay) {
      try { relay.kill("SIGTERM"); } catch {}
      await sleep(200);
    }
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(ROOT, { recursive: true, force: true });
  }
})().catch(error => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  process.stderr.write(`relay download e2e failed: ${error && error.stack || error}\n`);
  process.exit(1);
});
