"use strict";

/**
 * A challenge only clears in a tab that looks like a tab.
 *
 * On a live run the relay opened Chrome on the visitor's own Mac, waited 25 s,
 * and still printed `! poxel.io still shows "a challenge" in this browser` —
 * again after reopening the browser visibly. Three things made that tab look
 * like a driver rather than a window:
 *
 *   1. A headless launch kept Chrome's own user agent, which says
 *      "HeadlessChrome". A managed challenge reads that and never finishes.
 *   2. A target created through DevTools is unfocused: document.hidden is true
 *      and hasFocus() is false, so the challenge waits for a tab it believes
 *      somebody is looking at.
 *   3. A tab that is still on the interstitial cannot fetch its own build files
 *      either, so every lifted asset came back as the challenge page.
 *
 * The checks below pin the user agent, the foreground/focus call on every tab
 * the relay creates, the wait before a lift fetches, and the honest refusal to
 * call a Cloudflare block page a solved check.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const relay = require("../relay/veyra-relay.js");

// ---------- headless Chrome must not advertise itself ----------------------
assert.match(
  source,
  /if \(!BROWSER_VISIBLE\) \{\n[\s\S]*?args\.unshift\(`--user-agent=\$\{USER_AGENT\}`/,
  "the quiet browser launches with the relay's desktop Chrome user agent"
);
assert.match(
  source,
  /const USER_AGENT = "Mozilla\/5\.0 \(Macintosh[\s\S]*?Chrome\/\d+/,
  "that user agent is a desktop Chrome, not a headless build"
);

// ---------- every tab the relay makes is brought to the front --------------
assert.match(source, /async function presentTab\(browser, targetId, session\)/, "there is one place that presents a tab");
assert.match(source, /Target\.activateTarget/, "it activates the tab, so the page is not a background one");
assert.match(source, /Emulation\.setFocusEmulationEnabled/, "and it makes hasFocus() true, which a managed challenge reads");

const presents = source.match(/await presentTab\(browser, [^)]*\);/g) || [];
assert.ok(presents.length >= 3, "the solve tab, the lifted tab and the acting tab are all presented");

// ---------- a lift waits for the check to clear, and says so ---------------
assert.match(source, /async function waitOutChallenge\(browser, session, timeoutMs\)/, "a lift can wait a challenge out");
assert.match(
  source,
  /const cleared = await waitOutChallenge\(browser, tab\.session,[\s\S]*?the tab is still on a browser check/,
  "the lifted tab is given the moment a check needs, and a failure is named instead of blamed on the file"
);
assert.equal(typeof relay.waitOutChallenge, "function", "the wait is exported for the solver tests");
assert.equal(typeof relay.presentTab, "function", "presenting a tab is exported too");

// ---------- a block page is not a solved check -----------------------------
const blockPage = Buffer.from(
  "<!doctype html><html><head><title>Access denied | poxel.io used Cloudflare to restrict access</title></head>" +
  "<body><h1>Error 1010</h1><p>Ray ID: 8f2c</p></body></html>"
);
assert.equal(relay.looksBlockedAnswer(blockPage), true, "a managed-rule block is recognised");
assert.equal(
  relay.looksBlockedAnswer("", "Access denied | poxel.io used Cloudflare to restrict access"),
  true,
  "the title alone is enough when the body has not been read"
);
assert.equal(relay.looksBlockedAnswer("<!doctype html><title>Poxel</title><body>play</body>"), false, "an ordinary page is not a block page");
assert.match(
  source,
  /if \(value\.blocked\) \{[\s\S]*?answered with a block page in this browser/,
  "the solve loop refuses a block page instead of reporting it as the solved document"
);

process.stdout.write("relay-foreground-tab: the browser a challenge sees is a real one\n");
