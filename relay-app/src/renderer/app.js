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
  node.innerHTML = `<span class="tDot"></span><div><strong>${escapeHtml(title)}</strong>${body ? `<span>${escapeHtml(body)}</span>` : ""}</div>`;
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
  $("#modalNo").focus();
  return new Promise(resolve => { modalResolve = resolve; });
}

function settleModal(answer) {
  $("#modalWrap").hidden = true;
  const resolve = modalResolve;
  modalResolve = null;
  resolve?.(answer);
}

// ── routing ────────────────────────────────────────────────────────────────
const VIEWS = ["overview", "downloads", "apps", "vpn", "log", "settings"];

function setView(view) {
  if (!VIEWS.includes(view)) view = "overview";
  $$(".navItem").forEach(button => button.classList.toggle("isOn", button.dataset.view === view));
  $$(".view").forEach(section => section.classList.toggle("isOn", section.dataset.view === view));
  $("#main").scrollTop = 0;
  if (view === "apps") refreshApps();
  if (view === "vpn") maybeScanVpn();
  if (view === "log") renderLogs();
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

  $("#brandDot").className = `dot ${live ? "on" : running ? "warn" : ""}`;
  $("#railFoot").textContent = running
    ? next.waitingForSession ? "Waiting for a session" : tunnel === "open" ? "Connected" : "Reconnecting"
    : paired ? "Paired · stopped" : "Not paired";

  $("#headline").textContent = running
    ? next.waitingForSession
      ? "Paired and waiting — the relay picks the next session up on its own."
      : tunnel === "open" ? "Pages that refuse Veyra come through this computer." : "The link dropped; reconnecting."
    : paired ? "Stopped. Start it to carry pages again." : "Paste the command from Veyra to pair this computer.";

  const circumference = 553;
  const ratio = running ? (live ? 0.92 : 0.38) : 0.04;
  $("#gaugeArc").setAttribute("stroke-dasharray", `${(circumference * ratio).toFixed(1)} ${circumference}`);
  $(".gaugeGlow")?.setAttribute("stroke-dasharray", `${(circumference * ratio).toFixed(1)} ${circumference}`);
  $("#gauge").classList.toggle("isLive", live);
  $("#heroCard").classList.toggle("isLive", live);

  const tunnelText = running ? (tunnel === "open" ? "Connected" : "Reconnecting") : "Stopped";
  $("#sTunnel").textContent = tunnelText;
  $("#gaugeLabel").textContent = live ? "Tunnel open" : running ? "Tunnel" : "Relay";
  $("#gaugeMeta").textContent = running ? (next.waitingForSession ? "no session yet" : live ? "relaying now" : "reconnecting") : "not running";
  $("#heroDot").className = `pulseDot ${live ? "on" : ""}`;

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
  $("#lastJob").textContent = next.lastJob ? `${next.lastJob} · ${ago(next.lastJobAt)}` : "No job yet.";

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
  $("#railQuietHint").textContent = stealth ? `${next.hotkeyLabel || "Ctrl + Alt + V"} returns` : "No window, no taskbar";
  $("#stealthStateTag").textContent = stealth ? "On" : "Off";
  $("#stealthOptions").classList.toggle("isOff", !stealth);

  // settings
  const set = (id, value) => { const node = $(id); if (node && node.type === "checkbox") node.checked = Boolean(value); };
  set("#setStart", config.startWithWindows !== false);
  set("#setHidden", config.startHidden !== false);
  set("#setBrowser", Boolean(config.browserWindow));
  set("#setDownloads", config.saveDownloads !== false);
  set("#setNotifications", config.notifications !== false);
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
    ].filter(Boolean).join(" · ");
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
          <div class="dlTitle" title="${escapeHtml(entry.name || "")}">${escapeHtml(entry.name || "file")}</div>
          <div class="dlSub">${escapeHtml(sub)}</div>
        </div>
      </div>
      <div class="dlProgress">
        ${active && !entry.total
          ? '<div class="progress indeterminate"><span></span></div>'
          : `<div class="progress"><span style="width:${done ? 100 : percent}%"></span></div>`}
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
          <div class="appSub">${escapeHtml(app.kind)} · ${bytes(app.size)} · ${ago(app.at)}</div>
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
          <div class="vpnMeta">${bits.map(bit => `<span><b>${escapeHtml(bit)}</b></span>`).join(" · ")}</div>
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
function renderUpdate(update) {
  const state = update || {};
  if (!state.available && !state.ready && !state.downloading) return;
  if (state.ready) toast(`Veyra ${state.version} is ready`, "Restart from Settings to install it.");
}

// ── command palette ────────────────────────────────────────────────────────
const COMMANDS = [
  { id: "start", label: "Start the relay", hint: "Ctrl 1", icon: "play", run: () => window.veyra.start().then(hydrate) },
  { id: "stop", label: "Stop the relay", icon: "pause", run: () => window.veyra.stop().then(hydrate) },
  { id: "restart", label: "Restart the relay", icon: "refresh", run: () => window.veyra.restart().then(hydrate) },
  { id: "hide", label: "Hide in the background", hint: "Ctrl H", icon: "eye-off", run: () => window.veyra.windowHide() },
  { id: "stealth", label: "Turn background mode on or off", icon: "lock", run: () => toggleStealth() },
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
  $("#paletteInput").value = "";
  paletteIndex = 0;
  renderPalette("");
  $("#paletteInput").focus();
}

function closePalette() {
  $("#paletteWrap").hidden = true;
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
    await window.veyra.saveConfig({ server: $("#setServer").value.trim() });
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
  $("#modalYes").addEventListener("click", () => { $("#modalWrap").hidden = true; const resolve = modalResolve; modalResolve = null; resolve?.(true); });
  $("#modalNo").addEventListener("click", () => settleModal(false));
  $$("[data-close-modal]").forEach(node => node.addEventListener("click", () => settleModal(false)));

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
    if ((event.ctrlKey || event.metaKey) && /^[1-6]$/.test(event.key)) { event.preventDefault(); setView(VIEWS[Number(event.key) - 1]); return; }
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
  if (!snapshot?.machines?.length) refreshMachines();
}

window.veyra.onState(payload => {
  // The main process blanks `logs` and `downloads` when it broadcasts whole
  // state, so drop those keys instead of letting them wipe what is on screen.
  const clean = Object.fromEntries(Object.entries(payload || {}).filter(([, value]) => value !== undefined));
  snapshot = { ...(snapshot || {}), ...clean };
  renderStatus(clean);
  if (payload.vpn) renderVpn(payload.vpn);
});

window.veyra.onLog(entry => {
  if (!snapshot) snapshot = { logs: [] };
  snapshot.logs = [...(snapshot.logs || []), entry].slice(-400);
  if ($(".view[data-view=log]").classList.contains("isOn")) renderLogs();
});

window.veyra.onDownloads(list => {
  downloads = Array.isArray(list) ? list : [];
  renderDownloads();
});

bind();
hydrate();
setInterval(() => { if (snapshot?.lastJobAt) renderStatus(snapshot); }, 15000);
