"use strict";

/**
 * What this computer can carry.
 *
 * The relay app contains a real Chromium. That is the point of it — a page loads
 * on this computer's own connection, with this computer's own CPU, instead of
 * being rendered on a server somewhere. The cost is that Chromium is heavy: a
 * couple of tabs is hundreds of megabytes and a whole core while a page paints.
 *
 * So the app measures the machine before it offers the browser, and answers with
 * one of five verdicts — superb, fast, medium, slow, or ultra slow — plus the
 * numbers behind the verdict. The window shows the verdict and the reasoning;
 * the browser refuses to open past the budget it implies. There is no verdict
 * that shuts Chromium out entirely: the weakest machine still gets one session,
 * stripped to the frame, so the browser works for everybody.
 *
 * Everything here is a pure function of a probe, because a verdict that depends
 * on the machine should be testable without the machine.
 */

const MB = 1024 * 1024;
const GB = 1024 * MB;

const TIERS = {
  superb: {
    key: "superb",
    label: "Super fast",
    blurb: "Chromium gets real headroom here — several sessions at once, no trimming.",
    maxSessions: 4,
    memoryPerSessionMB: 1280,
    cacheMB: 640,
    animations: "full",
    preload: "aggressive",
    tone: "great"
  },
  fast: {
    key: "fast",
    label: "Fast",
    blurb: "Comfortable. Three sessions at once, each with room to breathe.",
    maxSessions: 3,
    memoryPerSessionMB: 960,
    cacheMB: 448,
    animations: "full",
    preload: "normal",
    tone: "good"
  },
  medium: {
    key: "medium",
    label: "Medium",
    blurb: "Fine for a couple of sessions. The app trims caches sooner and keeps one tab warm.",
    maxSessions: 2,
    memoryPerSessionMB: 720,
    cacheMB: 256,
    animations: "reduced",
    preload: "normal",
    tone: "fair"
  },
  slow: {
    key: "slow",
    label: "Slow",
    blurb: "One session, deliberately. Chromium will work, but this machine is close to its limit.",
    maxSessions: 1,
    memoryPerSessionMB: 520,
    cacheMB: 128,
    animations: "none",
    preload: "minimal",
    tone: "poor"
  },
  ultraSlow: {
    key: "ultraSlow",
    label: "Ultra slow",
    blurb: "The smallest machine Chromium will run on. One session with everything trimmed — pages load one at a time and the relay keeps working beside it.",
    maxSessions: 1,
    memoryPerSessionMB: 360,
    cacheMB: 48,
    animations: "none",
    preload: "none",
    tone: "bad"
  }
};

const TIER_ORDER = ["ultraSlow", "slow", "medium", "fast", "superb"];

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * Turn a raw probe into a verdict.
 *
 * The probe is deliberately plain numbers — the caller reads them from `os`,
 * `fs.statfs` and Electron's GPU info, and the tests hand them over directly.
 */
function gradeMachine(probe = {}) {
  const cores = Math.max(1, Number(probe.cpuCount) || 1);
  const totalBytes = Number(probe.memoryTotal) || 0;
  const freeBytes = Number(probe.memoryFree) || Math.round(totalBytes * 0.5);
  const diskFreeBytes = Number(probe.diskFree) || 0;
  const diskTotalBytes = Number(probe.diskTotal) || 0;
  const load = Number(probe.loadAvg) || 0;

  const totalGB = totalBytes / GB;
  const freeGB = freeBytes / GB;
  const diskFreeGB = diskFreeBytes / GB;
  const freeShare = totalBytes ? freeBytes / totalBytes : 0;

  const reasons = [];
  const warnings = [];

  // Below a browser's comfortable floor the answer used to be "Do not load".
  // It is not: a small computer still gets Chromium, just in the smallest shape
  // it can take. Ultra slow is one session with the cache, animations and
  // preloading all cut away, so the browser opens rather than the person being
  // turned away for owning a slow PC.
  if (totalBytes && totalGB < 2) {
    reasons.push(`Only ${totalGB.toFixed(1)} GB of memory in total — Chromium alone wants about 1 GB, so it opens in ultra slow mode.`);
    return finish("ultraSlow", reasons, warnings, probe);
  }
  if (totalBytes && freeGB < 0.45) {
    reasons.push(`Only ${Math.round(freeBytes / MB)} MB of memory is free right now — one stripped-back session, and close what you can first.`);
    return finish("ultraSlow", reasons, warnings, probe);
  }
  if (diskTotalBytes && diskFreeGB < 0.4) {
    reasons.push(`Only ${Math.round(diskFreeBytes / MB)} MB of disk left — the browser cache is cut to ${TIERS.ultraSlow.cacheMB} MB to fit.`);
    return finish("ultraSlow", reasons, warnings, probe);
  }

  let score = 0;
  score += clamp((cores - 1) * 9, 0, 45);
  score += clamp(freeGB * 8, 0, 40);
  score += clamp(diskFreeGB * 0.6, 0, 8);
  score += freeShare > 0.45 ? 6 : freeShare > 0.25 ? 3 : 0;
  if (load > 4) score -= 8;
  else if (load > 2) score -= 4;
  if (probe.gpu && probe.gpu !== "unknown") score += 3;

  reasons.push(`${cores} logical core${cores === 1 ? "" : "s"}${probe.cpuModel ? ` (${probe.cpuModel})` : ""}.`);
  reasons.push(`${formatBytes(freeBytes)} free of ${formatBytes(totalBytes)} memory.`);
  if (diskFreeBytes) reasons.push(`${formatBytes(diskFreeBytes)} free on disk.`);
  if (load > 2) warnings.push(`Load average is ${load.toFixed(1)} — something else is already busy.`);
  if (freeShare < 0.2 && totalGB >= 8) warnings.push("Most of this machine's memory is already in use.");

  let tier = "medium";
  if (score >= 68 && cores >= 8 && freeGB >= 6) tier = "superb";
  else if (score >= 50 && cores >= 4 && freeGB >= 3) tier = "fast";
  else if (score >= 26 && freeGB >= 1.4) tier = "medium";
  else if (freeGB >= 0.45) tier = "slow";
  else tier = "ultraSlow";

  // Eight cores and 3 GB free is still "fast" rather than "superb": the top
  // tier is for machines that can carry several people at once.
  if (tier === "superb" && freeGB < 5) tier = "fast";
  return finish(tier, reasons, warnings, probe, score);
}

function finish(tier, reasons, warnings, probe, score = 0) {
  const spec = TIERS[tier] || TIERS.ultraSlow;
  if (tier === "ultraSlow") warnings.push("Expect pages to load slowly, one at a time — the relay itself keeps working normally.");
  return {
    ...spec,
    tier,
    rank: TIER_ORDER.indexOf(tier),
    score: Math.round(clamp(score, 0, 100)),
    reasons,
    warnings,
    machine: {
      platform: probe.platform || "",
      arch: probe.arch || "",
      cpuModel: probe.cpuModel || "",
      cores: Number(probe.cpuCount) || 0,
      memoryTotal: Number(probe.memoryTotal) || 0,
      memoryFree: Number(probe.memoryFree) || 0,
      diskFree: Number(probe.diskFree) || 0,
      diskTotal: Number(probe.diskTotal) || 0,
      gpu: probe.gpu || "unknown",
      loadAvg: Number(probe.loadAvg) || 0,
      battery: probe.battery || null
    },
    checkedAt: Date.now()
  };
}

/**
 * May one more session open, given the verdict and what is already running?
 * The budget is the tier's session count, but two sessions on a machine whose
 * free memory has since collapsed is still a bad idea, so the live numbers get
 * a say too.
 */
function admitSession(plan, running = 0, freeBytes = 0) {
  if (!plan) return { ok: false, reason: "This computer has not been checked yet." };
  if (!plan.maxSessions) {
    return { ok: false, reason: plan.blurb || "This computer cannot carry a browser right now." };
  }
  if (running >= plan.maxSessions) {
    return {
      ok: false,
      reason: `This computer's verdict is ${plan.label}: up to ${plan.maxSessions} browser session${plan.maxSessions === 1 ? "" : "s"} at once. Close one first.`
    };
  }
  if (freeBytes && freeBytes < plan.memoryPerSessionMB * MB * 0.55) {
    return {
      ok: false,
      reason: `Only ${formatBytes(freeBytes)} of memory is free now — a session needs about ${plan.memoryPerSessionMB} MB. Close something first.`
    };
  }
  return { ok: true };
}

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < MB) return `${(n / 1024).toFixed(0)} kB`;
  if (n < GB) return `${(n / MB).toFixed(0)} MB`;
  return `${(n / GB).toFixed(1)} GB`;
}

module.exports = { TIERS, TIER_ORDER, gradeMachine, admitSession, formatBytes };
