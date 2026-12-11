"use strict";

// Everything this page knows comes from the app itself, over a loopback
// request. No remote script, no network permission of its own.
const el = id => document.getElementById(id);
let last = null;
let pairTouched = false;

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
  // An unpaired phone needs the form; a paired one keeps it behind the button.
  if (!pairTouched) el("pair-form").hidden = status.paired;
  // The form is the button, so the button steps aside while it is open.
  el("pair").hidden = !el("pair-form").hidden;

  const files = status.downloads || [];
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
          if (!answer.ok) el("hint").textContent = answer.error || "That did not open.";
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
  if (pinned) pane.scrollTop = pane.scrollHeight;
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

refresh();
setInterval(refresh, 3000);
