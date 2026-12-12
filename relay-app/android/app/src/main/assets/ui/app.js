"use strict";

// Everything this page knows comes from the app itself, over a loopback
// request. No remote script, no network permission of its own.
const el = id => document.getElementById(id);
let last = null;
let pairTouched = false;

const TABS = ["relay", "files", "log"];
const FILES_HINT = "Anything Veyra downloads lands here, and opens with whatever app on this phone handles it.";

function size(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ago(stamp) {
  const minutes = Math.max(0, Math.round((Date.now() - stamp) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

// ── tabs ───────────────────────────────────────────────────────────────────
// One panel at a time. The tab strip keeps the ARIA wiring honest: the visible
// tab is selected, the others are not, and the panel that is showing is the one
// the selected tab points at.
let current = "relay";

function showTab(name, options) {
  if (!TABS.includes(name)) name = "relay";
  current = name;
  for (const key of TABS) {
    const tab = el(`tab-${key}`);
    const view = el(`view-${key}`);
    const on = key === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    view.hidden = !on;
  }
  el("rail").style.transform = `translateX(${TABS.indexOf(name) * 100}%)`;
  try {
    localStorage.setItem("veyra-relay-tab", name);
  } catch {
    // A webview with storage turned off still works, it just forgets.
  }
  const view = el(`view-${name}`);
  if (name === "log") pinLog();
  if (options && options.focus) view.focus({ preventScroll: true });
}

function pinLog() {
  const pane = el("log");
  pane.scrollTop = pane.scrollHeight;
}

for (const key of TABS) {
  el(`tab-${key}`).addEventListener("click", () => showTab(key));
}

el("tabs").addEventListener("keydown", event => {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const next = TABS[(TABS.indexOf(current) + step + TABS.length) % TABS.length];
  showTab(next, { focus: true });
  el(`tab-${next}`).focus();
});

// ── painting ───────────────────────────────────────────────────────────────
function paint(status) {
  last = status;
  el("version").textContent = status.version || "1.0.0";
  el("where").textContent = status.running ? "running on this phone" : "on this phone";
  el("code").textContent = status.paired ? status.code : "not paired";
  el("server").textContent = (status.server || "").replace(/^https?:\/\//, "");

  const state = el("state");
  const text = el("state-text");
  if (status.running && status.paired) {
    state.dataset.tone = "live";
    text.textContent = "Carrying Veyra's work";
    el("hint").textContent = "Downloads land on this phone and save there. Sessions stay unlimited while this phone holds them.";
  } else if (status.paired) {
    state.dataset.tone = "waiting";
    text.textContent = "Paired, not running";
    el("hint").textContent = "Start the relay to let Veyra use this phone.";
  } else {
    state.dataset.tone = "off";
    text.textContent = "Not paired";
    el("hint").textContent = "Paste the pairing code from Veyra to let this phone carry its work.";
  }
  el("toggle").textContent = status.running ? "Stop" : "Start";
  // Starting an unpaired relay does nothing, so the form stands alone until a
  // code is in.
  el("toggle").hidden = !status.paired;
  // An unpaired phone needs the form; a paired one keeps it behind the button.
  if (!pairTouched) el("pair-form").hidden = status.paired;
  // The form is the button, so the button steps aside while it is open.
  el("pair").hidden = !el("pair-form").hidden;

  const files = status.downloads || [];
  const count = el("file-count");
  count.textContent = String(files.length);
  count.hidden = files.length === 0;

  const list = el("files");
  list.replaceChildren();
  if (!files.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Nothing yet.";
    list.append(empty);
  }
  for (const file of files) {
    const row = document.createElement("li");
    const main = document.createElement("div");
    main.className = "file-main";
    const name = document.createElement("span");
    name.className = "file-name";
    name.textContent = file.name;
    const meta = document.createElement("span");
    meta.className = "file-meta";
    meta.textContent = `${size(file.size)} · ${ago(file.modified)}`;
    main.append(name, meta);

    const acts = document.createElement("div");
    acts.className = "file-acts";
    for (const [label, path] of [["Open", "/api/open"], ["Send", "/api/share"]]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          const answer = await post(path, { name: file.name });
          if (!answer.ok) {
            el("files-hint").textContent = answer.error || "That did not open.";
            showTab("files");
          }
        } finally {
          button.disabled = false;
        }
      });
      acts.append(button);
    }
    row.append(main, acts);
    list.append(row);
  }

  const log = (status.log || []).join("\n").trim();
  const pane = el("log");
  const pinned = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 24;
  pane.textContent = log || "Nothing logged yet.";
  // Only follow new lines when the log is the thing being looked at.
  if (pinned && current === "log") pinLog();
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {})
  });
  return response.json();
}

async function refresh() {
  try {
    const response = await fetch("/api/status", { cache: "no-store" });
    paint(await response.json());
  } catch {
    el("state").dataset.tone = "off";
    el("state-text").textContent = "The relay is not answering";
  }
}

el("toggle").addEventListener("click", async () => {
  await post(last && last.running ? "/api/stop" : "/api/start");
  setTimeout(refresh, 400);
});

el("pair").addEventListener("click", () => {
  const form = el("pair-form");
  pairTouched = true;
  form.hidden = !form.hidden;
  el("pair").hidden = !form.hidden;
  if (!form.hidden) el("code-input").focus();
});

el("pair-form").addEventListener("submit", async event => {
  event.preventDefault();
  const code = el("code-input").value.trim();
  const secret = el("secret-input").value.trim();
  if (!code) return;
  const server = (last && last.server) || "https://veyraserver-xscy.onrender.com";
  await post("/api/config", { code, secret, server });
  await post("/api/start");
  pairTouched = true;
  el("pair-form").hidden = true;
  el("pair").hidden = false;
  setTimeout(refresh, 700);
});

el("clear-log").addEventListener("click", async () => {
  await post("/api/clear-log");
  await refresh();
});

let remembered = "relay";
try {
  remembered = localStorage.getItem("veyra-relay-tab") || "relay";
} catch {
  remembered = "relay";
}
showTab(remembered);
el("files-hint").textContent = FILES_HINT;

refresh();
setInterval(refresh, 3000);
