// The relay used to be a console window: a script the visitor started from a
// copy-pasted command and watched by reading text. This app is that same relay
// with somewhere to be — a window that shows whether it is connected, what it
// has carried, what it has downloaded, where the browser it uses lives, and a
// tray icon that keeps it running when the window is closed.
//
// The pieces below are what make it an app rather than a wrapper, so each one
// is checked by name: the relay runs as a child in Node mode rather than in the
// window, the page never gets Node, a download this computer fetches is saved
// where the app can open it, and the build produces a Windows installer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appDir = path.join(__dirname, "..", "relay-app");
const read = file => fs.readFileSync(path.join(appDir, file), "utf8");

const pkg = JSON.parse(read("package.json"));
const main = read("src/main.js");
const preload = read("src/preload.js");
const page = read("src/renderer/index.html");
const renderer = read("src/renderer/app.js");

// ── it builds a real Windows program ──────────────────────────────────────
assert.match(pkg.build.win.icon, /icon\.ico$/, "the Windows build has an icon of its own");
const targets = pkg.build.win.target.map(entry => entry.target);
assert.ok(targets.includes("nsis"), "there is an installer to run");
assert.ok(targets.includes("portable"), "and a single file that needs no install");
assert.match(pkg.build.nsis.artifactName, /^Veyra-Setup\.\$\{ext\}$/,
  "the installer keeps one name, so a new build replaces the old download instead of piling up");

// The relay script is not copied into the app by hand: the build carries the
// same file the console version runs, so an app can never be a version behind.
const extra = pkg.build.extraResources.find(entry => entry.to === "relay/veyra-relay.js");
assert.ok(extra, "the relay script ships inside the app");
assert.equal(extra.from, "../relay/veyra-relay.js", "and it is the repository's own relay");

// ── it runs the relay the same way the console command did ────────────────
assert.match(main, /ELECTRON_RUN_AS_NODE: "1"/,
  "the relay child runs as plain Node, not as a second copy of the window");
assert.match(main, /VEYRA_RELAY_CHROME/, "the browser chosen in Settings reaches the relay");
assert.match(main, /requestSingleInstanceLock/, "a second launch does not start a second relay");
assert.match(main, /app\.setLoginItemSettings/, "it can start with the computer, from the tray");
assert.match(main, /new Tray\(/, "closing the window leaves it running in the tray");

// ── the page cannot reach the machine ─────────────────────────────────────
assert.match(main, /contextIsolation: true/, "the page is isolated from Node");
assert.match(main, /nodeIntegration: false/, "and cannot require anything");
assert.ok(!/require\(["']electron["']\)/.test(page), "the page itself loads no Electron");
assert.ok(!/ipcRenderer\.send\b/.test(preload.replace(/contextBridge[\s\S]*$/, "")),
  "the preload exposes named functions, not the raw IPC channel");

// ── the browser it uses can be proved, not assumed ────────────────────────
assert.match(main, /ipcMain\.handle\("browser:test"/, "the app can launch its browser and report the result");
assert.match(main, /--dump-dom/, "the test loads a page and checks what came back");
assert.match(page, /id="testBrowser"/, "Settings has the button");

// ── downloads belong to this computer ─────────────────────────────────────
assert.match(main, /ipcMain\.handle\("downloads:fetch"/, "a link can be fetched on demand");
assert.match(main, /function fetchFile\(/, "the fetch is a real stream with progress");
assert.match(main, /"content-disposition"/, "the server's own filename is used when it gives one");
assert.match(renderer, /savePath|data-open/, "a saved file can be opened from the app");
assert.match(page, /id="fetchUrl"/, "the Downloads view offers somewhere to paste a link");

// ── the state the window shows is the relay's own words ───────────────────
for (const field of ["tunnel", "jobs", "renders", "drops", "recoveries", "bytes"]) {
  assert.ok(new RegExp(`\\b${field}\\b`).test(main), `the app tracks ${field}`);
}
assert.match(main, /function parseLine/, "counters come from the relay's own output");

console.log("relay-app-structure: ok");
