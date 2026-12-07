"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const relay = require("../relay/veyra-relay.js");
const source = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");

// A relay is not owned by one browsing session. A signed-in account's relay
// identity is durable, so the program keeps polling after the session that
// issued its code ends. Stopping the program on a 410 turned an ordinary end of
// session into a relay that had to be started again by hand.
assert.equal(relay.sessionGone(new relay.RelayRefused(410, { code: "RELAY_SESSION_GONE" })), true,
  "a gone session leaves the relay connected");
assert.equal(relay.sessionGone(new relay.RelayRefused(410, {})), true,
  "any 410 means the code has no session right now");
assert.equal(relay.sessionGone(new relay.RelayRefused(401, { code: "RELAY_SECRET_REQUIRED" })), false,
  "a wrong secret is still a refusal the visitor must fix");
assert.equal(relay.sessionGone(new relay.RelayRefused(402, { code: "RELAY_PAYWALL" })), false,
  "the paywall still stops the program with an explanation");
assert.equal(relay.sessionGone(new Error("socket hang up")), false, "a network error is handled by the retry path");

assert.match(source, /if \(sessionGone\(error\)\) \{ noteWaitingForSession\(\); await new Promise\(resolve => setTimeout\(resolve, 8000\)\); continue; \}/,
  "the poll loop waits for a session instead of exiting");
assert.match(source, /if \(!sessionGone\(refused\)\) throw refused;\n\s*noteWaitingForSession\(\);/,
  "the startup health check treats an idle code as a wait, not a fatal refusal");
assert.match(source, /say\("no live session behind this code yet — staying connected, the relay reattaches on its own when a session starts"\)/,
  "the program tells the visitor why it is idle and that it will reattach");

console.log("Relay session resume checks passed");
