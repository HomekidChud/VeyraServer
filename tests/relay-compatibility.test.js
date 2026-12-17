// Compatibility mode is the part of Relay Chromium that changes shape instead
// of saying no. The tier in capability.js decides how many sessions a PC may
// open; this decides what Chromium itself looks like when the full one does not
// work — caches trimmed, graphics acceleration off, renderers cut down — and it
// moves up that ladder from the failures the app has actually seen.
//
// These tests hold it to four promises: a strong PC is left alone, a weak PC
// still gets a browser, a person can switch it off and mean it, and whatever it
// decides is written down for the next launch (because Electron only reads its
// switches before the first window).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const compatibility = require("../relay-app/src/compatibility");
const { gradeMachine } = require("../relay-app/src/capability");

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

const strong = {
  platform: "win32",
  arch: "x64",
  cpuModel: "AMD Ryzen 9 5900X",
  cpuCount: 16,
  memoryTotal: 32 * GB,
  memoryFree: 20 * GB,
  diskFree: 400 * GB,
  diskTotal: 1000 * GB,
  gpu: "NVIDIA GeForce RTX 3070",
  loadAvg: 0.4
};

const weak = {
  platform: "win32",
  arch: "x64",
  cpuModel: "Intel Atom x5-Z8350",
  cpuCount: 2,
  memoryTotal: 1.5 * GB,
  memoryFree: 900 * MB,
  diskFree: 2 * GB,
  diskTotal: 32 * GB,
  gpu: "Microsoft Basic Render Driver",
  loadAvg: 0.8
};

// ── the ladder ─────────────────────────────────────────────────────────────
assert.deepEqual(compatibility.LEVEL_ORDER, ["normal", "trimmed", "software", "minimal"],
  "the ladder runs from Chromium as it ships to the smallest Chromium");
let lastRank = -1;
for (const key of compatibility.LEVEL_ORDER) {
  const level = compatibility.LEVELS[key];
  assert.ok(level, `${key} exists`);
  assert.equal(typeof level.label, "string");
  assert.ok(level.label.length > 0, `${key} can be named in the window`);
  assert.ok(level.rank > lastRank, `${key} is a step further than the one before it`);
  lastRank = level.rank;
  assert.equal(typeof level.webPreferences, "object", `${key} has web preferences`);
}
assert.equal(compatibility.LEVELS.normal.active, false, "normal is not a compatibility mode");
assert.equal(compatibility.LEVELS.software.active, true, "software rendering is");
assert.equal(compatibility.LEVELS.normal.webPreferences.webgl, undefined,
  "the default level adds no web preferences at all");

// ── a strong PC is left alone ──────────────────────────────────────────────
const strongPlan = gradeMachine(strong);
const strongCompat = compatibility.decideCompatibility({ plan: strongPlan, probe: strong });
assert.equal(strongCompat.level, "normal", "a fast PC with a real graphics card keeps default Chromium");
assert.deepEqual(strongCompat.switches, [], "and no switches are added");
assert.deepEqual(strongCompat.webPreferences, {}, "and nothing is changed about its pages");

// ── a weak PC still gets a browser ─────────────────────────────────────────
const weakPlan = gradeMachine(weak);
assert.equal(weakPlan.tier, "ultraSlow", "the weak PC really is graded ultra slow");
const weakCompat = compatibility.decideCompatibility({ plan: weakPlan, probe: weak });
assert.equal(weakCompat.level, "software", "and Chromium is cut down rather than refused");
const weakNames = compatibility.switchNames(weakCompat.switches);
assert.ok(weakNames.includes("disable-gpu"), "graphics acceleration is off");
assert.ok(weakNames.includes("disable-accelerated-2d-canvas"), "and canvas painting does not ask for it");
assert.ok(weakNames.includes("disable-dev-shm-usage"), "shared memory is not relied on");
assert.equal(weakCompat.webPreferences.webgl, false, "pages are told there is no WebGL");
assert.equal(weakCompat.webPreferences.backgroundThrottling, true, "background pages are throttled");
assert.ok(weakCompat.reasons.length > 0, "and the window is given a reason to show");

// A graphics stack that is already software makes accelerating pointless even
// on a machine that grades well.
const softwareGpu = compatibility.decideCompatibility({
  plan: strongPlan,
  probe: { ...strong, gpu: "llvmpipe (LLVM 15.0.7, 256 bits)" }
});
assert.equal(softwareGpu.level, "software", "llvmpipe is treated as no graphics card at all");

// ── the person gets the last word ──────────────────────────────────────────
const off = compatibility.decideCompatibility({
  plan: weakPlan,
  probe: weak,
  preference: "off",
  failures: { gpu: 3 }
});
assert.equal(off.level, "normal", "off means off, even on a weak PC that has failed before");
assert.deepEqual(off.switches, [], "and adds no switches");
assert.equal(off.preference, "off");

const forced = compatibility.decideCompatibility({ plan: strongPlan, probe: strong, preference: "on" });
assert.equal(forced.level, "software", "on puts a strong PC in software rendering when it is asked for");
assert.equal(compatibility.normalizePreference("OFF"), "off", "preferences are read case-insensitively");
assert.equal(compatibility.normalizePreference("sometimes"), "auto", "and an unknown value falls back to auto");

// ── failures move the ladder, but not on the first hiccup ──────────────────
assert.equal(compatibility.escalateForFailures("normal", {}), "normal");
assert.equal(compatibility.escalateForFailures("normal", { gpu: 1 }), "software",
  "one graphics-process crash is enough to stop using the GPU");
assert.equal(compatibility.escalateForFailures("normal", { gpu: 2 }), "minimal",
  "two of them cuts Chromium to its smallest shape");
assert.equal(compatibility.escalateForFailures("normal", { "renderer-crash": 1 }), "normal",
  "one page crash is usually the page's fault");
assert.equal(compatibility.escalateForFailures("normal", { "renderer-crash": 2 }), "software");
assert.equal(compatibility.escalateForFailures("normal", { "renderer-crash": 3 }), "minimal");
assert.equal(compatibility.escalateForFailures("normal", { oom: 2 }), "software",
  "an out-of-memory kill counts with crashes");
assert.equal(compatibility.escalateForFailures("normal", { unresponsive: 2 }), "normal");
assert.equal(compatibility.escalateForFailures("normal", { unresponsive: 3 }), "trimmed");

const failed = compatibility.decideCompatibility({
  plan: strongPlan,
  probe: strong,
  failures: { gpu: 1 }
});
assert.equal(failed.level, "software", "decisions include the failure record");
assert.ok(failed.reasons.some(line => /graphics process stopped/i.test(line)),
  "and say which failure moved it");

// A level only ever moves up for a set of failures; it never drops back.
assert.equal(compatibility.maxLevel("minimal", "trimmed"), "minimal");
assert.equal(compatibility.maxLevel("trimmed", "minimal"), "minimal");

// ── the switches Chromium is actually given ────────────────────────────────
const minimal = compatibility.profileFor("minimal", { cacheMB: 48 });
for (const entry of minimal.switches) {
  assert.match(entry, /^--[a-z0-9-]+(?:=.*)?$/i, `${entry} is a command-line switch`);
}
const limits = minimal.switches.filter(entry => entry.startsWith("--renderer-process-limit"));
assert.equal(limits.length, 1, "a renderer limit is stated once, not twice");
assert.match(limits[0], /=1$/, "and the smallest level wins over the trimmed one");
const diskCache = minimal.switches.find(entry => entry.startsWith("--disk-cache-size"));
assert.equal(diskCache, `--disk-cache-size=${48 * MB}`, "cache sizes are given to Chromium in bytes");
assert.ok(compatibility.switchNames(minimal.switches).includes("process-per-site"),
  "the smallest level keeps pages of one site in one process");

const normal = compatibility.profileFor("normal");
assert.deepEqual(normal.switches, [], "the default level sets nothing");
assert.deepEqual(compatibility.switchList("trimmed"), compatibility.switchList("trimmed", {}),
  "the same budget produces the same switches");

const tinyBudget = compatibility.budgetFor({}, { memoryTotal: 1.5 * GB });
assert.equal(tinyBudget.cacheMB, 48, "a 1.5 GB machine gets the smallest cache");
const bigBudget = compatibility.budgetFor({ cacheMB: 640 }, { memoryTotal: 32 * GB });
assert.equal(bigBudget.cacheMB, 160, "a big machine's cache is still capped");
const noNumbers = compatibility.budgetFor({}, {});
assert.ok(noNumbers.cacheMB > 0, "a probe with no numbers does not produce a zero-sized cache");

// ── the record kept between launches ───────────────────────────────────────
assert.deepEqual(compatibility.parseStored(null), { preference: "auto", level: "normal", failures: {}, cacheMB: 0, updatedAt: 0 },
  "a first launch has no record");
assert.equal(compatibility.parseStored("{not json").level, "normal", "a corrupt record is ignored");
assert.equal(compatibility.parseStored({ level: "nonsense" }).level, "normal", "an unknown level is ignored");
assert.equal(compatibility.parseStored({ preference: "ON" }).preference, "on", "a stored preference is normalized");
assert.deepEqual(compatibility.parseStored({ failures: { gpu: 2, bogus: 9 } }).failures, { gpu: 2 },
  "only known failures survive the record");

assert.equal(compatibility.launchLevel({ preference: "off", level: "minimal" }), "normal",
  "off wins over a leftover level, so a PC told to drop the switches starts plain");
assert.equal(compatibility.launchLevel({ preference: "auto", level: "software" }), "software",
  "otherwise the next launch starts at the level the last run settled on");
assert.equal(compatibility.launchLevel(null), "normal", "and a first launch starts plain");

const roundTrip = compatibility.parseStored(JSON.stringify(compatibility.serializeStored({
  preference: "on",
  level: "minimal",
  failures: { gpu: 2 },
  cacheMB: 64
})));
assert.equal(roundTrip.preference, "on");
assert.equal(roundTrip.level, "minimal");
assert.equal(roundTrip.failures.gpu, 2);
assert.equal(roundTrip.cacheMB, 64, "the cache the switches were written with is kept");

// A restart is only needed when the switch names change: a different cache size
// on the same level is not worth interrupting somebody for.
assert.equal(compatibility.sameSwitchNames(
  ["--disk-cache-size=1", "--disable-gpu"],
  ["--disable-gpu", "--disk-cache-size=2"]
), true);
assert.equal(compatibility.sameSwitchNames(["--disable-gpu"], []), false);
assert.equal(compatibility.sameSwitchNames([], []), true);

// A hidden render window must not inherit throttling meant for a session.
const renderProfile = compatibility.profileFor("trimmed");
assert.equal(compatibility.webPreferencesFor(renderProfile, { surface: "render" }).backgroundThrottling, undefined);
assert.equal(compatibility.webPreferencesFor(renderProfile, { surface: "session" }).backgroundThrottling, true);

// ── the app actually uses it ───────────────────────────────────────────────
// A pure module nothing calls would pass every test above and change nothing.
const appDir = path.join(__dirname, "..", "relay-app");
const read = file => fs.readFileSync(path.join(appDir, file), "utf8");
const main = read("src/main.js");
const preload = read("src/preload.js");
const page = read("src/renderer/index.html");
const renderer = read("src/renderer/app.js");
const styles = read("src/renderer/styles.css");

assert.match(main, /const compatibility = require\("\.\/compatibility"\)/, "the app loads the module");
assert.match(main, /applyCompatibilityAtLaunch\(\)/, "the last level is applied before the first window");
assert.match(main, /compatibility\.launchLevel\(stored\)/, "and off in the record beats a leftover level");
assert.match(main, /app\.commandLine\.appendSwitch\(/, "and reaches Chromium as command-line switches");
assert.match(main, /compatibility\.webPreferencesFor\(compatibilityProfile, \{ surface: "session" \}\)/,
  "sessions take the web preferences the level asks for");
assert.match(main, /compatibility\.webPreferencesFor\(compatibilityProfile, \{ surface: "render" \}\)/,
  "the render window does too, without the background throttling");
assert.match(main, /child-process-gone/, "a dead graphics process is noticed");
assert.match(main, /noteCompatibilityFailure\("gpu"\)/, "and moves the level");
assert.match(main, /render-process-gone[\s\S]*noteCompatibilityFailure/, "a stopped session is recorded as well");
assert.match(main, /ipcMain\.handle\("compatibility:set"/, "the window can change the choice");
assert.match(main, /ipcMain\.handle\("compatibility:restart"/, "and can ask for the restart the switches need");

assert.match(preload, /setCompatibility:/, "the page can set the choice without raw IPC");
assert.match(preload, /restartCompatibility:/, "and can ask for a restart the same way");

assert.match(page, /id="capCompatChoices"/, "the Browser view has the control");
assert.match(page, /data-compat="auto"/, "including Auto");
assert.match(page, /data-compat="off"/, "Off");
assert.match(page, /id="capCompatNote"/, "and somewhere honest to say what is on");
assert.match(renderer, /function renderCompatibility\(/, "the window renders the state");
assert.match(styles, /\.capCompat/, "and the control is laid out");
