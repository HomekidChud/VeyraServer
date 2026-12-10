"use strict";

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

let snapshot = null;

function bytes(value) {
  const n = Number(value || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function ago(at) {
  if (!at) return "";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character]));
}

function setView(view) {
  $$(".navItem").forEach(button => button.classList.toggle("isOn", button.dataset.view === view));
  $$(".view").forEach(section => section.classList.toggle("isOn", section.dataset.view === view));
  if (view === "downloads") refreshApps();
  if (view === "updates") renderUpdate(snapshot?.update || {});
  if (view === "status") refreshMachines();
}

// ── status ──────────────────────────────────────────────────────────────────
function renderStatus(next) {
  snapshot = { ...(snapshot || {}), ...next };
  const running = Boolean(next.running);
  const tunnel = String(next.tunnel || "closed");
  const paired = Boolean(next.config && next.config.code);

  $("#pairCard").hidden = paired;
  $("#brandDot").className = `dot ${running ? (tunnel === "open" ? "on" : "warn") : ""}`;
  $("#railFoot").textContent = running
    ? next.waitingForSession ? "Waiting for a session" : tunnel === "open" ? "Connected" : "Reconnecting"
    : paired ? "Paired · stopped" : "Not paired";

  $("#headline").textContent = running
    ? next.waitingForSession
      ? "Paired and waiting — the relay picks the next session up on its own."
      : tunnel === "open" ? "Pages that refuse Veyra come through this computer." : "The link dropped; reconnecting."
    : paired ? "Stopped. Start it to carry pages again." : "Paste the command from Veyra to pair this computer.";

  const tunnelText = running ? (tunnel === "open" ? "Connected" : "Reconnecting") : "Stopped";
  $("#sTunnel").textContent = tunnelText;
  $("#statTunnel").className = `stat ${running ? (tunnel === "open" ? "isGood" : "isWarn") : ""}`;
  $("#sJobs").textContent = String(next.jobs || 0);
  $("#sRenders").textContent = String(next.renders || 0);
  $("#sBytes").textContent = bytes(next.bytes);
  $("#sDrops").textContent = String(next.drops || 0);
  $("#sRecoveries").textContent = String(next.recoveries || 0);

  $("#toggleBtn").textContent = running ? "Stop" : "Start";
  $("#toggleBtn").classList.toggle("primary", !running);
  $("#waiting").hidden = !(running && next.waitingForSession);
  const browserFound = Boolean(next.browser && next.browser.found);
  $("#noBrowser").hidden = browserFound || !paired;
  $("#lastJob").textContent = next.lastJob ? `Last job — ${next.lastJob} · ${ago(next.lastJobAt)}` : "No job yet.";

  const config = next.config || {};
  $("#setStart").checked = config.startWithWindows !== false;
  $("#setHidden").checked = config.startHidden !== false;
  $("#setBrowser").checked = Boolean(config.browserWindow);
  $("#setDownloads").checked = config.saveDownloads !== false;
  if (document.activeElement !== $("#setServer")) $("#setServer").value = config.server || "";

  if ($("#railVersion") && next.version) $("#railVersion").textContent = `v${next.version}`;
  renderUpdate({ ...(next.update || {}), current: next.version || next.update?.current });
  if (Array.isArray(next.machines)) renderMachines(next.machines);
}

// ── machines ────────────────────────────────────────────────────────────────
function renderMachines(machines) {
  const list = machines || [];
  $("#machinesEmpty").hidden = list.length > 0;
  $("#machineList").innerHTML = list.map(machine => {
    const canRender = machine.canRender !== false;
    const test = machine.browserTest;
    const detail = [
      machine.platform,
      machine.browser,
      test ? (test.ok ? `browser test passed in ${(test.ms / 1000).toFixed(1)}s` : `browser test failed${test.error ? ` — ${test.error}` : ""}`) : "",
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

// ── downloads ───────────────────────────────────────────────────────────────
function renderDownloads(list) {
  const rows = list || [];
  $("#dlEmpty").hidden = rows.length > 0;
  $("#dlBody").innerHTML = rows.map(file => `
    <tr>
      <td class="name">${escapeHtml(file.name)}</td>
      <td>${bytes(file.size || file.received)}</td>
      <td>${file.state === "downloading" || file.state === "starting"
        ? (file.total ? `${Math.round((file.received / Math.max(1, file.total)) * 100)}%` : "…")
        : file.state === "done" ? "Saved"
        : file.state === "failed" ? `Failed${file.error ? ` — ${escapeHtml(file.error)}` : ""}`
        : escapeHtml(file.state || "")}</td>
      <td class="row">
        <button class="btn ghost" data-open="${escapeHtml(file.path)}"${file.path ? "" : " disabled"}>Open</button>
        <button class="btn ghost" data-show="${escapeHtml(file.path)}">Show</button>
      </td>
    </tr>`).join("");
}

async function refreshApps() {
  const files = await window.veyra.apps();
  const downloaded = snapshot?.downloads || [];
  renderDownloads([...downloaded, ...files.filter(file => !downloaded.some(entry => entry.path === file.path))]);
}

// ── updates ─────────────────────────────────────────────────────────────────
function renderUpdate(update) {
  const state = update || {};
  $("#updateBadge").hidden = !state.available;
  $("#updateVersion").textContent = `Veyra ${state.current || snapshot?.version || ""}`.trim();
  const ring = $("#updateRing");
  ring.className = "updateRing" + (state.available ? " warn" : state.checkedAt ? " good" : "");

  let line = "Not checked yet.";
  if (state.installing) line = "Installing — Veyra will close for a few seconds.";
  else if (state.ready) line = `Veyra ${state.version} is downloaded and ready to install.`;
  else if (state.downloading) line = `Downloading Veyra ${state.version}… ${state.progress || 0}%`;
  else if (state.available) line = `Veyra ${state.version} is available.`;
  else if (state.error) line = state.error;
  else if (state.checkedAt) line = `Up to date — checked ${ago(state.checkedAt)}.`;
  $("#updateLine").textContent = line;

  $("#updateBar").hidden = !state.downloading && !state.ready;
  $("#updateBarFill").style.width = `${state.ready ? 100 : state.progress || 0}%`;
  $("#installUpdate").hidden = !state.ready;
  $("#updateNotes").hidden = !state.notes;
  $("#updateNotes").textContent = state.notes || "";
  $("#checkUpdate").disabled = Boolean(state.downloading || state.installing);
}

// ── log ─────────────────────────────────────────────────────────────────────
function renderLogs() {
  const box = $("#logBox");
  if (!box) return;
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  box.innerHTML = (snapshot?.logs || [])
    .map(entry => `<span class="${entry.kind}">${escapeHtml(entry.line)}</span>`)
    .join("\n");
  if (atBottom) box.scrollTop = box.scrollHeight;
}

async function renderBrowser() {
  const info = await window.veyra.browserState();
  $("#browserPath").textContent = info.found || "No browser found — challenged pages will not load until one is chosen.";
  $("#browserPath").classList.toggle("warnText", !info.found);
}

// ── binding ─────────────────────────────────────────────────────────────────
function bind() {
  $$(".navItem").forEach(button => button.addEventListener("click", () => {
    setView(button.dataset.view);
    if (button.dataset.view === "logs") renderLogs();
  }));

  $("#pasteBtn").addEventListener("click", async () => {
    const result = await window.veyra.pasteCommand($("#pasteBox").value);
    if (!result.ok) { $("#pasteHint").textContent = result.error; return; }
    $("#pasteHint").textContent = "Paired. Starting the relay…";
    $("#pasteBox").value = "";
    const started = await window.veyra.start();
    $("#pasteHint").textContent = started.ok ? "" : started.error;
    await hydrate();
  });

  $("#toggleBtn").addEventListener("click", async () => {
    if (snapshot?.running) await window.veyra.stop();
    else {
      const result = await window.veyra.start();
      if (!result.ok) $("#headline").textContent = result.error;
    }
    await hydrate();
  });

  $("#restartBtn").addEventListener("click", async () => { await window.veyra.restart(); await hydrate(); });
  $("#refreshMachines").addEventListener("click", refreshMachines);
  $("#copyLink").addEventListener("click", async () => { await window.veyra.copyLink(); });
  $("#openWeb").addEventListener("click", () => window.veyra.openWeb("https://homekidchud.github.io/VeyraBrowser/web/browse"));
  $("#openDl").addEventListener("click", () => window.veyra.openDownloads());

  const fetchBtn = $("#fetchBtn");
  const fetchUrl = $("#fetchUrl");
  const fetchHint = $("#fetchHint");
  const startFetch = async () => {
    const url = fetchUrl.value.trim();
    if (!url) { fetchHint.textContent = "Paste a link first."; return; }
    fetchBtn.disabled = true;
    fetchHint.textContent = "Fetching…";
    const result = await window.veyra.fetchFile(url);
    fetchBtn.disabled = false;
    if (!result.ok) { fetchHint.textContent = result.error; return; }
    fetchUrl.value = "";
    fetchHint.textContent = "Saved to the Veyra folder when it finishes.";
    await refreshApps();
  };
  fetchBtn.addEventListener("click", startFetch);
  fetchUrl.addEventListener("keydown", event => { if (event.key === "Enter") startFetch(); });

  $("#checkUpdate").addEventListener("click", async () => {
    $("#updateHint").textContent = "Asking Veyra…";
    const result = await window.veyra.checkUpdate();
    $("#updateHint").textContent = result.ok
      ? result.available ? `Veyra ${result.version} is available.` : "This is the newest build."
      : result.error;
    renderUpdate({ ...result, current: result.current });
  });

  $("#installUpdate").addEventListener("click", async () => {
    const result = await window.veyra.installUpdate();
    if (!result.ok) $("#updateHint").textContent = result.error;
  });

  $("#openUpdatePage").addEventListener("click", () => window.veyra.openUpdatePage());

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
    refreshMachines();
  });

  document.addEventListener("click", event => {
    const open = event.target.closest("[data-open]");
    if (open && open.dataset.open) window.veyra.openPath(open.dataset.open);
    const show = event.target.closest("[data-show]");
    if (show && show.dataset.show) window.veyra.showPath(show.dataset.show);
  });

  const saveToggle = (id, key) => $(id).addEventListener("change", async () => {
    await window.veyra.saveConfig({ [key]: $(id).checked });
    await hydrate();
  });
  saveToggle("#setStart", "startWithWindows");
  saveToggle("#setHidden", "startHidden");
  saveToggle("#setBrowser", "browserWindow");
  saveToggle("#setDownloads", "saveDownloads");

  $("#saveServer").addEventListener("click", async () => {
    await window.veyra.saveConfig({ server: $("#setServer").value.trim() });
    $("#serverHint").textContent = "Saved.";
    setTimeout(() => { $("#serverHint").textContent = ""; }, 2500);
  });

  $("#unpair").addEventListener("click", async () => {
    await window.veyra.stop();
    await window.veyra.saveConfig({ code: "", secret: "" });
    await hydrate();
  });
}

async function hydrate() {
  const next = await window.veyra.state();
  renderStatus({ ...next, logs: next.logs || [] });
  renderLogs();
  await renderBrowser();
  await refreshApps();
  if (!snapshot?.machines?.length) refreshMachines();
}

window.veyra.onState(payload => renderStatus(payload));
window.veyra.onLog(entry => {
  if (!snapshot) snapshot = { logs: [] };
  snapshot.logs = [...(snapshot.logs || []), entry].slice(-400);
  if ($(".view[data-view=logs]").classList.contains("isOn")) renderLogs();
});
window.veyra.onDownloads(list => {
  if (!snapshot) snapshot = { logs: [] };
  snapshot.downloads = list;
  refreshApps();
});

bind();
hydrate();
setInterval(() => { if (snapshot?.lastJobAt) renderStatus(snapshot); }, 15000);
