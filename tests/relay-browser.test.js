// The relay app contains a real Chromium, and Chromium is heavy enough that
// opening it on the wrong computer makes everything else on that computer
// worse. So the app measures the machine first and grades it: super fast, fast,
// medium, slow or ultra slow. These tests hold that grading to its promises — a
// strong machine gets the top tier, a weak one is still given a browser with
// everything trimmed, and the budget that follows from the grade is enforced.
//
// The second half is about the folders. One relay can serve several people, and
// the only separation worth having is a real one: a profile, a downloads folder
// and a name per person, with no path that lets one session read another's.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { gradeMachine, admitSession, TIERS } = require("../relay-app/src/capability");
const sessions = require("../relay-app/src/sessions");

const GB = 1024 * 1024 * 1024;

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

const ordinary = {
  platform: "win32",
  arch: "x64",
  cpuModel: "Intel Core i5-10400",
  cpuCount: 6,
  memoryTotal: 16 * GB,
  memoryFree: 6 * GB,
  diskFree: 90 * GB,
  diskTotal: 500 * GB,
  gpu: "Intel UHD Graphics 630",
  loadAvg: 0.8
};

const modest = {
  platform: "win32",
  arch: "x64",
  cpuModel: "Intel Core i3-8100",
  cpuCount: 4,
  memoryTotal: 8 * GB,
  memoryFree: 1.8 * GB,
  diskFree: 12 * GB,
  diskTotal: 240 * GB,
  gpu: "unknown",
  loadAvg: 0.2
};

const cramped = {
  platform: "win32",
  arch: "x64",
  cpuModel: "Intel Celeron N3060",
  cpuCount: 2,
  memoryTotal: 4 * GB,
  memoryFree: 0.8 * GB,
  diskFree: 4 * GB,
  diskTotal: 64 * GB,
  gpu: "unknown",
  loadAvg: 0.1
};

const hopeless = {
  platform: "win32",
  arch: "x64",
  cpuCount: 1,
  memoryTotal: 1.5 * GB,
  memoryFree: 220 * 1024 * 1024,
  diskFree: 2 * GB,
  diskTotal: 32 * GB,
  loadAvg: 0
};

// ── the verdict ────────────────────────────────────────────────────────────
const top = gradeMachine(strong);
assert.equal(top.tier, "superb", "a 16-core machine with 20 GB free is graded super fast");
assert.equal(top.label, "Super fast", "and says so in the words the window uses");
assert.equal(top.maxSessions, 4, "the top grade carries four sessions");
assert.ok(top.reasons.some(line => /16 logical cores/.test(line)), "the verdict names the cores it counted");
assert.ok(top.reasons.some(line => /free of/.test(line)), "and the memory it found");

const mid = gradeMachine(ordinary);
assert.equal(mid.tier, "fast", "a six-core machine with 6 GB free is graded fast");
assert.equal(mid.maxSessions, 3);

const small = gradeMachine(modest);
assert.equal(small.tier, "medium", "4 cores and 1.8 GB free lands in medium");
assert.equal(small.maxSessions, 2);
assert.equal(small.animations, "reduced", "and the window trims its own animation to leave room");

const tight = gradeMachine(cramped);
assert.equal(tight.tier, "slow", "a machine with under a gigabyte free is graded slow, not fast");
assert.equal(tight.maxSessions, 1, "slow means one session, deliberately");

// The smallest machines are no longer turned away: 1.5 GB of memory in total is
// cramped, but it is enough for one stripped-back Chromium, so the grade is
// Ultra slow rather than a refusal.
const none = gradeMachine(hopeless);
assert.equal(none.tier, "ultraSlow", "1.5 GB of memory in total is graded ultra slow, not refused");
assert.equal(none.label, "Ultra slow");
assert.equal(none.maxSessions, 1, "an ultra slow machine still opens one session");
assert.ok(none.memoryPerSessionMB > 0 && none.memoryPerSessionMB < 520, "with a smaller memory budget than slow");
assert.ok(none.reasons.some(line => /memory/.test(line)), "and the window is told why");
assert.ok(none.warnings.some(line => /slowly/.test(line)), "and is warned that pages will be slow");

// Nothing grades that way any more: the Don't load verdict is gone.
assert.equal(TIERS.blocked, undefined, "there is no Don't load tier left to hand out");
assert.ok(!Object.values(TIERS).some(spec => spec.maxSessions === 0), "every tier can open at least one session");

// Disk is the other floor that used to refuse outright.
const noDisk = gradeMachine({ ...modest, diskFree: 120 * 1024 * 1024 });
assert.equal(noDisk.tier, "ultraSlow", "under 400 MB of disk grades ultra slow instead of refusing");
assert.ok(noDisk.reasons.some(line => /disk/i.test(line)), "and says why the cache was cut down");

// A busy machine is downgraded even when its numbers look good: free memory is
// not headroom if something else is already using the cores.
const busy = gradeMachine({ ...ordinary, loadAvg: 9 });
assert.ok(busy.score < mid.score, "a high load average lowers the score");
assert.ok(busy.warnings.some(line => /Load average/.test(line)), "and is reported as a warning");

// A machine with plenty of memory already spent should not be sold on the top
// grade just because it has the cores for it.
const full = gradeMachine({ ...strong, memoryFree: 3 * GB });
assert.notEqual(full.tier, "superb", "3 GB free is not super fast, however many cores there are");

// Every tier the window can show is a real tier with words attached.
for (const key of ["superb", "fast", "medium", "slow", "ultraSlow"]) {
  assert.ok(TIERS[key], `${key} exists`);
  assert.equal(typeof TIERS[key].label, "string");
  assert.ok(TIERS[key].label.length > 0);
}
assert.equal(TIERS.ultraSlow.maxSessions, 1);
assert.equal(TIERS.ultraSlow.label, "Ultra slow");

// ── the budget the verdict implies ─────────────────────────────────────────
assert.equal(admitSession(top, 0, 20 * GB).ok, true, "an empty top-grade machine admits a session");
assert.equal(admitSession(top, 4, 20 * GB).ok, false, "and refuses a fifth");
assert.match(admitSession(top, 4, 20 * GB).reason, /Super fast/, "the refusal names the grade that limited it");
assert.equal(admitSession(tight, 1, 4 * GB).ok, false, "a slow machine refuses a second session");
assert.equal(admitSession(none, 0, 8 * GB).ok, true, "even an ultra slow machine admits its one session");
assert.equal(admitSession(none, 1, 8 * GB).ok, false, "but only one");
assert.equal(admitSession(null, 0, 8 * GB).ok, false, "and nothing opens before the machine is measured");
assert.equal(admitSession(top, 0, 200 * 1024 * 1024).ok, false,
  "a machine that has since run out of memory is refused even if its grade was good");

// ── session folders ────────────────────────────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-sessions-"));
try {
  assert.deepEqual(sessions.listSessions(root), [], "a fresh install has no sessions");

  const first = sessions.createSession(root, "Jamie");
  assert.equal(first.ok, true);
  assert.equal(first.session.name, "Jamie");
  assert.ok(fs.existsSync(path.join(first.session.folder, "session.json")), "each folder carries its own record");
  assert.ok(fs.existsSync(path.join(first.session.folder, "Downloads")), "and its own downloads folder");
  assert.equal(first.session.partition, `persist:veyra-${first.session.id}`,
    "each session gets a Chromium profile of its own, named after the folder");

  const second = sessions.createSession(root, "Alex");
  assert.notEqual(second.session.folder, first.session.folder, "two people never share a folder");
  assert.notEqual(second.session.partition, first.session.partition, "or a browser profile");

  const listed = sessions.listSessions(root);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map(item => item.name).sort(), ["Alex", "Jamie"]);

  // Work inside one session shows up in that session's size, not the other's.
  fs.writeFileSync(path.join(second.session.folder, "Downloads", "game.zip"), Buffer.alloc(4096));
  const after = sessions.listSessions(root);
  const jamie = after.find(item => item.name === "Jamie");
  const alex = after.find(item => item.name === "Alex");
  assert.equal(alex.downloads, 1, "the download is counted in the session that made it");
  assert.equal(jamie.downloads, 0, "and not in anyone else's");
  assert.ok(alex.bytes > jamie.bytes, "the folder size follows the file");

  sessions.touchSession(root, first.session.id, { url: "https://example.com/", name: "Jamie B" });
  const touched = sessions.listSessions(root).find(item => item.id === first.session.id);
  assert.equal(touched.url, "https://example.com/", "a session remembers where it was left");
  assert.equal(touched.name, "Jamie B", "and can be renamed without moving the folder");

  // A crafted id must not escape the sessions folder.
  const escaped = sessions.folderFor(root, "../../etc");
  assert.ok(escaped === "" || escaped.startsWith(root + path.sep), "an id can never point outside the sessions folder");
  assert.ok(!escaped.includes(".."), "and no crafted id survives as a path separator");
  assert.equal(sessions.folderFor(root, ".."), "", "a session called .. is no session at all");
  assert.match(sessions.folderFor(root, "s-abc"), /s-abc$/);

  assert.equal(sessions.removeSession(root, first.session.id).ok, true);
  assert.equal(sessions.listSessions(root).length, 1, "removing a session removes exactly one folder");
  assert.equal(sessions.removeSession(root, first.session.id).ok, false, "and removing it twice says so");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// ── the window and the engine are wired together ───────────────────────────
const appDir = path.join(__dirname, "..", "relay-app");
const read = file => fs.readFileSync(path.join(appDir, file), "utf8");
const main = read("src/main.js");
const preload = read("src/preload.js");
const page = read("src/renderer/index.html");
const renderer = read("src/renderer/app.js");
const styles = read("src/renderer/styles.css");

// The browser draws where the page says, so the page has to say.
assert.match(main, /new WebContentsView\(/, "the browser is a real Chromium view, not an iframe");
assert.match(main, /browser:setBounds|browser:bounds/, "the window tells the view where to sit");
assert.match(main, /contentView\.addChildView/, "and attaches it to the window's own view tree");
assert.match(main, /admitSession\(/, "before opening, the budget from the measurement is enforced");
assert.match(main, /partition: sessionsStore\.partitionFor\(id\)/, "each view opens in that session's own profile");
assert.match(main, /wireBrowserDownloads\(/, "downloads from a browser session are captured");
assert.match(main, /closeAllBrowserSessions\("the window was rebuilt"\)/,
  "rebuilding the window for background mode closes sessions cleanly instead of crashing them");

for (const channel of ["capacity:probe", "sessions:create", "sessions:remove", "browser:open", "browser:navigate", "browser:back", "browser:forward", "browser:reload", "browser:stop", "browser:bounds"]) {
  assert.ok(main.includes(`"${channel}"`), `the app handles ${channel}`);
}
for (const bridge of ["capacity:", "createSession:", "removeSession:", "openBrowser:", "closeBrowser:", "browserNavigate:", "browserBack:", "browserForward:", "browserReload:", "browserBounds:"]) {
  assert.ok(preload.includes(bridge), `the window can reach ${bridge}`);
}

// The window never gets a way to run code in the browser view.
assert.doesNotMatch(main, /executeJavaScript/, "the page cannot execute code inside a session");

assert.match(page, /data-view="browser"/, "there is a Browser tab");
assert.match(page, /id="capTierLabel"/, "the tab shows the verdict");
assert.match(page, /id="capCores"/, "with the CPU it counted");
assert.match(page, /id="capRam"/, "the memory it found");
assert.match(page, /id="sessionGrid"/, "and the session folders");
assert.match(page, /id="brViewport"/, "the browser has a viewport of its own");
assert.match(page, /id="brUrl"/, "an address bar");
assert.match(page, /id="sessionNew"/, "and a way to make a new session");

assert.match(renderer, /TIER_WORDS = \{ superb: "Super fast", fast: "Fast", medium: "Medium", slow: "Slow", ultraSlow: "Ultra slow" \}/,
  "the verdicts are shown in plain words, with no Don't load among them");
assert.doesNotMatch(renderer, /Don't load/, "the window has no Don't load wording left");
assert.match(renderer, /function syncStageBounds\(/, "the window measures the viewport before telling the engine where to draw");
assert.match(renderer, /ResizeObserver/, "and keeps measuring when the window changes size");
assert.match(renderer, /suspendSurface\(true\)/, "a dialog hides the browser view instead of being drawn behind it");

// The tab is meant to look like something, so its pieces have styles of their own.
for (const cls of [".capCard", ".capStat", ".sessionCard", ".stage", ".stageChrome", ".stageUrl", ".stageViewport"]) {
  assert.ok(styles.includes(cls), `${cls} is styled`);
}
assert.match(styles, /\.view\[data-view="browser"\]\.isBrowsing/, "an open session takes the whole tab");

// A second ipcMain.handle on the same channel throws at startup and silently
// kills every handler registered after it, so the app boots with half a bridge.
const handled = [...main.matchAll(/ipcMain\.handle\("([^"]+)"/g)].map(match => match[1]);
const duplicates = handled.filter((channel, index) => handled.indexOf(channel) !== index);
assert.deepEqual(duplicates, [], `every ipc channel is registered once, got repeats: ${duplicates.join(", ")}`);
assert.match(preload, /browserUse: \(\) => ipcRenderer\.invoke\("browser:useState"\)/, "the browser tab reads its own state channel");
assert.equal(handled.filter(channel => channel === "browser:state").length, 1, "the browser-picker channel is not reused for the browser tab");

console.log("relay-browser: capability grades, session isolation and the wired window all check out");
