"use strict";

/**
 * The pairing link page hands a second computer the commands for one session.
 * These checks stay offline: they read the rendered HTML and assert that it is
 * self-contained and never phones home with the code.
 */

const assert = require("node:assert/strict");
const { relayJoinPage, RELAY_SCRIPT_URL } = require("../src/relay-page");

const html = relayJoinPage();

assert.ok(html.startsWith("<!DOCTYPE html>"), "renders a document");
assert.ok(html.includes('<meta name="referrer" content="no-referrer" />'), "never leaks the code in a Referer");
assert.ok(html.includes("location.hash"), "reads the code from the fragment, which never reaches the server");
assert.ok(html.includes(RELAY_SCRIPT_URL), "points at the relay script");
assert.ok(html.includes("veyra-relay.js --code") && html.includes("--secret"), "shows the run command with code and secret");
assert.ok(html.includes("No dependencies"), "states the runtime requirement");
assert.ok(html.includes("does not carry the") && html.includes("browsing session id"), "says the link is a relay credential, not the session");

assert.equal(/<script[^>]+src=/i.test(html), false, "loads no external script");
assert.equal(/<(?:img|iframe|link)\b/i.test(html), false, "requests no subresources");
assert.equal(/fetch\(|XMLHttpRequest|sendBeacon/i.test(html), false, "never sends the code anywhere");
assert.equal(/<%|#\{/.test(html), false, "does no server-side interpolation");

// A code is only ever read in the browser, so the page must not embed one.
assert.equal(/[A-Za-z0-9_-]{32}/.test(html.replace(RELAY_SCRIPT_URL, "")), false, "embeds no session code");

process.stdout.write("relay-page: pairing link page is self-contained and keeps the code client-side\n");
