"use strict";

// The viewer is a separate window with its own tiny surface: it reads one file,
// shows it, and can hand that same file on to Veyra. Nothing else.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("viewer", {
  read: path => ipcRenderer.invoke("viewer:read", path),
  reveal: path => ipcRenderer.invoke("viewer:reveal", path),
  openExternal: path => ipcRenderer.invoke("viewer:openExternal", path),
  send: path => ipcRenderer.invoke("viewer:send", path),
  copy: text => ipcRenderer.invoke("viewer:copy", text)
});
