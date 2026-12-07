import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");

// A proxied frame must look like the site it stands for. When two proxied
// frames post to each other they share Veyra's origin, so a site that checks
// `event.origin` (consent managers do, and then never bind their buttons)
// rejected its own frames and left its overlay blocking every click.
assert.match(source, /window\.__VEYRA_ORIGIN__=\(function\(\)\{try\{return new URL\(virtualUrl\)\.origin\}/,
  "each proxied frame publishes the site origin it stands for");
assert.match(source, /var d=Object\.getOwnPropertyDescriptor\(proto,'origin'\);/, "the runtime patches MessageEvent.origin");
assert.match(source, /if\(s&&s!==window\)\{var o=s\.__VEYRA_ORIGIN__;if\(typeof o==='string'&&o\)return o\}/,
  "a message from another proxied frame reports that frame's site origin");
assert.match(source, /return nativeGet\.call\(this\)/, "anything else keeps the true origin");

// The getter must not disturb the synthetic events the popup relay builds:
// its source shim publishes no origin, so the configured one is used.
assert.match(source, /ev=new MessageEvent\('message',\{data:d\.data,origin:String\(d\.origin\|\|API_ORIGIN\|\|location\.origin\)/,
  "the popup relay still stamps its own origin explicitly");

console.log("Proxy origin fidelity checks passed");
