"use strict";

/**
 * Session folders.
 *
 * One relay can be paired to one Veyra account and still be used by more than
 * one person: a shared studio machine, a family PC, a box left running. Each
 * person gets their own folder — their own browser profile, their own
 * downloads, their own history — so one session's cookies are never the next
 * session's cookies.
 *
 * The folder is the unit of everything the browser does:
 *
 *   sessions/<id>/session.json     name, timestamps, where it was left
 *   sessions/<id>/Downloads/       files this session pulled down
 *   sessions/<id>/Notes/           anything the person wants to keep
 *
 * Chromium's own profile for that folder is a named partition
 * (`persist:veyra-<id>`), which Electron stores under the app's data directory.
 * Keeping the folder as the visible unit means a person can open it, see what is
 * theirs, and delete it when they are done.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const SESSION_FILE = "session.json";
const MAX_SESSIONS = 12;

function safeId(value) {
  return String(value || "").replace(/[^a-z0-9-]/gi, "").slice(0, 48);
}

function sessionsRoot(userData) {
  return path.join(userData, "sessions");
}

function folderFor(root, id) {
  const clean = safeId(id);
  return clean ? path.join(root, clean) : "";
}

function partitionFor(id) {
  return `persist:veyra-${safeId(id)}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readSession(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, SESSION_FILE), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeSession(dir, record) {
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, SESSION_FILE), JSON.stringify(record, null, 2));
  return record;
}

function sizeOf(target) {
  let total = 0;
  let stack = [target];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch {}
      }
    }
  }
  return total;
}

function describe(root, id) {
  const dir = folderFor(root, id);
  if (!dir || !fs.existsSync(dir)) return null;
  const record = readSession(dir) || {};
  const downloadsDir = path.join(dir, "Downloads");
  return {
    id: safeId(id),
    name: record.name || safeId(id),
    folder: dir,
    partition: partitionFor(id),
    createdAt: Number(record.createdAt) || 0,
    lastUsedAt: Number(record.lastUsedAt) || 0,
    url: record.url || "",
    note: record.note || "",
    downloads: fs.existsSync(downloadsDir) ? fs.readdirSync(downloadsDir).length : 0,
    bytes: sizeOf(dir)
  };
}

function listSessions(userData) {
  const root = sessionsRoot(userData);
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => describe(root, entry.name))
    .filter(Boolean)
    .sort((a, b) => (b.lastUsedAt || b.createdAt) - (a.lastUsedAt || a.createdAt));
}

function createSession(userData, name) {
  const root = ensureDir(sessionsRoot(userData));
  const existing = listSessions(userData);
  if (existing.length >= MAX_SESSIONS) {
    return { ok: false, error: `This computer already has ${MAX_SESSIONS} session folders. Remove one before making another.` };
  }
  const id = `s-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  const dir = ensureDir(folderFor(root, id));
  ensureDir(path.join(dir, "Downloads"));
  ensureDir(path.join(dir, "Notes"));
  const clean = String(name || "").trim().slice(0, 48) || `Session ${existing.length + 1}`;
  const now = Date.now();
  const record = { id, name: clean, createdAt: now, lastUsedAt: now, url: "" };
  writeSession(dir, record);
  return { ok: true, session: describe(root, id) };
}

function touchSession(userData, id, patch = {}) {
  const dir = folderFor(sessionsRoot(userData), id);
  if (!dir || !fs.existsSync(dir)) return null;
  const record = { ...(readSession(dir) || { id: safeId(id) }), ...patch, lastUsedAt: Date.now() };
  record.id = safeId(id);
  writeSession(dir, record);
  return describe(sessionsRoot(userData), id);
}

function removeSession(userData, id) {
  const dir = folderFor(sessionsRoot(userData), id);
  if (!dir || !fs.existsSync(dir)) return { ok: false, error: "That session folder is already gone." };
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Could not remove the folder: ${error.message}` };
  }
}

function downloadsFor(userData, id) {
  const dir = folderFor(sessionsRoot(userData), id);
  if (!dir) return "";
  return ensureDir(path.join(dir, "Downloads"));
}

module.exports = {
  SESSION_FILE,
  MAX_SESSIONS,
  safeId,
  sessionsRoot,
  folderFor,
  partitionFor,
  listSessions,
  createSession,
  touchSession,
  removeSession,
  downloadsFor,
  sizeOf
};
