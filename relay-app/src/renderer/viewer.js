"use strict";

const params = new URLSearchParams(location.search);
const filePath = params.get("file") || "";
const kind = (params.get("kind") || "file").toLowerCase();
const name = params.get("name") || filePath.split(/[\\/]/).pop() || "file";

const main = document.getElementById("main");
const setText = (id, value) => { const node = document.getElementById(id); if (node) node.textContent = value; };

document.title = `${name} — Veyra`;
setText("name", name);
setText("meta", `${kind} · opened by Veyra`);
setText("path", filePath);

function fileUrl(path) {
  const normalised = String(path).replace(/\\/g, "/");
  return encodeURI(normalised.startsWith("/") ? `file://${normalised}` : `file:///${normalised}`);
}

function notice(title, body, glyph) {
  const box = document.createElement("div");
  box.className = "notice";
  box.innerHTML = `<div class="glyph">${glyph}</div><h2></h2><p></p>`;
  box.querySelector("h2").textContent = title;
  box.querySelector("p").textContent = body;
  main.replaceChildren(box);
  setText("hint", "This file has no preview");
}

function frame(src) {
  const node = document.createElement("iframe");
  node.src = src;
  node.setAttribute("allow", "fullscreen; autoplay; clipboard-read; clipboard-write");
  main.replaceChildren(node);
}

function stage(node) {
  const wrap = document.createElement("div");
  wrap.className = "stage";
  wrap.appendChild(node);
  main.replaceChildren(wrap);
}

async function showText() {
  const box = document.createElement("pre");
  box.className = "text";
  box.textContent = "Reading…";
  main.replaceChildren(box);
  const result = await window.viewer.read(filePath);
  if (!result || !result.ok) {
    notice("Could not read this file", (result && result.error) || "The file may have moved.", "TEXT");
    return;
  }
  box.textContent = result.text || "(empty file)";
  setText("hint", result.truncated ? "Showing the first 2 MB" : `${(result.size / 1024).toFixed(1)} kB of text`);
}

function show() {
  if (kind === "image") {
    const img = new Image();
    img.src = fileUrl(filePath);
    img.alt = name;
    img.addEventListener("error", () => notice("Could not load this image", "It may be corrupt or in a format Chromium cannot read.", "IMG"));
    stage(img);
    setText("hint", "Zoom with Ctrl + Plus");
    return;
  }
  if (kind === "video") {
    const video = document.createElement("video");
    video.src = fileUrl(filePath);
    video.controls = true;
    video.autoplay = false;
    video.playsInline = true;
    stage(video);
    setText("hint", "Space to play or pause");
    return;
  }
  if (kind === "audio") {
    const audio = document.createElement("audio");
    audio.src = fileUrl(filePath);
    audio.controls = true;
    audio.autoplay = false;
    stage(audio);
    setText("hint", "Space to play or pause");
    return;
  }
  if (kind === "pdf") {
    const object = document.createElement("object");
    object.type = "application/pdf";
    object.data = fileUrl(filePath);
    stage(object);
    setText("hint", "Scrolled inside Chromium's PDF viewer");
    return;
  }
  if (kind === "text") { showText(); return; }
  if (kind === "page" || kind === "app") {
    frame(fileUrl(filePath));
    setText("hint", kind === "app" ? "Running as an app window" : "Page loaded from this computer");
    return;
  }
  if (kind === "installer") {
    notice("This is a program, not a document", "Veyra will not run it silently. Use Open to launch it with Windows, or Send to Veyra to hand it to another machine.", "EXE");
    return;
  }
  if (kind === "archive") {
    notice("This is an archive", "Unpack it from the Apps tab so Veyra can open what is inside.", "ZIP");
    return;
  }
  notice("No preview for this file", "Open it with the app Windows has for this type.", "FILE");
}

document.getElementById("send").addEventListener("click", async event => {
  const button = event.currentTarget;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = "Sending…";
  const result = await window.viewer.send(filePath);
  button.disabled = false;
  button.textContent = label;
  setText("hint", result && result.ok ? "Sent — the link is on your clipboard" : (result && result.error) || "Could not send this file");
});

document.getElementById("reveal").addEventListener("click", () => window.viewer.reveal(filePath));
document.getElementById("external").addEventListener("click", () => window.viewer.openExternal(filePath));

show();
