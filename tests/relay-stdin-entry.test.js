// The documented one-liner pipes the relay into node:
//   curl -fsSL .../relay/veyra-relay.js | node - --code … --secret …
// Node evaluates stdin scripts with require.main undefined, so the usual
// "is this the main module" check is false and the relay used to exit silently
// with status 0 — the command looked like it did nothing at all.
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const run = spawnSync(process.execPath, ["-", "--code", "AAAAAAAAAAAAAAAA", "--secret", "bbbbbbbbbbbbbbbbbbbb", "--server", "http://127.0.0.1:1"], {
  input: source,
  encoding: "utf8",
  timeout: 5000
});
const output = `${run.stdout || ""}${run.stderr || ""}`;
assert(/Veyra Relay on /.test(output), `piped relay should start and print its banner, got: ${JSON.stringify(output)}`);
assert(/tunnel|connections/.test(output), "banner should say how the relay is connected");
console.log("relay-stdin-entry: piping the relay into node starts it instead of exiting silently");
