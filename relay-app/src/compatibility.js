"use strict";

/**
 * Compatibility mode.
 *
 * `capability.js` answers how much Chromium this computer is allowed to open.
 * It does not change how Chromium itself starts: a PC graded "ultra slow" still
 * gets the same GPU process, the same renderer count and the same caches as a
 * workstation. That is fine until the graphics driver is the thing Chromium
 * cannot get on with — then the session dies, the relay looks broken, and the
 * person is told nothing they can act on.
 *
 * Compatibility mode is the second half. It is a short ladder of Chromium
 * settings, chosen from the same probe plus the failures the app has actually
 * seen, that turns the heavy parts of Chromium off one at a time:
 *
 *   normal    Chromium as it ships.
 *   trimmed   smaller caches, fewer background jobs, no spellcheck work.
 *   software  graphics acceleration off, so pages paint on the CPU.
 *   minimal   one renderer process and site isolation relaxed, which is the
 *             smallest Chromium that still loads a page.
 *
 * Nothing here refuses to open a browser. A PC that still cannot carry Relay
 * Chromium gets the smallest Chromium instead, and the switches are written
 * down so the next launch starts that way rather than failing the same way
 * again.
 *
 * Launch switches can only be read by Electron before the first window exists,
 * so a change has two halves: the web preferences take effect on the next
 * session opened, and the command-line switches wait for a restart. The app
 * says which half is which instead of pretending a restart did nothing.
 *
 * Everything in this file is a pure function of its arguments. A verdict about
 * a machine should be testable without the machine.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

const FAILURE_KINDS = ["gpu", "renderer-crash", "oom", "unresponsive"];
const PREFERENCES = ["auto", "on", "off"];

/**
 * The feature list Chromium is asked to skip in software and minimal mode.
 * Only long-standing feature names are used: an unknown name is ignored by
 * Chromium, but a typo here would silently do nothing, so these are kept few.
 */
const LOW_END_FEATURES = "CalculateNativeWinOcclusion,HardwareMediaKeyHandling,MediaSessionService";

const LEVELS = {
  normal: {
    key: "normal",
    rank: 0,
    active: false,
    label: "Compatibility mode off",
    blurb: "Chromium runs with the settings it ships with.",
    webPreferences: {}
  },
  trimmed: {
    key: "trimmed",
    rank: 1,
    active: true,
    label: "Compatibility mode",
    blurb: "Smaller caches, fewer background jobs and no spellcheck work — Chromium still uses the graphics card to paint.",
    webPreferences: {
      backgroundThrottling: true,
      spellcheck: false,
      v8CacheOptions: "none"
    }
  },
  software: {
    key: "software",
    rank: 2,
    active: true,
    label: "Compatibility mode · software rendering",
    blurb: "Graphics acceleration is off, so pages paint on the CPU. Slower, but it paints on PCs whose graphics driver Chromium trips over.",
    webPreferences: {
      backgroundThrottling: true,
      spellcheck: false,
      webgl: false,
      enableWebSQL: false,
      v8CacheOptions: "none"
    }
  },
  minimal: {
    key: "minimal",
    rank: 3,
    active: true,
    label: "Compatibility mode · smallest Chromium",
    blurb: "One renderer process, site isolation relaxed and the caches cut to the bone — the smallest Chromium that still loads a page.",
    webPreferences: {
      backgroundThrottling: true,
      spellcheck: false,
      webgl: false,
      enableWebSQL: false,
      v8CacheOptions: "none"
    }
  }
};

const LEVEL_ORDER = ["normal", "trimmed", "software", "minimal"];

// GPU names that mean "there is no graphics card here, something is drawing in
// software already". Chromium's GPU process on top of these is the usual reason
// a page loads in one browser and not in Relay Chromium.
const SOFTWARE_GPU = /basic render|llvmpipe|swiftshader|software rasterizer|virtualbox|vmware|parallels|remote display|warp/i;

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function levelFor(key) {
  return LEVELS[key] || LEVELS.normal;
}

function maxLevel(a, b) {
  const left = typeof a === "string" ? levelFor(a) : a;
  const right = typeof b === "string" ? levelFor(b) : b;
  return (left.rank >= right.rank ? left : right).key;
}

function normalizePreference(value) {
  const clean = String(value || "").trim().toLowerCase();
  return PREFERENCES.includes(clean) ? clean : "auto";
}

/**
 * The size of the things compatibility mode is allowed to shrink.
 *
 * These come from the capability verdict where it has an opinion (`cacheMB`),
 * and from the machine's own memory where it does not. Missing numbers are
 * treated as unknown rather than as zero, so a probe that failed does not
 * silently produce a 48 MB cache.
 */
function budgetFor(plan, probe = {}) {
  const machine = plan?.machine || {};
  const totalBytes = Number(probe.memoryTotal) || Number(machine.memoryTotal) || 0;
  const totalGB = totalBytes / GB;
  const planned = Number(plan?.cacheMB);
  const cacheMB = planned > 0
    ? clamp(Math.round(planned / 2), 32, 160)
    : totalGB && totalGB < 2.5
      ? 48
      : totalGB && totalGB < 5
        ? 64
        : 128;
  return { cacheMB, totalGB };
}

function cacheSwitch(value) {
  return String(Math.round(Number(value) || 0) * MB);
}

/**
 * The switches one level asks for.
 *
 * Later entries replace earlier ones of the same name, so `minimal` can tighten
 * a renderer limit that `trimmed` set instead of asking Chromium to apply both.
 */
function switchList(levelKey, budget = {}) {
  const cacheMB = Number(budget.cacheMB) || 128;
  const level = levelFor(levelKey);

  const switches = [];
  if (level.rank >= 1) {
    switches.push(
      "--renderer-process-limit=2",
      "--disable-background-networking",
      "--disable-breakpad",
      `--disk-cache-size=${cacheSwitch(cacheMB)}`,
      `--media-cache-size=${cacheSwitch(cacheMB)}`
    );
  }
  if (level.rank >= 2) {
    switches.push(
      "--disable-gpu",
      "--disable-gpu-compositing",
      "--disable-gpu-rasterization",
      "--disable-accelerated-2d-canvas",
      "--disable-accelerated-video-decode",
      "--disable-zero-copy",
      "--disable-dev-shm-usage",
      `--disable-features=${LOW_END_FEATURES}`
    );
  }
  if (level.rank >= 3) {
    switches.push(
      "--renderer-process-limit=1",
      "--disable-site-isolation-trials",
      "--process-per-site"
    );
  }

  // Deduplicate by switch name, keeping the last value given. The stored text
  // keeps its dashes: this list is handed to Electron as it stands.
  const byName = new Map();
  for (const entry of switches) {
    const [name, value] = splitSwitch(entry);
    byName.set(name, value === undefined ? `--${name}` : `--${name}=${value}`);
  }
  return [...byName.values()];
}

function splitSwitch(entry) {
  const text = String(entry || "");
  const withoutDashes = text.replace(/^--/, "");
  const index = withoutDashes.indexOf("=");
  if (index === -1) return [withoutDashes, undefined];
  return [withoutDashes.slice(0, index), withoutDashes.slice(index + 1)];
}

function switchNames(entries = []) {
  return [...new Set(entries.map(entry => splitSwitch(entry)[0]))];
}

function profileFor(levelKey, budget = {}) {
  const level = levelFor(levelKey);
  return {
    ...level,
    level: level.key,
    switches: switchList(level.key, budget),
    webPreferences: { ...level.webPreferences },
    cacheMB: Number(budget.cacheMB) || 0
  };
}

function gpuIsSoftware(gpu) {
  return SOFTWARE_GPU.test(String(gpu || ""));
}

/**
 * What this computer should be running, and why.
 *
 * `failures` is the record of what Chromium has already done on this PC. A
 * graphics-process crash is machine-level, so one is enough to stop using the
 * GPU. A renderer crash and an out-of-memory kill are often the page's fault,
 * so those need to happen twice before Chromium is cut down, and three times
 * before it is cut to the smallest shape.
 */
function decideCompatibility({ plan, probe = {}, preference = "auto", failures = {}, fallbackLevel = "" } = {}) {
  const pref = normalizePreference(preference);
  const budget = budgetFor(plan, probe || {});
  const reasons = [];

  if (pref === "off") {
    return {
      ...profileFor("normal", budget),
      preference: pref,
      reasons: ["Compatibility mode is switched off here, so Chromium keeps its default settings."]
    };
  }

  let level = pref === "on" ? "software" : fallbackLevel && !plan ? fallbackLevel : "normal";
  if (pref === "on") {
    reasons.push("Compatibility mode was turned on for this PC, so Chromium runs with software rendering and smaller caches.");
  } else if (!plan) {
    // Nothing has been measured yet. Keep whatever the last launch settled on
    // rather than quietly resetting the ladder while the window opens.
    level = maxLevel(level, fallbackLevel || "normal");
    reasons.push("This PC has not been measured since the app started, so the last compatibility level is kept.");
  } else {
    const tier = String(plan.tier || "");
    if (tier === "ultraSlow") {
      level = maxLevel(level, "software");
      reasons.push("The browser check graded this PC Ultra slow, so graphics acceleration is off before anything fails.");
    } else if (tier === "slow") {
      level = maxLevel(level, "trimmed");
      reasons.push("The browser check graded this PC Slow, so Chromium's caches and background work are trimmed.");
    }

    const machine = plan.machine || {};
    const totalGB = budget.totalGB || (Number(machine.memoryTotal) || 0) / GB;
    const gpu = String(probe?.gpu || machine.gpu || "");
    const diskFree = Number(probe?.diskFree) || Number(machine.diskFree) || 0;

    if (gpuIsSoftware(gpu)) {
      level = maxLevel(level, "software");
      reasons.push(`No usable graphics card was reported (“${gpu}”), so Chromium's GPU process is the likely reason a page will not paint.`);
    } else if (String(gpu).trim().toLowerCase() === "unknown" && ["slow", "ultraSlow"].includes(tier)) {
      level = maxLevel(level, "software");
      reasons.push("This PC could not name a graphics card and was graded weak, so Chromium paints in software.");
    }

    if (totalGB && totalGB < 3) {
      level = maxLevel(level, "software");
      reasons.push(`Only ${totalGB.toFixed(1)} GB of memory in total — software rendering leaves more of it for the page.`);
    } else if (totalGB && totalGB < 5) {
      level = maxLevel(level, "trimmed");
      reasons.push(`This PC has ${totalGB.toFixed(1)} GB of memory in total, so Chromium's caches are trimmed.`);
    }

    if (String(probe?.arch || machine.arch || "") === "ia32") {
      level = maxLevel(level, "trimmed");
      reasons.push("This is a 32-bit system, so Chromium is kept to smaller caches and fewer processes.");
    }

    if (diskFree && diskFree < 1 * GB) {
      level = maxLevel(level, "trimmed");
      reasons.push("Less than 1 GB of disk is free, so Chromium's cache is shrunk to fit.");
    }
  }

  const escalated = escalateForFailures(level, failures, reasons);
  return {
    ...profileFor(escalated, budget),
    preference: pref,
    reasons
  };
}

/**
 * Move up the ladder for the failures already recorded.
 *
 * The reasons are appended to the same list the caller shows, so a person can
 * read "Chromium's graphics process stopped twice" instead of finding the mode
 * changed and not knowing why.
 */
function escalateForFailures(levelKey, failures = {}, reasons = []) {
  let level = levelKey;
  const counts = {};
  for (const kind of FAILURE_KINDS) {
    const raw = Number(failures?.[kind]);
    counts[kind] = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }

  if (counts.gpu >= 1) {
    level = maxLevel(level, counts.gpu >= 2 ? "minimal" : "software");
    reasons.push(`Chromium's graphics process stopped ${counts.gpu} time${counts.gpu === 1 ? "" : "s"} on this PC, so acceleration is off${counts.gpu >= 2 ? " and Chromium is in its smallest shape" : ""}.`);
  }
  const pageCrashes = counts["renderer-crash"] + counts.oom;
  if (pageCrashes >= 2) {
    level = maxLevel(level, pageCrashes >= 3 ? "minimal" : "software");
    reasons.push(`A browser session stopped ${pageCrashes} times (${counts.oom ? "out of memory" : "renderer crash"}), so Chromium is being cut down further.`);
  }
  if (counts.unresponsive >= 3) {
    level = maxLevel(level, "trimmed");
    reasons.push("Pages have hung three times or more, so background work is trimmed.");
  }
  return level;
}

/**
 * The record kept between launches. Only what is needed to start the same way
 * again: the choice, the level it had reached, the failures behind it, and the
 * cache size those switches were written with.
 */
function parseStored(value) {
  const empty = { preference: "auto", level: "normal", failures: {}, cacheMB: 0, updatedAt: 0 };
  let source = value;
  if (typeof source === "string") {
    try { source = JSON.parse(source); } catch { return empty; }
  }
  if (!source || typeof source !== "object") return empty;

  const failures = {};
  for (const kind of FAILURE_KINDS) {
    const count = Number(source.failures?.[kind]);
    if (Number.isFinite(count) && count > 0) failures[kind] = Math.floor(count);
  }
  return {
    preference: normalizePreference(source.preference),
    level: LEVELS[source.level] ? source.level : "normal",
    failures,
    cacheMB: Number(source.cacheMB) > 0 ? Math.round(Number(source.cacheMB)) : 0,
    updatedAt: Number(source.updatedAt) || 0
  };
}

/**
 * The level Chromium should start at on the next launch.
 *
 * A record that says "off" and "minimal" at once can only come from an
 * interrupted write or a hand edit. Off wins: the choice is the newer fact, and
 * starting a machine with switches it was told to drop is worse than starting it
 * plain for one launch.
 */
function launchLevel(stored) {
  const state = parseStored(stored);
  return state.preference === "off" ? "normal" : state.level;
}

function serializeStored({ preference, level, failures, cacheMB } = {}) {
  const state = parseStored({ preference, level, failures, cacheMB, updatedAt: Date.now() });
  return { preference: state.preference, level: state.level, failures: state.failures, cacheMB: state.cacheMB, updatedAt: Date.now() };
}

function sameSwitchNames(left = [], right = []) {
  const a = switchNames(left).sort();
  const b = switchNames(right).sort();
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * Web preferences for one surface, without the keys a hidden render window
 * must not inherit. Background throttling is right for a session somebody is
 * looking at and wrong for a render the relay is waiting on.
 */
function webPreferencesFor(profile, { surface = "session" } = {}) {
  const prefs = { ...(profile?.webPreferences || {}) };
  if (surface !== "session") delete prefs.backgroundThrottling;
  return prefs;
}

module.exports = {
  LEVELS,
  LEVEL_ORDER,
  FAILURE_KINDS,
  PREFERENCES,
  normalizePreference,
  levelFor,
  maxLevel,
  budgetFor,
  switchList,
  switchNames,
  splitSwitch,
  profileFor,
  decideCompatibility,
  escalateForFailures,
  parseStored,
  serializeStored,
  launchLevel,
  sameSwitchNames,
  webPreferencesFor
};
