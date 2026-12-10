"use strict";

// A relay-rendered document can be read but not driven: a consent wall's button
// belongs to the browser that opened the page, not to the copy Veyra displays.
// These checks pin the properties that make pressing it on the visitor's
// computer safe: only the owner of the session can ask, only a relay that
// really has a browser is asked, and the press and the fields travel to that
// browser instead of being posted from Veyra's address.
const assert = require("assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

for (const name of ["GOOGLE_SEARCH_API_KEY", "GOOGLE_API_KEY", "GOOGLE_SEARCH_CX", "GOOGLE_CSE_ID", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY"]) delete process.env[name];
process.env.VEYRA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-act-"));
delete process.env.MONGODB_URI;
process.env.ACCESS_GATE = "0";
process.env.VEYRA_TEST_MODE = "0";
process.env.SHIELD_API_BURST = "300";
process.env.VEYRA_CHROMIUM_ENABLED = "false";

const serverSource = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
const relaySource = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const egressSource = fs.readFileSync(path.join(__dirname, "..", "src", "network", "device-egress.js"), "utf8");

// The program has to claim the capability before the server may ask for it.
assert.match(relaySource, /caps\.push\("render", "act"\)/,
  "a relay with a browser must advertise that it can press pages too");
assert.match(relaySource, /if \(job && job\.kind === "act"\) return actPage\(job\);/,
  "an act job has to reach the press engine");
assert.match(relaySource, /const actingTabs = new Map\(\);/,
  "the tab must be kept, or the second click lands in a fresh page");
assert.match(relaySource, /Input\.dispatchMouseEvent/,
  "a press must be a real mouse event, not a scripted element.click()");
assert.match(relaySource, /Input\.insertText/,
  "a typed value must be real typing, or a framework-built form ignores it");
assert.match(relaySource, /rememberCookies\(target\.hostname, cookies\.map/,
  "the cookies the press earned must be kept for the following page loads");

assert.match(egressSource, /actCapable\(code\) \{[\s\S]*?has\("act"\)/,
  "the server must refuse to ask a relay that cannot press");
assert.match(egressSource, /kind: "act",/,
  "the press travels as an act job");

// The route: session secret first, then capability, then the relay.
assert.match(serverSource, /app\.post\("\/api\/relay\/act"/,
  "the app needs a route to ask its own relay");
assert.match(serverSource, /function relayActCodeFor\(req, sid\) \{[\s\S]*?if \(!rec \|\| !sessionSecretMatches\(req, rec\)\) return "";/,
  "a press without the session secret must never reach someone's browser");
assert.match(serverSource, /if \(!deviceEgress\.actCapable\(code\)\) \{[\s\S]*?RELAY_CANNOT_ACT/,
  "a relay without a browser gets a clear answer instead of a failed job");
assert.match(serverSource, /await assertPublicUrl\(target\);/,
  "a press is only ever aimed at a public address");

// The runtime: the click is reported, not performed locally.
assert.match(serverSource, /type:'veyra:relay-act',url:CANONICAL/,
  "the page reports the press to the app so the relay can do it");
assert.match(serverSource, /document\.addEventListener\('click',onArmedClick,true\);/,
  "the click must be captured before the page's own handler acts on it");
// A consent dialog is usually a frame of its own. A point inside that frame is
// not a point in the page, so the press has to be lifted into the top page's
// coordinates before it is replayed on the visitor's computer.
assert.match(serverSource, /function pointInPage\(x,y\)\{[\s\S]*?px\+=r\.left;py\+=r\.top;/,
  "a press inside a frame is reported in the top page's own coordinates");
assert.match(serverSource, /x:where\.x,y:where\.y,viewport:where\.viewport/,
  "the reported point and the page size the point belongs to travel together");
assert.match(serverSource, /kids\[k\]\.postMessage\(d,'\*'\)/,
  "arming the page must reach the frames a consent wall lives in");

(async () => {
  const { app, deviceEgress } = require("../src/server");
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const saved = {
    codeForSession: deviceEgress.codeForSession,
    connected: deviceEgress.connected,
    actCapable: deviceEgress.actCapable,
    act: deviceEgress.act
  };
  try {
    // No session named at all: nothing may be pressed anywhere.
    const anonymous = await fetch(`${base}/api/relay/act`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://neal.fun/", actions: [{ kind: "click", x: 10, y: 10 }] })
    });
    assert.equal(anonymous.status, 403, "an anonymous press is refused");
    assert.equal((await anonymous.json()).code, "RELAY_NOT_AVAILABLE");

    const made = await (await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const sid = made.sessionId || made.id;
    assert.ok(sid && made.sessionSecret, "a session is created for the press fixture");

    // A session id with the wrong secret is still not the owner.
    const forged = await fetch(`${base}/api/relay/act`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-session-secret": "not-the-secret" },
      body: JSON.stringify({ sid, url: "https://neal.fun/", actions: [{ kind: "click", x: 12, y: 34 }] })
    });
    assert.equal(forged.status, 403, "a forged secret must not press a page");

    deviceEgress.codeForSession = () => "relayactfixture01";
    deviceEgress.connected = () => true;

    // The relay is connected but has no browser: say so rather than sending a
    // job it will fail.
    deviceEgress.actCapable = () => false;
    const noBrowser = await fetch(`${base}/api/relay/act`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-session-secret": made.sessionSecret },
      body: JSON.stringify({ sid, url: "https://neal.fun/", actions: [{ kind: "click", x: 1, y: 2 }] })
    });
    assert.equal(noBrowser.status, 503);
    assert.equal((await noBrowser.json()).code, "RELAY_CANNOT_ACT");

    // A capable relay receives the press, with the fields the visitor typed.
    deviceEgress.actCapable = () => true;
    const seen = [];
    deviceEgress.act = async (code, payload) => {
      seen.push({ code, payload });
      return {
        status: 200,
        buffer: Buffer.from("<!doctype html><title>after consent</title>"),
        finalUrl: "https://neal.fun/",
        acted: [{ x: 12, y: 34, label: "Consent" }]
      };
    };
    const pressed = await fetch(`${base}/api/relay/act`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-veyra-session-secret": made.sessionSecret },
      body: JSON.stringify({
        sid, url: "https://neal.fun/",
        actions: [{ kind: "click", x: 12, y: 34, text: "Consent" }],
        fields: [{ selector: "#email", value: "person@example.com" }],
        viewport: { width: 1024, height: 700 }
      })
    });
    const body = await pressed.json();
    assert.equal(pressed.status, 200, "the press is answered");
    assert.equal(body.ok, true);
    assert.equal(body.acted[0].label, "Consent", "the relay says what it pressed");
    assert.equal(seen.length, 1, "exactly one relay was asked");
    assert.equal(seen[0].code, "relayactfixture01", "the session's own relay is the one that presses");
    assert.equal(seen[0].payload.fields[0].value, "person@example.com", "typing travels to the visitor's computer");
    assert.equal(seen[0].payload.viewport.width, 1024, "the press lands in a tab the same size as the page on screen");
    assert.equal(seen[0].payload.sessionId, sid, "the press is tagged with the session so the host keeps rendering");
  } finally {
    Object.assign(deviceEgress, saved);
    await new Promise(resolve => server.close(resolve));
  }
  console.log("Relay press checks passed");
})().catch(error => {
  console.error(error);
  process.exit(1);
});
