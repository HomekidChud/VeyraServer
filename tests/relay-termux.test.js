"use strict";

/**
 * The relay script itself has to be usable from Termux, where there is no
 * desktop, no hostname worth printing and no service manager. These checks run
 * the real script offline against a closed port: they assert that it notices
 * Termux, keeps fewer pollers, says it could not take a wake lock, and stops
 * cleanly when the terminal closes the session. Nothing here contacts a real
 * server.
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "..", "relay", "veyra-relay.js");
const CODE = "AbCdEfGhIjKl";
const SECRET = "s3cr3t_s3cr3t_s3cr3t";

function collect(child) {
  const state = { out: "", err: "" };
  child.stdout.on("data", chunk => { state.out += String(chunk); });
  child.stderr.on("data", chunk => { state.err += String(chunk); });
  return state;
}

function exited(child) {
  return new Promise(resolve => child.on("exit", code => resolve(code)));
}

(async () => {
  // 1. Without credentials the script explains itself and points at Termux.
  const missing = spawn(process.execPath, [SCRIPT], { stdio: ["ignore", "pipe", "pipe"] });
  const missingText = collect(missing);
  assert.equal(await exited(missing), 1, "no credentials is a refusal, not a crash");
  assert.match(missingText.err, /needs the pairing code and secret/, "says what is missing");
  assert.match(missingText.err, /Termux/, "points a phone at Termux");
  assert.match(missingText.err, /pkg install -y nodejs/, "names the one install Termux needs");

  // 2. A Termux run: labelled as Android, fewer pollers, no wake lock available
  //    in this environment, and a clean stop on the signal Termux sends.
  const termux = spawn(process.execPath, [SCRIPT, "--code", CODE, "--secret", SECRET, "--server", "http://127.0.0.1:9"], {
    env: { ...process.env, TERMUX_VERSION: "0.118.0" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const text = collect(termux);
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 6000);
    termux.stdout.on("data", () => {
      if (/cannot reach the server|ready —/.test(text.out)) { clearTimeout(timer); resolve(); }
    });
  });
  assert.match(text.out, /Veyra Relay on Android \(Termux\)/, "a phone is not called a hostname");
  assert.match(text.out, /3 connections/, "a phone keeps fewer long polls");
  assert.match(text.out, /no wake lock/, "says when termux-api is not there instead of pretending");
  assert.equal(/6 connections/.test(text.out), false, "a phone does not use the desktop count");
  assert.match(text.out, /\/relay#code=/, "still prints the pairing link");

  termux.kill("SIGTERM");
  assert.equal(await exited(termux), 0, "a normal stop is a clean exit, not a failure");

  process.stdout.write("relay-termux: the relay runs on Android through Termux\n");
})().catch(error => {
  process.stderr.write(`${error && error.stack || error}\n`);
  process.exit(1);
});
