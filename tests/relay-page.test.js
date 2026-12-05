"use strict";

/**
 * The pairing link page hands its fragment to the app. These checks stay
 * offline: they read the rendered HTML and assert that it is self-contained,
 * carries the app target, and never phones home with the code.
 */

const assert = require("node:assert/strict");
const { relayJoinPage, RELAY_SCRIPT_URL } = require("../src/relay-page");

const html = relayJoinPage();
const custom = relayJoinPage({ appUrl: "https://app.example.test/web/" });

assert.ok(html.startsWith("<!DOCTYPE html>"), "renders a document");
assert.ok(html.includes('<meta name="referrer" content="no-referrer" />'), "never leaks the code in a Referer");
assert.ok(html.includes("location.hash"), "reads the code from the fragment, which never reaches the server");
assert.ok(html.includes("location.replace(link)"), "hands the browser to the app instead of printing commands");
assert.ok(html.includes("#relay="), "passes the pairing in a fragment the app understands");
assert.ok(html.includes("https://homekidchud.github.io/VeyraBrowser/web/"), "defaults to the live app");
assert.ok(custom.includes("https://app.example.test/web/"), "takes the app URL it is given");
assert.ok(html.includes("pairing link is incomplete"), "explains a link that is missing half its credentials");
assert.equal(/veyra-relay\.js --code/.test(html), false, "no longer prints the run command");
assert.ok(RELAY_SCRIPT_URL.includes("veyra-relay.js"), "the relay script URL is still exported for the session payload");

assert.equal(/<script[^>]+src=/i.test(html), false, "loads no external script");
assert.equal(/<(?:img|iframe|link)\b/i.test(html), false, "requests no subresources");
assert.equal(/fetch\(|XMLHttpRequest|sendBeacon/i.test(html), false, "never sends the code anywhere");
assert.equal(/<%|#\{/.test(html), false, "does no server-side interpolation");
assert.equal(/[A-Za-z0-9_-]{32}/.test(html.replace(RELAY_SCRIPT_URL, "")), false, "embeds no session code");

process.stdout.write("relay-page: pairing link hands the fragment to the app\n");
