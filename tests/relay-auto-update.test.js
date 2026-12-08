"use strict";
/**
 * Regression — a published relay change reaches a relay that is already running.
 *
 * Every fix used to need the visitor to stop the relay and run the command
 * again: the process only ever read the script at startup. Now the process the
 * visitor starts supervises a worker, and swaps that worker for a newly served
 * script as soon as it notices the bytes changed. This test runs the real
 * supervisor against a local stand-in server that changes its script halfway
 * through, and checks that the new copy took over on its own.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const scriptPath = require.resolve("../relay/veyra-relay");

function relayScript(label, marker) {
  return `#!/usr/bin/env node
// Veyra Relay test double, generation ${label}.
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({
  label: ${JSON.stringify(label)},
  pid: process.pid,
  version: process.env.VEYRA_RELAY_SOURCE || ""
}) + "\\n");
function main() { return 0; }
setInterval(() => {}, 1000);
${`// padding for generation ${label}, so the supervisor treats this as a real relay script\n`.repeat(160)}
`;
}

(async () => {
  const marker = path.join(os.tmpdir(), `veyra-relay-update-${process.pid}.txt`);
  try { fs.unlinkSync(marker); } catch {}
  let body = relayScript("one", marker);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/relay/veyra-relay.js")) {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(body);
    }
    if (req.url.startsWith("/api/relay/version")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404); res.end("no");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const run = spawn(process.execPath, [
    scriptPath, "--code", "abc123def456ghi", "--secret", "s3cr3t", "--server", `http://127.0.0.1:${port}`
  ], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, VEYRA_RELAY_UPDATE_MS: "300" }
  });
  let output = "";
  run.stdout.on("data", chunk => { output += chunk; });
  run.stderr.on("data", chunk => { output += chunk; });

  const lines = () => {
    try {
      return fs.readFileSync(marker, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    } catch { return []; }
  };
  const waitFor = async (predicate, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate(lines())) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };

  const firstUp = await waitFor(entries => entries.length >= 1, 15000);
  assert.ok(firstUp, `the first generation starts (output: ${output})`);
  assert.equal(lines()[0].label, "one");

  // Publish a new script exactly as a deploy would.
  body = relayScript("two", marker);

  const swapped = await waitFor(entries => entries.some(entry => entry.label === "two"), 20000);
  assert.ok(swapped, `the running relay picks the new script up on its own (output: ${output})`);
  const entries = lines();
  const second = entries.find(entry => entry.label === "two");
  assert.ok(second.pid !== entries[0].pid, "the new script runs in a fresh process");
  assert.match(second.version, /^[a-f0-9]{12}$/, "and knows which version it is");
  assert.notEqual(second.version, entries[0].version, "the version changed with the script");
  assert.ok(!run.killed, "the supervisor is still running after the handover");

  run.kill("SIGINT");
  const code = await new Promise(resolve => run.once("exit", resolve));
  assert.equal(code, 0, "a deliberate stop still ends it cleanly");
  server.close();
  fs.unlinkSync(marker);
  console.log("relay auto update: ok");
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
