"use strict";

// The window speaks to the app through exactly these functions — no Node in the
// page, and no general "run this" escape hatch.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("veyra", {
  state: () => ipcRenderer.invoke("app:state"),
  logs: () => ipcRenderer.invoke("app:logs"),
  saveConfig: patch => ipcRenderer.invoke("config:save", patch),
  pasteCommand: text => ipcRenderer.invoke("relay:paste", text),
  start: () => ipcRenderer.invoke("relay:start"),
  stop: () => ipcRenderer.invoke("relay:stop"),
  restart: () => ipcRenderer.invoke("relay:restart"),
  copyLink: () => ipcRenderer.invoke("relay:copy-link"),
  openDownloads: () => ipcRenderer.invoke("shell:open-downloads"),
  openPath: target => ipcRenderer.invoke("shell:open-path", target),
  showPath: target => ipcRenderer.invoke("shell:show-path", target),
  openWeb: url => ipcRenderer.invoke("shell:open-web", url),
  chooseBrowser: () => ipcRenderer.invoke("browser:choose"),
  browserState: () => ipcRenderer.invoke("browser:state"),
  testBrowser: () => ipcRenderer.invoke("browser:test"),
  apps: () => ipcRenderer.invoke("apps:list"),
  checkUpdate: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  openUpdatePage: () => ipcRenderer.invoke("update:open-page"),
  machines: () => ipcRenderer.invoke("relay:machines"),
  fetchFile: url => ipcRenderer.invoke("downloads:fetch", url),
  onState: handler => ipcRenderer.on("relay:state", (_event, payload) => handler(payload)),
  onLog: handler => ipcRenderer.on("relay:log", (_event, payload) => handler(payload)),
  onDownloads: handler => ipcRenderer.on("downloads:changed", (_event, payload) => handler(payload)),
  onUpdate: handler => ipcRenderer.on("relay:state", (_event, payload) => handler(payload.update || {}))
});
