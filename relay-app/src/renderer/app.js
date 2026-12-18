"use strict";

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

let snapshot = null;
let apps = [];
let downloads = [];
let dlFilter = "all";
let appFilter = "all";
let appQuery = "";
let vpnBusy = false;
let lastVpnRender = 0;

// ── small helpers ───────────────────────────────────────────────────────────
function bytes(value) {
  const n = Number(value || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function perSecond(value) {
  const n = Number(value || 0);
  if (!n) return "";
  return `${bytes(n)}/s`;
}

function clock(seconds) {
  const total = Math.max(0, Math.round(seconds || 0));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function ago(at) {
  if (!at) return "";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]));
}

function initials(name) {
  const extension = String(name).split(".").pop().slice(0, 4);
  return extension && extension !== name ? extension : "FILE";
}

function kindClass(kind) {
  if (["image", "video", "audio", "pdf"].includes(kind)) return "k-media";
  if (kind === "installer") return "k-installer";
  if (kind === "app") return "k-app";
  return "";
}

function iconFor(kind) {
  if (kind === "page" || kind === "app") return "globe";
  if (kind === "image" || kind === "video" || kind === "audio" || kind === "pdf") return "grid";
  if (kind === "installer") return "zap";
  if (kind === "archive") return "folder";
  return "download";
}

// ── toasts ──────────────────────────────────────────────────────────────────
function toast(title, body = "", tone = "") {
  const host = $("#toasts");
  const node = document.createElement("div");
  node.className = `toast ${tone}`.trim();
  node.innerHTML = `<div><strong>${escapeHtml(title)}</strong>${body ? `<span>${escapeHtml(body)}</span>` : ""}</div>`;
  host.appendChild(node);
  setTimeout(() => {
    node.classList.add("out");
    setTimeout(() => node.remove(), 260);
  }, tone === "bad" ? 6200 : 4200);
}

// ── modal ──────────────────────────────────────────────────────────────────
let modalResolve = null;

function ask({ title, body, yes = "Yes", no = "No", tone = "", icon = "shield" }) {
  if (modalResolve) { modalResolve(false); modalResolve = null; }
  $("#modalTitle").textContent = title;
  $("#modalBody").textContent = body || "";
  $("#modalYes").textContent = yes;
  $("#modalNo").textContent = no;
  $("#modalYes").classList.toggle("danger", tone === "danger");
  $("#modalYes").classList.toggle("primary", tone !== "danger");
  $("#modalGlyph").innerHTML = `<svg><use href="#i-${icon}"/></svg>`;
  $("#modalWrap").hidden = false;
  suspendSurface(true);
  $("#modalNo").focus();
  return new Promise(resolve => { modalResolve = resolve; });
}

// Same modal, with somewhere to type. Used for names — a session folder, a new
// label for one — where a yes/no answer cannot say what is wanted.
function askText({ title, body, value = "", placeholder = "", yes = "Save" }) {
  if (modalResolve) { modalResolve(null); modalResolve = null; }
  $("#modalTitle").textContent = title;
  $("#modalBody").textContent = body || "";
  $("#modalYes").textContent = yes;
  $("#modalNo").textContent = "Cancel";
  $("#modalYes").classList.remove("danger");
  $("#modalYes").classList.add("primary");
  $("#modalGlyph").innerHTML = '<svg><use href="#i-plus"/></svg>';
  const field = $("#modalInput");
  field.hidden = false;
  field.value = value;
  field.placeholder = placeholder;
  $("#modalWrap").hidden = false;
  suspendSurface(true);
  setTimeout(() => { field.focus(); field.select(); }, 30);
  return new Promise(resolve => { modalResolve = resolve; });
}

function settleModal(answer) {
  $("#modalWrap").hidden = true;
  const field = $("#modalInput");
  const hadInput = !field.hidden;
  const typed = hadInput ? field.value.trim() : "";
  field.hidden = true;
  field.value = "";
  const resolve = modalResolve;
  modalResolve = null;
  suspendSurface(false);
  if (hadInput) resolve?.(answer === true ? typed : null);
  else resolve?.(answer === true);
}

// ── routing ────────────────────────────────────────────────────────────────
const VIEWS = ["overview", "browser", "downloads", "apps", "vpn", "log", "settings"];

function setView(view) {
  if (!VIEWS.includes(view)) view = "overview";
  $$(".navItem").forEach(button => button.classList.toggle("isOn", button.dataset.view === view));
  $$(".view").forEach(section => section.classList.toggle("isOn", section.dataset.view === view));
  $("#main").scrollTop = 0;
  if (view === "apps") refreshApps();
  if (view === "vpn") maybeScanVpn();
  if (view === "log") renderLogs();
  // Leaving the browser tab keeps its session running; it just stops being on
  // screen, so the view under the chrome is hidden rather than killed.
  if (view === "browser") refreshBrowserUse();
  else queueBounds();
}

// ── overview ───────────────────────────────────────────────────────────────
function renderStatus(next) {
  snapshot = { ...(snapshot || {}), ...next };
  const running = Boolean(next.running);
  const tunnel = String(next.tunnel || "closed");
  const config = next.config || {};
  const paired = Boolean(config.code);
  const stealth = Boolean(config.stealth && config.stealth.enabled);
  const live = running && tunnel === "open";

  $("#pairCard").hidden = paired;

  const stateText = running ? (next.waitingForSession ? "Waiting" : tunnel === "open" ? "Connected" : "Reconnecting") : "Stopped";
  $("#tbState").className = `chip ${live ? "isGood" : running ? "isWarn" : ""}`;
  $("#tbStateText").textContent = stateText;

  $("#railFoot").textContent = running
    ? next.waitingForSession ? "Waiting for a session" : tunnel === "open" ? "Connected" : "Reconnecting"
    : paired ? "Paired, stopped" : "Not paired";

  $("#headline").textContent = running
    ? next.waitingForSession
      ? "Paired and waiting — the relay picks the next session up on its own."
      : tunnel === "open" ? "Pages that refuse Veyra come through this computer." : "The link dropped; reconnecting."
    : paired ? "Stopped. Start it to carry pages again." : "Paste the command from Veyra to pair this computer.";

  $("#heroCard").classList.toggle("isLive", live);

  const tunnelText = running ? (tunnel === "open" ? "Connected" : "Reconnecting") : "Stopped";
  $("#sTunnel").textContent = tunnelText;
  $("#stateNote").textContent = running
    ? next.waitingForSession ? "waiting for a session" : live ? "relaying now" : "reconnecting"
    : paired ? "paired, not running" : "not running";

  $("#sJobs").textContent = String(next.jobs || 0);
  $("#sRenders").textContent = String(next.renders || 0);
  $("#sBytes").textContent = bytes(next.bytes);
  $("#sDrops").textContent = String(next.drops || 0);
  $("#sRecoveries").textContent = String(next.recoveries || 0);

  const toggle = $("#toggleBtn");
  toggle.querySelector("span").textContent = running ? "Stop" : "Start";
  toggle.querySelector("use").setAttribute("href", running ? "#i-pause" : "#i-play");
  toggle.classList.toggle("primary", !running);
  toggle.classList.toggle("ghost", running);

  $("#waiting").hidden = !(running && next.waitingForSession);
  const browserFound = Boolean(next.browser && next.browser.found);
  $("#noBrowser").hidden = browserFound || !paired;
  $("#lastJob").textContent = next.lastJob ? `Last job: ${next.lastJob}, ${ago(next.lastJobAt)}` : "No job yet.";

  const browserName = next.browser && next.browser.found ? String(next.browser.found).split(/[\\/]/).pop() : "Not found";
  $("#browserMini").textContent = browserName;
  $("#browserMini").style.color = browserFound ? "" : "var(--warn)";
  $("#startMini").textContent = config.startWithWindows === false ? "No" : "Yes";
  $("#stealthMini").textContent = stealth ? "Hidden" : "Visible";
  $("#hostTag").textContent = next.hostname || "this PC";

  $("#stealthToggle").className = `chip chipButton ${stealth ? "isOn" : ""}`;
  $("#stealthLabel").textContent = stealth ? "Hidden" : "Visible";
  $("#railQuietSwitch").className = `switch ${stealth ? "isOn" : ""}`;
  $("#railQuietTitle").textContent = stealth ? "Hidden in background" : "Background mode";
  $("#railQuietHint").textContent = stealth ? `${next.hotkeyLabel || "Ctrl + Alt + V"} returns` : "No taskbar button";
  $("#stealthStateTag").textContent = stealth ? "On" : "Off";
  $("#stealthOptions").classList.toggle("isOff", !stealth);

  // settings
  const set = (id, value) => { const node = $(id); if (node && node.type === "checkbox") node.checked = Boolean(value); };
  set("#setStart", config.startWithWindows !== false);
  set("#setHidden", config.startHidden !== false);
  set("#setBrowser", Boolean(config.browserWindow));
  set("#setDownloads", config.saveDownloads !== false);
  set("#setNotifications", config.notifications !== false);
  set("#setAutoUpdate", config.autoUpdate === true);
  set("#setStealth", stealth);
  set("#setHideTaskbar", config.stealth?.hideFromTaskbar !== false);
  set("#setHideAltTab", config.stealth?.hideFromAltTab !== false);
  set("#setHideTray", Boolean(config.stealth?.hideTrayIcon));
  set("#setHideUnfocused", Boolean(config.stealth?.hideWhenUnfocused));
  if (document.activeElement !== $("#setHotkey")) $("#setHotkey").value = config.stealth?.hotkey || "CommandOrControl+Alt+V";
  const concern = config.stealth?.hideTrayIcon && config.stealth?.enabled;
  const friendlyHotkey = String(config.stealth?.hotkey || "CommandOrControl+Alt+V").replace("CommandOrControl", "Ctrl").replace(/\+/g, " + ");
  $("#hotkeyHint").textContent = concern
    ? `The tray icon is hidden, so ${friendlyHotkey} is the only way back. Keep it working.`
    : `${friendlyHotkey} brings the window back from anywhere, even when it is hidden.`;
  if (document.activeElement !== $("#setConcurrency")) $("#setConcurrency").value = config.downloadConcurrency || 2;
  if (document.activeElement !== $("#setServer")) $("#setServer").value = config.server || "";
  if (next.version && $("#railVersion")) $("#railVersion").textContent = `v${next.version}`;

  const active = (next.downloads || downloads).filter(entry => ["downloading", "queued"].includes(entry.state)).length;
  $("#navDlCount").hidden = active === 0;
  $("#navDlCount").textContent = String(active);
  $("#navDlCount").closest(".navItem")?.classList.toggle("hasCount", active > 0);

  if (Array.isArray(next.machines)) renderMachines(next.machines);
  if (next.vpn) renderVpn(next.vpn);
}

// ── machines ───────────────────────────────────────────────────────────────
function renderMachines(machines) {
  const list = machines || [];
  $("#machinesEmpty").hidden = list.length > 0;
  $("#machineList").innerHTML = list.map(machine => {
    const canRender = machine.canRender !== false;
    const test = machine.browserTest;
    const detail = [
      machine.platform,
      machine.browser,
      test ? (test.ok ? `browser passed in ${(test.ms / 1000).toFixed(1)}s` : `browser failed${test.error ? ` — ${test.error}` : ""}`) : "",
      `seen ${ago(Date.now() - (machine.lastSeenMs || 0))}`
    ].filter(Boolean).join(", ");
    return `
      <div class="machine">
        <span class="dot ${canRender ? "on" : "warn"}"></span>
        <div>
          <div class="machineName">${escapeHtml(machine.host || machine.id)}</div>
          <div class="machineMeta">${escapeHtml(detail)}</div>
        </div>
        <span class="spacer"></span>
        <span class="pill ${canRender ? "good" : "bad"}">${canRender ? "can render" : "cannot render"}</span>
      </div>`;
  }).join("");
}

async function refreshMachines() {
  const result = await window.veyra.machines();
  if (result && result.ok) renderMachines(result.machines);
}

// ── downloads ──────────────────────────────────────────────────────────────
function filteredDownloads() {
  return (downloads || []).filter(entry => {
    if (dlFilter === "active") return ["downloading", "queued", "paused", "starting"].includes(entry.state);
    if (dlFilter === "done") return entry.state === "done";
    if (dlFilter === "failed") return entry.state === "failed" || entry.state === "cancelled";
    return true;
  });
}

function downloadRow(entry) {
  const percent = entry.total ? Math.min(100, Math.round((entry.received / entry.total) * 100)) : 0;
  const active = entry.state === "downloading" || entry.state === "queued" || entry.state === "starting";
  const paused = entry.state === "paused";
  const done = entry.state === "done";
  const failed = entry.state === "failed" || entry.state === "cancelled";
  const eta = entry.speed && entry.total ? clock((entry.total - entry.received) / entry.speed) : "";
  const sub = done ? `Saved ${ago(entry.at)}` : failed ? (entry.error || "Failed") : paused ? "Paused" : entry.state === "queued" ? "Queued" : (entry.speed ? perSecond(entry.speed) : "Starting…");
  const actions = [];
  if (done) {
    actions.push(`<button class="iconBtn" data-act="open" data-path="${escapeHtml(entry.path)}" title="Open"><svg><use href="#i-play"/></svg></button>`);
    actions.push(`<button class="iconBtn" data-act="show" data-path="${escapeHtml(entry.path)}" title="Show in folder"><svg><use href="#i-folder"/></svg></button>`);
    actions.push(`<button class="iconBtn" data-act="send" data-path="${escapeHtml(entry.path)}" title="Send to Veyra"><svg><use href="#i-send"/></svg></button>`);
  } else if (active) {
    actions.push(`<button class="iconBtn" data-act="pause" data-id="${entry.id}" title="Pause"><svg><use href="#i-pause"/></svg></button>`);
    actions.push(`<button class="iconBtn bad" data-act="cancel" data-id="${entry.id}" title="Cancel"><svg><use href="#i-x"/></svg></button>`);
  } else if (paused || failed) {
    actions.push(`<button class="iconBtn" data-act="resume" data-id="${entry.id}" title="Resume"><svg><use href="#i-play"/></svg></button>`);
    actions.push(`<button class="iconBtn bad" data-act="cancel" data-id="${entry.id}" title="Remove"><svg><use href="#i-trash"/></svg></button>`);
  }
  return `
    <div class="dlRow" data-id="${entry.id}">
      <div class="dlName">
        <span class="dlGlyph">${escapeHtml(initials(entry.name || "file"))}</span>
        <div class="dlText">
          <div class="dlTitle" title="${escapeHtml(entry.name || "")}">${escapeHtml(entry.name || "file")}${entry.sessionName ? `<span class="dlSess" title="Saved inside this session's folder">${escapeHtml(entry.sessionName)}</span>` : ""}</div>
          <div class="dlSub">${escapeHtml(sub)}</div>
        </div>
      </div>
      <div class="dlProgress">
        ${active && !entry.total
          ? '<div class="progress indeterminate"><span></span></div>'
          : `<div class="progress"><span style="--fill:${(done ? 1 : percent / 100).toFixed(3)}"></span></div>`}
        <div class="progMeta"><span>${done ? "100%" : entry.total ? `${percent}%` : active ? "…" : ""}</span><span>${escapeHtml(eta ? `${eta} left` : "")}</span></div>
      </div>
      <div class="dlSize">${bytes(entry.total || entry.received)}</div>
      <div class="dlActions">${actions.join("")}</div>
    </div>`;
}

function renderDownloads() {
  const rows = filteredDownloads();
  $("#dlEmpty").hidden = rows.length > 0;
  const title = $("#dlEmpty strong");
  const body = $("#dlEmpty span:last-of-type");
  if (title) title.textContent = dlFilter === "all" ? "Nothing downloaded yet" : "Nothing matches this filter";
  if (body) body.textContent = dlFilter === "all"
    ? "Save a file from a page opened in Veyra, or paste a link above."
    : "Try All to see every download.";
  $("#dlBody").innerHTML = rows.map(downloadRow).join("");
  $$("#dlFilters .pill[data-filter]").forEach(pill => pill.classList.toggle("isOn", pill.dataset.filter === dlFilter));
}

// ── apps ───────────────────────────────────────────────────────────────────
async function refreshApps() {
  const list = await window.veyra.apps();
  apps = Array.isArray(list) ? list : [];
  renderApps();
}

function filteredApps() {
  return apps.filter(app => {
    if (appQuery && !app.name.toLowerCase().includes(appQuery)) return false;
    if (appFilter === "all") return true;
    if (appFilter === "media") return ["image", "video", "audio", "pdf"].includes(app.kind);
    if (appFilter === "page") return app.kind === "page";
    return app.kind === appFilter;
  });
}

function appCard(app) {
  const glyph = app.kind === "app" ? "APP" : initials(app.name);
  const action = app.kind === "installer" ? "Run" : app.kind === "archive" ? "Unpack" : "Open";
  return `
    <div class="appCard">
      <div class="appTop">
        <span class="appGlyph ${kindClass(app.kind)}">${escapeHtml(glyph)}</span>
        <div class="appMeta">
          <div class="appName" title="${escapeHtml(app.name)}">${escapeHtml(app.name)}</div>
          <div class="appSub">${escapeHtml(app.kind)}, ${bytes(app.size)}, ${ago(app.at)}</div>
        </div>
      </div>
      <div class="appActions">
        <button class="btn tiny" data-act="launch" data-path="${escapeHtml(app.path)}"><svg><use href="#i-${iconFor(app.kind)}"/></svg>${action}</button>
        <button class="iconBtn" data-act="send" data-path="${escapeHtml(app.path)}" title="Send to Veyra"><svg><use href="#i-send"/></svg></button>
        <button class="iconBtn" data-act="show" data-path="${escapeHtml(app.path)}" title="Show in folder"><svg><use href="#i-folder"/></svg></button>
      </div>
    </div>`;
}

function renderApps() {
  const rows = filteredApps();
  $("#appGrid").innerHTML = rows.map(appCard).join("");
  $("#appEmpty").hidden = rows.length > 0;
  $$("#appFilters .pill[data-filter]").forEach(pill => pill.classList.toggle("isOn", pill.dataset.filter === appFilter));
}

// ── vpn ────────────────────────────────────────────────────────────────────
function renderVpn(vpn) {
  if (!vpn) return;
  const profiles = Array.isArray(vpn.profiles) ? vpn.profiles : [];
  const connectedId = vpn.profile && vpn.profile.id;
  $("#vpnStatus").textContent = vpn.loading
    ? "Scanning exits…"
    : vpn.error ? vpn.error
    : vpn.connected ? `Connected through ${vpn.profile?.name || "an exit"}`
    : profiles.length ? `${profiles.length} exit${profiles.length === 1 ? "" : "s"} available` : "No exits found";
  $("#vpnStatus").style.color = vpn.error ? "var(--warn)" : "";
  if ($("#vpnNote")) $("#vpnNote").textContent = vpn.note || vpn.error || $("#vpnNote").textContent;

  $("#navVpnCount").hidden = profiles.length === 0;
  $("#navVpnCount").textContent = String(profiles.length);
  $("#navVpnCount").closest(".navItem")?.classList.toggle("hasCount", profiles.length > 0);

  $("#vpnEmpty").hidden = profiles.length > 0 || vpn.loading;
  if (vpn.error) {
    $("#vpnEmptyTitle").textContent = "Could not read the exits";
    $("#vpnEmptyText").textContent = vpn.error;
  } else {
    $("#vpnEmptyTitle").textContent = "No exits found";
    $("#vpnEmptyText").textContent = "Scan again, or add an exit in Veyra → Settings → Veyra VPN on the server.";
  }

  $("#vpnList").innerHTML = profiles.map(profile => {
    const isConnected = connectedId === profile.id;
    const region = String(profile.region || profile.group || "GL").slice(0, 2).toUpperCase();
    const health = profile.health || {};
    const latency = health.latencyMs ? `${health.latencyMs} ms` : "";
    const bits = [profile.type, profile.region || profile.group, latency].filter(Boolean);
    return `
      <div class="vpnRow ${isConnected ? "isConnected" : ""}" data-id="${escapeHtml(profile.id)}">
        <span class="vpnFlag">${escapeHtml(region)}</span>
        <div class="vpnInfo">
          <div class="vpnName">${escapeHtml(profile.name || profile.id)} ${isConnected ? '<span class="vpnBadge">in use</span>' : ""}</div>
          <div class="vpnMeta">${bits.map(bit => `<span><b>${escapeHtml(bit)}</b></span>`).join("")}</div>
        </div>
        <span class="vpnDot ${isConnected ? "on" : health.healthy === false ? "warn" : ""}"></span>
        ${isConnected
          ? `<button class="btn tiny ghost" data-vpn="disconnect">Disconnect</button>`
          : `<button class="btn tiny" data-vpn="connect" data-name="${escapeHtml(profile.name || profile.id)}" data-profile="${escapeHtml(profile.id)}">Connect</button>`}
      </div>`;
  }).join("");
}

async function maybeScanVpn() {
  if (Date.now() - lastVpnRender < 3000) return;
  lastVpnRender = Date.now();
  if (!snapshot?.config?.code) {
    renderVpn({ profiles: [], connected: false, error: "Pair this computer first — VPN exits come from the Veyra server." });
    return;
  }
  const result = await window.veyra.vpnList();
  if (result) renderVpn(result);
}

async function connectVpn(profileId, name) {
  const yes = await ask({
    title: "Connect this to Veyra?",
    // A non-breaking hyphen keeps "DE-11" from splitting across lines in the
    // middle of the exit's name.
    body: `Sessions on this computer would leave through “${String(name).replace(/-/g, "\u2011")}” instead of the relay's own connection. Turn it off again any time from this tab.`,
    yes: "Yes, connect",
    no: "No"
  });
  if (!yes) return;
  vpnBusy = true;
  toast("Connecting", `${name} — asking the server…`);
  const result = await window.veyra.vpnConnect(profileId);
  vpnBusy = false;
  if (!result.ok) { toast("Could not connect", result.error || "", "bad"); return; }
  toast("Connected", result.profile?.name ? `Now leaving through ${result.profile.name}.` : "The session now leaves through that exit.", "good");
  await hydrate();
}

async function disconnectVpn() {
  const result = await window.veyra.vpnDisconnect();
  if (!result.ok) { toast("Could not disconnect", result.error || "", "bad"); return; }
  toast("Disconnected", "Back to this computer's own connection.", "good");
  await hydrate();
}

// ── the built-in browser ───────────────────────────────────────────────────
// The window's job here is to be honest about two things: how much browser this
// computer can carry, and which folder the page belongs to. Everything else —
// the page itself — is drawn by Chromium on the other side of a hole cut in the
// window, so the space below the address bar is kept empty on purpose.
const TIER_WORDS = { superb: "Super fast", fast: "Fast", medium: "Medium", slow: "Slow", ultraSlow: "Ultra slow" };
// Compatibility mode is the second half of the same question the tier answers:
// not how many sessions this PC may open, but what shape Chromium takes so the
// one it opens still loads pages.
const COMPAT_WORDS = { off: "Off", auto: "Auto", on: "On" };

let browserUse = { plan: null, sessions: [], live: [], activeId: "" };
// The folder Veyra's own pairing code owns. It is made from that code, so the
// window can say "this one is the session you are in Veyra with" instead of
// leaving the person to guess which of several folders is theirs.
let veyraSession = { id: "", name: "", error: "" };
let activeSession = "";
let surfaceSuspended = false;
let boundsQueued = false;
let boundsWatch = 0;
let liveEntry = null;

function sessionInitials(name) {
  const words = String(name || "?").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2);
  return `${words[0][0]}${words[1][0]}`;
}

function shortPath(full) {
  const text = String(full || "");
  const parts = text.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : text;
}

function prettyHost(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, "");
  } catch { return ""; }
}

function renderCapacity(plan) {
  const card = $("#capCard");
  const tier = plan?.tier || "checking";
  card.dataset.tier = tier;
  $("#capTierLabel").textContent = plan ? TIER_WORDS[tier] || "Checking…" : "Checking…";
  $("#capBlurb").textContent = plan?.blurb
    || "Cores, memory, disk and graphics are measured before the browser is allowed to open.";

  const machine = plan?.machine || {};
  const freeShare = machine.memoryTotal ? Math.round((machine.memoryFree / machine.memoryTotal) * 100) : 0;
  const diskShare = machine.diskTotal ? Math.round((machine.diskFree / machine.diskTotal) * 100) : 0;

  $("#capLed").textContent = plan
    ? `${machine.cores} cores, ${bytes(machine.memoryFree)} free, checked ${ago(plan.checkedAt) || "now"}`
    : "reading this computer";
  $("#capCores").textContent = plan ? `${machine.cores} ${machine.cores === 1 ? "core" : "cores"}` : "—";
  $("#capRam").textContent = plan ? `${bytes(machine.memoryFree)} free` : "—";
  $("#capDisk").textContent = plan ? (machine.diskFree ? `${bytes(machine.diskFree)} free` : "unknown") : "—";
  $("#capGpu").textContent = plan ? (machine.gpu && machine.gpu !== "unknown" ? machine.gpu : "not reported") : "—";

  $("#capCoresBar").style.setProperty("--fill", (Math.min(100, (machine.cores || 0) * 7) / 100).toFixed(3));
  $("#capRamBar").style.setProperty("--fill", `${Math.min(100, freeShare)}%`);
  $("#capDiskBar").style.setProperty("--fill", `${Math.min(100, Math.max(0, diskShare))}%`);
  $("#capGpuBar").style.setProperty("--fill", machine.gpu && machine.gpu !== "unknown" ? "100%" : "8%");

  const why = [];
  if (plan) {
    (plan.reasons || []).slice(0, 3).forEach(line => why.push(`<li>${escapeHtml(line)}</li>`));
    (plan.warnings || []).slice(0, 2).forEach(line => why.push(`<li class="warn">${escapeHtml(line)}</li>`));
  }
  $("#capWhy").innerHTML = why.join("");

  if (!plan) {
    $("#capLimits").textContent = "Measuring this computer…";
    $("#capVerdict").textContent = "";
    return;
  }
  $("#capLimits").textContent = plan.maxSessions
    ? `Up to ${plan.maxSessions} session${plan.maxSessions === 1 ? "" : "s"} at once, about ${plan.memoryPerSessionMB} MB each, ${plan.cacheMB} MB cache`
    : "No browser sessions on this computer";
  $("#capVerdict").textContent = `score ${plan.score}/100`;
  $("#brTierChip").textContent = TIER_WORDS[plan.tier] || "Fast";
}

function renderCompatibility(info) {
  const compat = info || null;
  const preference = compat?.preference || "auto";
  $$("#capCompatChoices [data-compat]").forEach(button => {
    const on = button.dataset.compat === preference;
    button.classList.toggle("isOn", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  $("#capCompatRestart").hidden = !compat?.restartRequired;
  const note = $("#capCompatNote");
  if (!compat) {
    note.textContent = "Auto turns Chromium's graphics acceleration and caches down when this PC cannot keep up, so Relay Chromium still loads pages.";
    return;
  }
  if (!compat.active || compat.level === "normal") {
    // The switches from a previous level are still in Chromium until the app
    // restarts, so saying "as it ships" without that would be a small lie.
    const pending = compat.restartRequired ? " Restart Veyra to drop the switches the last level applied." : "";
    note.textContent = `${COMPAT_WORDS[preference] || "Auto"} — Chromium runs with the settings it ships with. Auto turns it down from this PC and from what Chromium has already failed at.${pending}`;
    return;
  }
  const reason = (compat.reasons || [])[0] || compat.blurb || "";
  note.textContent = `${compat.label}. ${reason}${compat.restartRequired ? " Restart Veyra so Chromium starts with the new switches." : ""}`;
}

function renderSessions() {
  const sessions = browserUse.sessions || [];
  const live = new Map((browserUse.live || []).map(entry => [entry.id, entry]));
  $("#sessionEmpty").hidden = sessions.length > 0;
  const plan = browserUse.plan || null;
  const slots = plan ? Math.max(1, plan.maxSessions || 0) : 1;
  const full = live.size >= slots;
  const closed = full ? "Every browser slot is in use — close one first" : "";
  $("#sessionTally").textContent = sessions.length
    ? `${live.size} open, ${sessions.length} folder${sessions.length === 1 ? "" : "s"}`
    : "";

  $("#sessionGrid").innerHTML = sessions.map(session => {
    const open = live.get(session.id);
    return `
      <article class="sessionCard ${open ? "isOpen" : ""}" data-id="${escapeHtml(session.id)}">
        <div class="sessTop">
          <span class="sessAvatar">${escapeHtml(sessionInitials(session.name))}</span>
          <div class="sessName">
            <strong>${escapeHtml(session.name)}</strong>
            <span title="${escapeHtml(session.folder)}">${escapeHtml(shortPath(session.folder))}</span>
          </div>
          ${session.id && session.id === veyraSession.id ? '<span class="sessLink" title="This folder is the session your Veyra account is paired with">Veyra</span>' : ""}
          ${open ? '<span class="sessLive"><i></i>open</span>' : ""}
        </div>
        <div class="sessStats">
          <span><b>${session.downloads || 0}</b> download${session.downloads === 1 ? "" : "s"}</span>
          <span class="sessDot"></span>
          <span>${bytes(session.bytes || 0)}</span>
          <span class="sessDot"></span>
          <span>${session.lastUsedAt ? ago(session.lastUsedAt) : "new"}</span>
        </div>
        <div class="sessActions">
          <button class="btn tiny ${open ? "ghost" : "primary"} grow" data-sess="${open ? "focus" : "open"}"
            ${open || !closed ? "" : "disabled"} title="${escapeHtml(open ? "Bring this session forward" : closed || "Open this session")}">
            ${open ? "Show" : "Open"}
          </button>
          <button class="iconBtn" data-sess="folder" title="Open this session's folder"><svg><use href="#i-folder"/></svg></button>
          <button class="iconBtn" data-sess="rename" title="Rename"><svg><use href="#i-sliders"/></svg></button>
          <button class="iconBtn bad" data-sess="remove" title="Remove the folder"><svg><use href="#i-trash"/></svg></button>
        </div>
      </article>`;
  }).join("");
}

function renderStage() {
  const entry = (browserUse.live || []).find(item => item.id === activeSession);
  liveEntry = entry || null;
  if (!entry) return;
  const url = entry.url && entry.url !== "about:blank" ? entry.url : "";
  const field = $("#brUrl");
  if (document.activeElement !== field) field.value = url;
  $("#brWhoName").textContent = entry.name || "Session";
  $("#brBack").disabled = !entry.canGoBack;
  $("#brForward").disabled = !entry.canGoForward;
  $("#brReload").innerHTML = entry.loading ? '<svg><use href="#i-x"/></svg>' : '<svg><use href="#i-refresh"/></svg>';
  $("#brReload").title = entry.loading ? "Stop loading" : "Reload";
  $("#brScheme").classList.toggle("isPlain", Boolean(url) && !url.startsWith("https:"));
  $("#brUrl").placeholder = entry.loading ? "Loading…" : "Type an address, or a search";

  const host = prettyHost(url);
  $("#brStatus").textContent = entry.crashed
    ? "This session stopped — reload to start it again"
    : entry.loading ? `Loading${host ? ` ${host}` : "…"}` : entry.title || host || "Ready";
  $("#brLoader").hidden = Boolean(url);
  if (entry.loading) {
    $("#brProgress").style.opacity = "1";
    $("#brProgress i").style.transform = "scaleX(0.64)";
  } else {
    $("#brProgress i").style.transform = "scaleX(1)";
    $("#brProgress").style.opacity = "0";
  }
}

function applyStageVisibility() {
  const onBrowser = $('.view[data-view="browser"]').classList.contains("isOn");
  const entry = (browserUse.live || []).find(item => item.id === activeSession);
  const show = Boolean(onBrowser && entry);
  $("#stage").hidden = !show;
  $('.view[data-view="browser"]').classList.toggle("isBrowsing", show);
  if (show) renderStage();
  lastBoundsKey = "";
  queueBounds();
  clearInterval(boundsWatch);
  boundsWatch = 0;
  if (show) boundsWatch = setInterval(queueBounds, 700);
}

// The window's own animation moves the stage for a fifth of a second after it
// appears, and a transform does not disturb a ResizeObserver. So the rect is
// compared against the last one sent, on a slow tick as well as on resize, and
// only a real change is passed on — the browser is never left sitting a few
// pixels off because it was told where to draw mid-animation.
let lastBoundsKey = "";

function syncStageBounds() {
  boundsQueued = false;
  const entry = (browserUse.live || []).find(item => item.id === activeSession);
  const stage = $("#stage");
  const onBrowser = $('.view[data-view="browser"]').classList.contains("isOn");
  const visible = Boolean(entry) && Boolean(stage) && !stage.hidden && onBrowser && !surfaceSuspended;
  if (!visible) {
    if (lastBoundsKey !== "hidden") {
      lastBoundsKey = "hidden";
      window.veyra.browserBounds({ id: activeSession, visible: false });
    }
    return;
  }
  const rect = $("#brViewport").getBoundingClientRect();
  const box = {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  };
  const key = `${activeSession}:${box.x}:${box.y}:${box.width}:${box.height}`;
  if (key === lastBoundsKey) return;
  lastBoundsKey = key;
  window.veyra.browserBounds({ id: activeSession, ...box, visible: true });
}

function queueBounds() {
  if (boundsQueued) return;
  boundsQueued = true;
  requestAnimationFrame(syncStageBounds);
}

function suspendSurface(suspend) {
  surfaceSuspended = suspend;
  queueBounds();
}

function renderBrowserUse(payload) {
  if (!payload) return;
  browserUse = { ...browserUse, ...payload };
  if (browserUse.activeId && browserUse.activeId !== activeSession) activeSession = browserUse.activeId;
  if (!activeSession && (browserUse.live || []).length) activeSession = browserUse.live[0].id;
  if (activeSession && !(browserUse.live || []).some(item => item.id === activeSession)) activeSession = "";
  renderCapacity(browserUse.plan);
  renderCompatibility(browserUse.compatibility);
  renderSessions();
  applyStageVisibility();
}

async function refreshBrowserUse() {
  const payload = await window.veyra.browserUse();
  if (!payload) return;
  if (!payload.plan) {
    const measured = await window.veyra.capacity();
    if (measured?.plan) {
      payload.plan = measured.plan;
      if (measured.sessions) payload.sessions = measured.sessions;
    }
  }
  renderBrowserUse(payload);
}

async function openSession(id) {
  if (!id) return;
  const result = await window.veyra.openBrowser(id);
  if (!result || !result.ok) {
    toast("The browser stayed shut", result?.error || "This computer cannot carry another session.", "bad");
    return;
  }
  activeSession = id;
  await window.veyra.browserActive(id);
  setView("browser");
  await refreshBrowserUse();
  $("#brUrl").focus();
}

async function closeActiveSession() {
  if (!activeSession) return;
  const id = activeSession;
  const entry = (browserUse.live || []).find(item => item.id === id);
  await window.veyra.closeBrowser(id);
  activeSession = "";
  if (entry) toast("Session closed", `${entry.name} kept its folder and its history.`);
  await refreshBrowserUse();
}

function bindBrowser() {
  $("#capRescan").addEventListener("click", async () => {
    toast("Measuring", "Reading this computer again…");
    const result = await window.veyra.capacity(true);
    if (result?.plan) {
      browserUse.plan = result.plan;
      renderCapacity(result.plan);
      toast("Checked", `${TIER_WORDS[result.plan.tier] || result.plan.tier} — ${result.plan.maxSessions} session${result.plan.maxSessions === 1 ? "" : "s"} at once.`, "good");
    }
    await refreshBrowserUse();
  });

  $("#capCompatChoices").addEventListener("click", async event => {
    const button = event.target.closest("[data-compat]");
    if (!button) return;
    const result = await window.veyra.setCompatibility(button.dataset.compat);
    if (result?.compatibility) {
      browserUse.compatibility = result.compatibility;
      renderCompatibility(result.compatibility);
    }
    toast("Compatibility mode", `${COMPAT_WORDS[button.dataset.compat] || "Auto"} — ${result?.compatibility?.label || "saved"}.`, "good");
    await refreshBrowserUse();
  });

  $("#capCompatRestart").addEventListener("click", async () => {
    toast("Restarting", "Veyra restarts so Chromium can start with compatibility mode.", "good");
    // The app quits before it can answer, so a rejected invoke here is the
    // restart working, not a fault to report.
    try { await window.veyra.restartCompatibility(); } catch {}
  });

  $("#sessionNew").addEventListener("click", async () => {
    const name = await askText({
      title: "New session folder",
      body: "One folder per person. Their cookies, their history and their downloads stay inside it, separate from everyone else's.",
      placeholder: "Jamie",
      yes: "Create"
    });
    if (!name) return;
    const result = await window.veyra.createSession(name);
    if (!result?.ok) { toast("Could not make the folder", result?.error || "", "bad"); return; }
    toast("Session made", `${result.session.name} — opening it now.`, "good");
    await refreshBrowserUse();
    await openSession(result.session.id);
  });

  $("#sessionGrid").addEventListener("click", async event => {
    const button = event.target.closest("[data-sess]");
    if (!button) return;
    const card = button.closest("[data-id]");
    const id = card?.dataset.id;
    const session = (browserUse.sessions || []).find(item => item.id === id);
    const action = button.dataset.sess;

    if (action === "open" || action === "focus") { openSession(id); return; }
    if (action === "folder") { window.veyra.openSessionFolder(id); return; }
    if (action === "rename") {
      const name = await askText({
        title: "Rename this session",
        body: "Only the label changes. The folder, the profile and the downloads stay where they are.",
        value: session?.name || "",
        yes: "Save"
      });
      if (!name) return;
      const result = await window.veyra.renameSession(id, name);
      if (!result?.ok) { toast("Could not rename", result?.error || "", "bad"); return; }
      await refreshBrowserUse();
      return;
    }
    if (action === "remove") {
      const yes = await ask({
        title: "Remove this session folder?",
        body: `“${session?.name || "This session"}” and everything in it — downloads, cookies, history — would be deleted. This cannot be undone.`,
        yes: "Remove",
        tone: "danger",
        icon: "trash"
      });
      if (!yes) return;
      const result = await window.veyra.removeSession(id);
      if (!result?.ok) { toast("Could not remove it", result?.error || "", "bad"); return; }
      toast("Folder removed", "That session is gone from this computer.");
      await refreshBrowserUse();
    }
  });

  $("#brBack").addEventListener("click", () => activeSession && window.veyra.browserBack(activeSession));
  $("#brForward").addEventListener("click", () => activeSession && window.veyra.browserForward(activeSession));
  $("#brReload").addEventListener("click", () => {
    if (!activeSession) return;
    if (liveEntry?.loading) window.veyra.browserStop(activeSession);
    else window.veyra.browserReload(activeSession);
  });
  $("#brFolder").addEventListener("click", () => activeSession && window.veyra.openSessionFolder(activeSession));
  $("#brClose").addEventListener("click", closeActiveSession);

  const go = () => {
    if (!activeSession) return;
    const value = $("#brUrl").value.trim();
    if (!value) return;
    window.veyra.browserNavigate(activeSession, value);
  };
  $("#brGo").addEventListener("click", go);
  $("#brUrl").addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); go(); event.target.blur(); }
    if (event.key === "Escape") { event.preventDefault(); event.target.blur(); }
  });
  $("#brUrl").addEventListener("focus", event => event.target.select());

  $("#main").addEventListener("scroll", queueBounds, { passive: true });
  window.addEventListener("resize", queueBounds);
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => queueBounds());
    observer.observe($("#brViewport"));
    observer.observe($("#stage"));
  }
}


// ── log ────────────────────────────────────────────────────────────────────
function renderLogs() {
  const box = $("#logBox");
  if (!box) return;
  const query = ($("#logSearch").value || "").toLowerCase();
  const all = snapshot?.logs || [];
  const shown = query ? all.filter(entry => entry.line.toLowerCase().includes(query)) : all;
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  box.innerHTML = shown.map(entry => {
    let line = escapeHtml(entry.line);
    if (query) line = line.replace(new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig"), "<mark>$1</mark>");
    return `<span class="${entry.kind}">${line}</span>`;
  }).join("\n");
  $("#logCount").textContent = `${shown.length} line${shown.length === 1 ? "" : "s"}`;
  if (atBottom && $("#logFollow").checked) box.scrollTop = box.scrollHeight;
}

// ── updates (kept on the settings-free surface) ────────────────────────────
// The app checks every minute, so this runs constantly. It speaks once per
// version and asks once per version: a question that reappeared every minute
// would be a nag rather than a permission screen.
let announcedUpdate = "";
let promptedUpdate = "";

function renderUpdate(update) {
  const state = update || {};
  const tag = $("#updateTag");
  const hint = $("#updateHint");

  if (state.ready) {
    if (tag) tag.textContent = "Update ready";
    if (hint) hint.textContent = `Veyra ${state.version} is downloaded and installs when the relay is idle.`;
    if (announcedUpdate !== state.version) {
      announcedUpdate = state.version;
      toast(`Veyra ${state.version} is ready`, "It installs when the relay is idle.");
    }
    return;
  }

  if (state.downloading) {
    if (tag) tag.textContent = "Downloading update";
    if (hint) {
      hint.textContent = state.progress
        ? `Downloading Veyra ${state.version} — ${state.progress}%.`
        : `Downloading Veyra ${state.version}…`;
    }
    return;
  }

  if (state.available) {
    if (tag) tag.textContent = "Update available";
    if (hint) hint.textContent = `Veyra ${state.version} is available.`;
  } else {
    if (tag) tag.textContent = "Up to date";
    if (hint && /checking/i.test(hint.textContent || "")) hint.textContent = "This is the newest build.";
  }

  if (!state.available) return;
  if (!state.version || promptedUpdate === state.version) return;
  promptedUpdate = state.version;
  askUpdate(state);
}

// The permission screen. Nothing is fetched until it is answered yes — the
// check is a few hundred bytes, a build is tens of megabytes on somebody
// else's connection.
async function askUpdate(state) {
  const body = [
    state.current ? `This computer is running Veyra ${state.current}.` : "",
    String(state.notes || "").trim(),
    "Nothing has been downloaded yet.",
    "Tick “Update automatically” in Settings → Updates to skip this question."
  ].filter(Boolean).join("\n\n");
  const yes = await ask({
    title: `Update Veyra to ${state.version}?`,
    body,
    yes: "Update now",
    no: "Not now",
    icon: "refresh"
  });
  if (!yes) {
    toast("Update skipped", `Veyra ${state.version} will wait until you ask again.`, "");
    return;
  }
  const result = await window.veyra.acceptUpdate();
  if (!result || result.ok === false) {
    toast("Could not update", (result && result.error) || "The download did not start.", "bad");
    return;
  }
  if (result.scheduled) toast("Update waiting", "It installs as soon as the relay is idle.", "good");
}

// ── command palette ────────────────────────────────────────────────────────
const COMMANDS = [
  { id: "start", label: "Start the relay", hint: "Ctrl 1", icon: "play", run: () => window.veyra.start().then(hydrate) },
  { id: "stop", label: "Stop the relay", icon: "pause", run: () => window.veyra.stop().then(hydrate) },
  { id: "restart", label: "Restart the relay", icon: "refresh", run: () => window.veyra.restart().then(hydrate) },
  { id: "hide", label: "Hide in the background", hint: "Ctrl H", icon: "eye-off", run: () => window.veyra.windowHide() },
  { id: "stealth", label: "Turn background mode on or off", icon: "lock", run: () => toggleStealth() },
  { id: "browser", label: "Go to the Browser", hint: "Ctrl 2", icon: "globe", run: () => setView("browser") },
  { id: "session", label: "New browser session", icon: "plus", run: () => { setView("browser"); $("#sessionNew").click(); } },
  { id: "downloads", label: "Go to Downloads", icon: "download", run: () => setView("downloads") },
  { id: "apps", label: "Go to Apps", icon: "grid", run: () => setView("apps") },
  { id: "vpn", label: "Go to VPN exits", icon: "globe", run: () => { setView("vpn"); maybeScanVpn(); } },
  { id: "log", label: "Go to the Log", icon: "terminal", run: () => setView("log") },
  { id: "settings", label: "Go to Settings", icon: "sliders", run: () => setView("settings") },
  { id: "folder", label: "Open the Veyra downloads folder", icon: "folder", run: () => window.veyra.openDownloads() },
  { id: "veyra", label: "Open Veyra in the browser", icon: "arrow-up-right", run: () => window.veyra.openWeb("https://homekidchud.github.io/VeyraBrowser/web/browse") },
  { id: "update", label: "Check for updates", icon: "refresh", run: () => window.veyra.checkUpdate().then(result => toast(result.ok ? (result.available ? `Veyra ${result.version} is available` : "This is the newest build") : "Could not check for updates", "", result.ok ? "good" : "bad")) },
  { id: "quit", label: "Quit Veyra", icon: "x", run: () => window.veyra.windowQuit() }
];

let paletteIndex = 0;
let paletteRows = COMMANDS;

function openPalette() {
  $("#paletteWrap").hidden = false;
  suspendSurface(true);
  $("#paletteInput").value = "";
  paletteIndex = 0;
  renderPalette("");
  $("#paletteInput").focus();
}

function closePalette() {
  $("#paletteWrap").hidden = true;
  suspendSurface(false);
}

function renderPalette(query) {
  const q = String(query || "").toLowerCase().trim();
  paletteRows = COMMANDS.filter(command => !q || command.label.toLowerCase().includes(q));
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteRows.length - 1));
  $("#paletteList").innerHTML = paletteRows.length
    ? paletteRows.map((command, index) => `
      <button class="paletteItem ${index === paletteIndex ? "isOn" : ""}" data-command="${command.id}">
        <svg><use href="#i-${command.icon}"/></svg>${escapeHtml(command.label)}${command.hint ? `<small>${escapeHtml(command.hint)}</small>` : ""}
      </button>`).join("")
    : `<div class="paletteEmpty">No command matches “${escapeHtml(q)}”.</div>`;
}

function runCommand(id) {
  const command = COMMANDS.find(entry => entry.id === id);
  closePalette();
  if (command) Promise.resolve(command.run()).catch(() => {});
}

// ── stealth ────────────────────────────────────────────────────────────────
async function toggleStealth() {
  const config = snapshot?.config || {};
  const enabled = !(config.stealth && config.stealth.enabled);
  await window.veyra.saveConfig({ stealth: { enabled } });
  toast(enabled ? "Background mode on" : "Background mode off",
    enabled ? "The window, taskbar button and Alt-Tab entry are gone. The hotkey brings it back." : "Veyra is visible again.",
    "good");
  await hydrate();
  if (enabled) setTimeout(() => window.veyra.windowHide(), 700);
}

async function setStealth(patch) {
  const current = snapshot?.config?.stealth || {};
  await window.veyra.saveConfig({ stealth: { ...current, ...patch } });
  await hydrate();
}

// ── binding ────────────────────────────────────────────────────────────────
function bind() {
  $$(".navItem").forEach(button => button.addEventListener("click", () => setView(button.dataset.view)));

  $("#winMin").addEventListener("click", () => window.veyra.windowMinimize());
  $("#winMax").addEventListener("click", () => window.veyra.windowMaximize());
  $("#winClose").addEventListener("click", () => window.veyra.windowHide());
  $("#stealthToggle").addEventListener("click", toggleStealth);
  $("#railQuiet").addEventListener("click", toggleStealth);

  $("#pasteBtn").addEventListener("click", async () => {
    const result = await window.veyra.pasteCommand($("#pasteBox").value);
    if (!result.ok) { $("#pasteHint").textContent = result.error; return; }
    $("#pasteHint").textContent = "Paired. Starting the relay…";
    $("#pasteBox").value = "";
    const started = await window.veyra.start();
    $("#pasteHint").textContent = started.ok ? "" : started.error;
    toast("Paired", "This computer carries pages for Veyra now.", "good");
    await hydrate();
  });

  $("#toggleBtn").addEventListener("click", async () => {
    if (snapshot?.running) await window.veyra.stop();
    else {
      const result = await window.veyra.start();
      if (!result.ok) { $("#headline").textContent = result.error; toast("Could not start", result.error, "bad"); }
    }
    await hydrate();
  });

  $("#restartBtn").addEventListener("click", async () => { await window.veyra.restart(); await hydrate(); });
  $("#refreshMachines").addEventListener("click", refreshMachines);
  $("#copyLink").addEventListener("click", async () => {
    const result = await window.veyra.copyLink();
    toast(result.ok ? "Pairing link copied" : "No pairing link yet",
      result.ok ? "Open it on another computer to relay for this session." : "Start the relay first.", result.ok ? "good" : "");
  });
  $("#openWeb").addEventListener("click", () => window.veyra.openWeb("https://homekidchud.github.io/VeyraBrowser/web/browse"));
  $("#openDl").addEventListener("click", () => window.veyra.openDownloads());
  $("#openDlFolder").addEventListener("click", () => window.veyra.openDownloads());
  $("#openDlSettings").addEventListener("click", () => window.veyra.openDownloads());
  $("#openAppsFolder").addEventListener("click", () => window.veyra.openApps());

  const startFetch = async (url) => {
    const target = String(url || $("#fetchUrl").value || "").trim();
    if (!target) { $("#fetchHint").textContent = "Paste a link first."; return; }
    $("#fetchBtn").disabled = true;
    $("#fetchHint").textContent = "Fetching…";
    const result = await window.veyra.fetchFile(target);
    $("#fetchBtn").disabled = false;
    if (!result.ok) { $("#fetchHint").textContent = result.error; return; }
    $("#fetchUrl").value = "";
    $("#fetchHint").textContent = "Downloading — it lands in Downloads\\Veyra.";
    downloads = [result.entry, ...downloads];
    renderDownloads();
    setView("downloads");
  };

  $("#fetchBtn").addEventListener("click", () => startFetch());
  $("#fetchUrl").addEventListener("keydown", event => { if (event.key === "Enter") startFetch(); });
  $("#pasteClipboard").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { $("#fetchUrl").value = text.trim(); $("#fetchUrl").focus(); }
    } catch { $("#fetchHint").textContent = "Clipboard is not readable here — paste with Ctrl + V."; }
  });

  const drop = $("#dropZone");
  ["dragenter", "dragover"].forEach(type => drop.addEventListener(type, event => {
    event.preventDefault();
    drop.classList.add("isDragging");
  }));
  ["dragleave", "drop"].forEach(type => drop.addEventListener(type, event => {
    event.preventDefault();
    if (type === "dragleave" && drop.contains(event.relatedTarget)) return;
    drop.classList.remove("isDragging");
  }));
  drop.addEventListener("drop", event => {
    const data = event.dataTransfer;
    const text = data.getData("text/uri-list") || data.getData("text/plain");
    const files = [...(data.files || [])];
    if (files.length) { toast("Local file", "Use Apps → Send to Veyra for files already on this computer."); return; }
    if (text) startFetch(text.split(/\r?\n/)[0]);
  });

  $$("#dlFilters .pill[data-filter]").forEach(pill => pill.addEventListener("click", () => {
    dlFilter = pill.dataset.filter;
    renderDownloads();
  }));
  $("#clearFinished").addEventListener("click", async () => { await window.veyra.clearDownloads(); downloads = await window.veyra.downloads(); renderDownloads(); });

  $("#dlBody").addEventListener("click", async event => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const { act, id, path: target } = button.dataset;
    if (act === "open" || act === "show") {
      if (act === "open") await window.veyra.openPath(target);
      else await window.veyra.showPath(target);
      return;
    }
    if (act === "send") return sendFile(target);
    if (act === "pause") { await window.veyra.pauseDownload(id); return; }
    if (act === "resume") { await window.veyra.resumeDownload(id); return; }
    if (act === "cancel") {
      const entry = downloads.find(item => item.id === id);
      const running = entry && ["downloading", "queued"].includes(entry.state);
      if (running) {
        const yes = await ask({ title: "Cancel this download?", body: entry.name, yes: "Cancel it", no: "Keep going", tone: "danger", icon: "x" });
        if (!yes) return;
      }
      await window.veyra.cancelDownload(id);
      return;
    }
  });

  $("#appSearch").addEventListener("input", event => { appQuery = event.target.value.toLowerCase().trim(); renderApps(); });
  $$("#appFilters .pill[data-filter]").forEach(pill => pill.addEventListener("click", () => {
    appFilter = pill.dataset.filter;
    renderApps();
  }));
  $("#refreshApps").addEventListener("click", refreshApps);

  $("#appGrid").addEventListener("click", async event => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const { act, path: target } = button.dataset;
    if (act === "launch") {
      button.disabled = true;
      const result = await window.veyra.launch(target);
      button.disabled = false;
      if (!result.ok && result.error) toast("Could not open", result.error, "bad");
      return;
    }
    if (act === "send") return sendFile(target);
    if (act === "show") await window.veyra.showPath(target);
  });

  async function sendFile(target) {
    if (!target) return;
    const yes = await ask({
      title: "Send this file to Veyra?",
      body: `“${target.split(/[\\/]/).pop()}” is uploaded to Veyra and a link is put on your clipboard, so another machine can open it.`,
      yes: "Send it",
      no: "Cancel",
      icon: "send"
    });
    if (!yes) return;
    toast("Sending", "Uploading through this computer's connection…");
    const result = await window.veyra.sendToVeyra(target);
    if (!result.ok) { toast("Could not send", result.error || "", "bad"); return; }
    toast("Sent to Veyra", "The link is on your clipboard.", "good");
  }

  $("#vpnRefresh").addEventListener("click", async () => {
    $("#vpnStatus").textContent = "Scanning exits…";
    const result = await window.veyra.vpnList();
    if (result) renderVpn(result);
    if (!result?.ok) toast("Scan failed", result?.error || "", "bad");
  });

  $("#vpnList").addEventListener("click", async event => {
    const button = event.target.closest("[data-vpn]");
    if (!button || vpnBusy) return;
    if (button.dataset.vpn === "connect") await connectVpn(button.dataset.profile, button.dataset.name);
    else await disconnectVpn();
  });

  $("#logSearch").addEventListener("input", renderLogs);
  $("#copyLog").addEventListener("click", async () => {
    const text = (snapshot?.logs || []).map(entry => entry.line).join("\n");
    await window.veyra.copyText(text);
    toast("Log copied", `${(snapshot?.logs || []).length} lines on the clipboard.`, "good");
  });

  const saveToggle = (id, key, transform) => $(id).addEventListener("change", async () => {
    const value = transform ? transform($(id)) : $(id).checked;
    await window.veyra.saveConfig({ [key]: value });
    await hydrate();
  });
  saveToggle("#setStart", "startWithWindows");
  saveToggle("#setHidden", "startHidden");
  saveToggle("#setBrowser", "browserWindow");
  saveToggle("#setDownloads", "saveDownloads");
  saveToggle("#setNotifications", "notifications");
  saveToggle("#setAutoUpdate", "autoUpdate");

  $("#checkUpdates").addEventListener("click", async () => {
    $("#updateHint").textContent = "Checking…";
    const result = await window.veyra.checkUpdate();
    if (!result.ok) {
      $("#updateHint").textContent = result.error || "Could not check for updates.";
      toast("Could not check for updates", result.error || "", "bad");
      return;
    }
    if (result.available) {
      $("#updateHint").textContent = `Veyra ${result.version} is available.`;
      return;
    }
    $("#updateHint").textContent = "This is the newest build.";
    toast("Up to date", `Veyra ${result.current || ""} is the newest build.`, "good");
  });

  $("#setStealth").addEventListener("change", () => toggleStealth());
  $("#setHideTaskbar").addEventListener("change", () => setStealth({ hideFromTaskbar: $("#setHideTaskbar").checked }));
  $("#setHideAltTab").addEventListener("change", () => setStealth({ hideFromAltTab: $("#setHideAltTab").checked }));
  $("#setHideTray").addEventListener("change", () => setStealth({ hideTrayIcon: $("#setHideTray").checked }));
  $("#setHideUnfocused").addEventListener("change", () => setStealth({ hideWhenUnfocused: $("#setHideUnfocused").checked }));
  $("#saveHotkey").addEventListener("click", async () => {
    const value = $("#setHotkey").value.trim() || "CommandOrControl+Alt+V";
    await setStealth({ hotkey: value });
    toast("Hotkey saved", `${value.replace("CommandOrControl", "Ctrl").replace(/\+/g, " + ")} brings the window back.`, "good");
  });
  $("#setConcurrency").addEventListener("change", async () => {
    const value = Math.max(1, Math.min(6, Number($("#setConcurrency").value) || 2));
    await window.veyra.saveConfig({ downloadConcurrency: value });
    await hydrate();
  });

  $("#chooseBrowser").addEventListener("click", async () => {
    const result = await window.veyra.chooseBrowser();
    if (!result.ok) return;
    $("#browserHint").textContent = "Saved. Restart the relay to use it.";
    await renderBrowser();
    await hydrate();
  });

  $("#testBrowser").addEventListener("click", async () => {
    const button = $("#testBrowser");
    const hint = $("#browserHint");
    button.disabled = true;
    hint.textContent = "Opening a page in this browser…";
    const result = await window.veyra.testBrowser();
    button.disabled = false;
    hint.textContent = result.ok ? `Works — loaded a page in ${(result.ms / 1000).toFixed(1)}s.` : result.error;
    toast(result.ok ? "Browser works" : "Browser cannot render", result.ok ? "A challenged page will load on this computer." : result.error, result.ok ? "good" : "bad");
    refreshMachines();
  });

  $("#saveServer").addEventListener("click", async () => {
    const saved = await window.veyra.saveConfig({ server: $("#setServer").value.trim() });
    // An address the relay cannot open is refused here, in the field's own
    // hint, instead of being stored and reported later as "Not paired".
    if (saved && saved.ok === false) {
      $("#serverHint").textContent = saved.error || "That server address cannot be used.";
      return;
    }
    $("#serverHint").textContent = "Saved.";
    setTimeout(() => { $("#serverHint").textContent = "Changing this needs a fresh pairing command from that server."; }, 2500);
  });

  $("#unpair").addEventListener("click", async () => {
    const yes = await ask({ title: "Forget this computer's pairing?", body: "The relay stops and this computer is no longer paired. You can paste a new command at any time.", yes: "Forget it", no: "Keep it", tone: "danger", icon: "lock" });
    if (!yes) return;
    await window.veyra.stop();
    await window.veyra.saveConfig({ code: "", secret: "" });
    toast("Unpaired", "This computer is no longer paired.", "good");
    await hydrate();
  });

  $("#quitApp").addEventListener("click", () => window.veyra.windowQuit());

  // palette
  $("#paletteInput").addEventListener("input", event => { paletteIndex = 0; renderPalette(event.target.value); });
  $("#paletteInput").addEventListener("keydown", event => {
    if (event.key === "ArrowDown") { event.preventDefault(); paletteIndex = Math.min(paletteIndex + 1, paletteRows.length - 1); renderPalette($("#paletteInput").value); }
    if (event.key === "ArrowUp") { event.preventDefault(); paletteIndex = Math.max(0, paletteIndex - 1); renderPalette($("#paletteInput").value); }
    if (event.key === "Enter") { event.preventDefault(); if (paletteRows[paletteIndex]) runCommand(paletteRows[paletteIndex].id); }
  });
  $("#paletteList").addEventListener("click", event => {
    const item = event.target.closest("[data-command]");
    if (item) runCommand(item.dataset.command);
  });
  $$("[data-close-palette]").forEach(node => node.addEventListener("click", closePalette));

  // modal
  $("#modalYes").addEventListener("click", () => settleModal(true));
  $("#modalInput").addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); settleModal(true); }
  });
  $("#modalNo").addEventListener("click", () => settleModal(false));
  $$("[data-close-modal]").forEach(node => node.addEventListener("click", () => settleModal(false)));

  bindBrowser();

  // keyboard
  document.addEventListener("keydown", event => {
    const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
    if (event.key === "Escape") {
      if (!$("#modalWrap").hidden) settleModal(false);
      else if (!$("#paletteWrap").hidden) closePalette();
      else if (typing) document.activeElement.blur();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); openPalette(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "h") { event.preventDefault(); window.veyra.windowHide(); return; }
    if ((event.ctrlKey || event.metaKey) && /^[1-7]$/.test(event.key)) { event.preventDefault(); setView(VIEWS[Number(event.key) - 1]); return; }
    if (typing) return;
  });

  window.addEventListener("wheel", () => {}, { passive: true });
}

async function renderBrowser() {
  const info = await window.veyra.browserState();
  $("#browserPath").textContent = info.found || "No browser found — challenged pages will not load until one is chosen.";
  $("#browserPath").classList.toggle("warnText", !info.found);
}

async function hydrate() {
  const next = await window.veyra.state();
  snapshot = { ...(snapshot || {}), ...next, logs: next.logs || snapshot?.logs || [] };
  downloads = next.downloads || downloads;
  renderStatus(next);
  renderDownloads();
  renderLogs();
  renderApps();
  renderUpdate(next.update || {});
  await renderBrowser();
  if (next.vpn) renderVpn(next.vpn);
  if (next.browserUse) renderBrowserUse(next.browserUse);
  else await refreshBrowserUse();
  // Which folder the pairing code owns, so the card that belongs to the person
  // in Veyra says so.
  if (next.veyraSession) {
    const linked = next.veyraSession;
    const id = linked.id || "";
    if (id !== veyraSession.id || (linked.error || "") !== veyraSession.error) {
      veyraSession = { id, name: linked.name || "", error: linked.error || "" };
      renderSessions();
    }
  }
  if (!snapshot?.machines?.length) refreshMachines();
}

// The window is only useful with the app behind it; a plain browser tab shows
// the layout and says so instead of throwing on every missing bridge call.
const standalone = !window.veyra;
if (standalone) {
  const idle = { ok: false, found: "", plan: null, sessions: [], live: [], profiles: [], machines: [], logs: [], downloads: [], apps: [], available: false };
  window.veyra = new Proxy({}, { get: () => async () => idle });
}
const host = window.veyra;

if (standalone) {
  document.documentElement.dataset.host = "none";
  const note = document.createElement("p");
  note.className = "hint standaloneNote";
  note.textContent = "This screen is drawn by the Veyra relay app. Nothing here is live without it.";
  $(".view[data-view=overview] .head > div")?.append(note);
  bind();
} else {
  host.onState(payload => {
    // The main process blanks `logs` and `downloads` when it broadcasts whole
    // state, so drop those keys instead of letting them wipe what is on screen.
    const clean = Object.fromEntries(Object.entries(payload || {}).filter(([, value]) => value !== undefined));
    snapshot = { ...(snapshot || {}), ...clean };
    renderStatus(clean);
    if (payload.update) renderUpdate(payload.update);
    if (payload.vpn) renderVpn(payload.vpn);
    if (payload.browserUse) renderBrowserUse(payload.browserUse);
  });

  host.onBrowser(payload => renderBrowserUse(payload));

  host.onLog(entry => {
    if (!snapshot) snapshot = { logs: [] };
    snapshot.logs = [...(snapshot.logs || []), entry].slice(-400);
    if ($(".view[data-view=log]").classList.contains("isOn")) renderLogs();
  });

  host.onDownloads(list => {
    downloads = Array.isArray(list) ? list : [];
    renderDownloads();
  });

  bind();
  hydrate();
  setInterval(() => { if (snapshot?.lastJobAt) renderStatus(snapshot); }, 15000);
}
