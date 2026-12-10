// One relay code can be pasted on more than one computer. Only the machine
// holding the tunnel is asked for work, so when a page fails instantly the
// visitor is left with "the relay is broken" and no way to tell that the other
// computer is the one answering. These checks cover the two halves of the fix:
// every machine names itself when it connects, and a machine can say whether its
// browser actually renders — so the status page can point at the computer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { DeviceEgress } = require("../src/network/device-egress");

const egress = new DeviceEgress();
const code = "AAAAAAAAAAAAAAAA";

// A machine that connects is recorded, and connecting again is the same machine.
egress.noteInstance(code, { id: "desktop", platform: "win32", browser: "chrome.exe", connect: true });
egress.noteInstance(code, { id: "desktop", platform: "win32", browser: "chrome.exe", connect: true });
egress.noteInstance(code, { id: "laptop", platform: "linux", browser: "chromium", connect: true });

let view = egress.instanceView(code);
assert.equal(view.length, 2, "both computers are remembered, not just the newest");
const desktop = view.find(machine => machine.id === "desktop");
assert.equal(desktop.connects, 2, "reconnects are counted on the same machine");
assert.equal(desktop.canRender, true, "a machine is assumed able to render until it says otherwise");

// A browser test result is kept per machine and overrides the assumption.
egress.browserTestReport(code, "laptop", { ok: false, ms: 0, error: "no browser found" });
view = egress.instanceView(code);
const laptop = view.find(machine => machine.id === "laptop");
assert.equal(laptop.canRender, false, "a machine that failed its browser test is known to fail");
assert.equal(laptop.browserTest.ok, false, "and the reason it failed is kept");
assert.equal(desktop.canRender, true, "the other machine is not tarred with it");

// The status payload carries the machines, so the app can show them.
const status = egress.status(code);
assert.ok(Array.isArray(status.instances), "status lists the machines on this code");
assert.equal(status.instances.length, 2);

// ── the wiring that fills it ───────────────────────────────────────────────
const root = path.join(__dirname, "..");
const tunnel = fs.readFileSync(path.join(root, "src", "network", "relay-tunnel.js"), "utf8");
const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
const relay = fs.readFileSync(path.join(root, "relay", "veyra-relay.js"), "utf8");

assert.match(tunnel, /params\.get\("inst"\)/, "a tunnel connection names the computer holding it");
assert.match(tunnel, /noteInstance\(code,/, "and the server records it");
assert.match(server, /noteInstance\(code, \{/, "a polling relay is recorded too");
assert.match(server, /app\.post\('\/api\/relay\/browser-test'/, "a machine can report its browser test");
assert.match(relay, /const MACHINE = /, "the relay knows which computer it is");
assert.match(relay, /machineQuery\(\)/, "and puts that in every request that reports what it can do");

console.log("relay-machines: machines on one code are told apart, and a failing browser is named");
