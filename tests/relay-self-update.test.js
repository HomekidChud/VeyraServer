"use strict";
/**
 * Regression — a relay that updates itself, survives its own crashes, and can
 * carry a huge file without stalling.
 *
 * On a live run the poxel engine's 25 MB wasm file came back as one enormous
 * base64 string inside a single DevTools evaluate. The transfer stalled for
 * minutes, and while it stalled the relay stopped answering the server, which
 * from the outside looked exactly like the relay had crashed and needed a
 * restart. Two fixes are covered here:
 *
 *   1. The tab keeps the bytes, and the relay reads them back in a few
 *      megabyte-sized slices, so the protocol keeps breathing.
 *   2. The process the visitor starts is a supervisor: it restarts a crashed
 *      worker and swaps it for a newly published script, so a relay started once
 *      never has to be restarted by hand.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const scriptPath = require.resolve("../relay/veyra-relay");
const source = fs.readFileSync(scriptPath, "utf8");

// ---------- big files are read out in slices ----------
assert.match(source, /const LIFT_READ_CHUNK = Number\(process\.env\.VEYRA_RELAY_READ_CHUNK \|\| 2 \* 1024 \* 1024\);/,
  "there is a bounded slice size for reading a lifted body back");
assert.match(source, /\(window\.__veyraLift = window\.__veyraLift \|\| \{\}\)\[a\.key\] = buf;/,
  "the tab keeps the fetched bytes instead of materialising one giant base64 string");
assert.doesNotMatch(source, /bodyB64: btoa\(/,
  "no evaluate returns a whole multi-megabyte file as a single base64 string");
assert.match(source, /async function readLiftedBody\(browser, session, key, total, startedAt\) \{/,
  "one function owns reading the body back");
assert.match(source, /if \(total > MAX_BODY_BYTES\) \{/,
  "an impossible size is refused before any of it is read out");

// ---------- the supervisor ----------
assert.match(source, /async function supervise\(\) \{/, "there is a supervisor loop");
assert.match(source, /const WORKER_MODE = process\.env\.VEYRA_RELAY_WORKER === "1";/,
  "the supervisor and the worker are the same file, told apart by one flag");
assert.match(source, /const EXIT_RESTART = 74;/, "a worker that steps aside has its own exit code");
assert.match(source, /const EXIT_REFUSED = 78;/, "a refusal the visitor must fix is not retried forever");
assert.match(source, /spawn\(process\.execPath, \[file, \.\.\.args\]/, "the worker is a real child process");
assert.match(source, /\.\.\.process\.env, VEYRA_RELAY_WORKER: "1", VEYRA_RELAY_SOURCE: version/,
  "the child is told it is a worker and which script version it runs");
assert.match(source, /async function checkForUpdate\(currentVersion\) \{\n  const latest = await fetchRelayScript\(\);\n  return latest && latest\.version !== currentVersion \? latest\.version : "";/,
  "updates are judged by the hash of the bytes the server actually serves, so a mismatch cannot cause a restart loop");
assert.match(source, /`\$\{server\}\/relay\/veyra-relay\.js`/, "the script itself comes from that server, not a CDN cache");
assert.match(source, /fs\.writeFileSync\(target, latest\.text, \{ mode: 0o600 \}\)/,
  "the new script is written private before it is run");
assert.match(source, /if \(exitCode === 0 \|\| exitCode === EXIT_STOP \|\| exitCode === EXIT_REFUSED\)/,
  "a deliberate stop, bad arguments and a refusal end the supervisor; anything else restarts");
assert.match(source, /process\.on\("unhandledRejection"/,
  "one failed job does not take the relay down mid-page");

// ---------- the script is served by the deployment itself ----------
const serverSource = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
assert.match(serverSource, /app\.get\(\["\/relay\/veyra-relay\.js", "\/relay\/veyra-relay"\]/,
  "the server hands out the relay script it ships with");
assert.match(serverSource, /res\.setHeader\("x-veyra-relay-version", script\.version\)/,
  "and labels it with the hash the relay compares against");
assert.match(serverSource, /createHash\("sha256"\)\.update\(text\)/, "the label is a hash of the bytes, not a guess");

// ---------- behaviour: a worker with bad arguments stops, it does not loop ----------
const badArgs = spawnSync(process.execPath, [scriptPath, "--code", "short", "--secret", ""], {
  env: { ...process.env, VEYRA_RELAY_WORKER: "1" },
  encoding: "utf8",
  timeout: 20000
});
assert.equal(badArgs.status, 2, "bad arguments exit 2 so the supervisor does not restart them forever");

// ---------- behaviour: reading a big body back in slices ----------
(async () => {
  const { readLiftedBody, LIFT_READ_CHUNK } = require("../relay/veyra-relay");
  assert.ok(LIFT_READ_CHUNK > 0 && LIFT_READ_CHUNK <= 4 * 1024 * 1024,
    `a slice stays small enough to keep the connection responsive (${LIFT_READ_CHUNK} bytes)`);

  const total = 5 * 1024 * 1024 + 321;
  const body = Buffer.alloc(total);
  for (let i = 0; i < total; i += 1) body[i] = i % 251;
  const reads = [];
  const browser = {
    devtools: {
      async send(method, params) {
        assert.equal(method, "Runtime.evaluate");
        const match = String(params.expression).match(/, (\d+), (\d+)\)$/);
        assert.ok(match, "the read asks for an explicit offset and length");
        const offset = Number(match[1]);
        const length = Number(match[2]);
        reads.push({ offset, length });
        const part = body.subarray(offset, offset + length);
        return { result: { value: { ok: true, b64: part.toString("base64"), length: part.length } } };
      }
    }
  };
  const out = await readLiftedBody(browser, {}, "asset-1", total, Date.now());
  assert.equal(out.length, total, "every byte is read back");
  assert.ok(out.equals(body), "and they are the same bytes");
  assert.equal(reads.length, Math.ceil(total / LIFT_READ_CHUNK),
    "the file is read in a small number of bounded slices, not one giant message");
  assert.equal(reads[0].offset, 0);
  assert.equal(reads.at(-1).offset + reads.at(-1).length, total, "the reads tile the whole body exactly once");

  // A page that dropped the buffer must be reported, not silently truncated.
  const lossy = { devtools: { async send() { return { result: { value: { ok: false } } }; } } };
  await assert.rejects(() => readLiftedBody(lossy, {}, "gone", 1024, Date.now()),
    /let go of the file/, "a lost buffer is an error, not a short file");

  console.log("relay self update and big-body read: ok");
})().catch(error => { console.error(error); process.exit(1); });

// ---------- behaviour: the supervisor downloads, runs and hands over ----------
const http = require("node:http");
const os = require("node:os");
const { spawn } = require("node:child_process");

(async () => {
  const marker = path.join(os.tmpdir(), `veyra-relay-supervised-${process.pid}.txt`);
  try { fs.unlinkSync(marker); } catch {}
  const fakeScript = `#!/usr/bin/env node
// Veyra Relay test double. Reports what it was started with, then stops cleanly.
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
  worker: process.env.VEYRA_RELAY_WORKER || "",
  source: process.env.VEYRA_RELAY_SOURCE || "",
  argv: process.argv.slice(2)
}));
function main() { return 0; }
${"// padding so the supervisor accepts this as a relay script\n".repeat(140)}
`;
  let served = 0;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/relay/veyra-relay.js")) {
      served += 1;
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(fakeScript);
    }
    if (req.url.startsWith("/api/relay/version")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, version: "abcdef123456" }));
    }
    res.writeHead(404); res.end("no");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const args = ["--code", "abc123def456ghi", "--secret", "s3cr3t", "--server", `http://127.0.0.1:${port}`];
  // Async spawn on purpose: a blocking spawn would freeze the fake server in this
  // process and the supervisor could never download the script from it.
  const run = spawn(process.execPath, [scriptPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  run.stdout.on("data", chunk => { output += chunk; });
  run.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise(resolve => run.once("exit", resolve));
  server.close();
  assert.equal(code, 0, `the supervisor exits with the worker's clean stop (output: ${output})`);
  assert.ok(served >= 1, "the script is downloaded from the server the relay talks to");
  const written = JSON.parse(fs.readFileSync(marker, "utf8"));
  assert.equal(written.worker, "1", "the child runs as a worker");
  assert.match(written.source, /^[a-f0-9]{12}$/, "the child knows the script version it is running (the hash of what it downloaded)");
  assert.deepEqual(written.argv, args, "the pairing arguments are passed through untouched");
  fs.unlinkSync(marker);
  console.log("relay supervisor handover: ok");
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
