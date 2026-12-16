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

/**
 * A folder for a session that is already paired to Veyra.
 *
 * The pairing command carries a code, and the server knows which Veyra
 * session that code is holding. The app asks for it and makes the folder
 * itself, so a person who paired this computer never has to name anything:
 * their downloads, profile and history are already separate from the next
 * person's the moment they connect.
 *
 * It is idempotent on purpose. Every relay restart asks again, and a session
 * that already has a folder keeps it, its files and its name.
 */
function ensureSession(userData, { id, name, code } = {}) {
  const clean = safeId(id);
  if (!clean) return { ok: false, error: "A session id is needed to make a folder." };
  const root = ensureDir(sessionsRoot(userData));
  const dir = folderFor(root, clean);
  const existing = fs.existsSync(dir) ? readSession(dir) : null;
  if (existing) {
    const patched = touchSession(userData, clean, code ? { code: String(code).slice(0, 32) } : {});
    return { ok: true, created: false, session: patched };
  }
  if (listSessions(userData).length >= MAX_SESSIONS) {
    return { ok: false, error: `This computer already has ${MAX_SESSIONS} session folders. Remove one before another session can land here.` };
  }
  ensureDir(dir);
  ensureDir(path.join(dir, "Downloads"));
  ensureDir(path.join(dir, "Notes"));
  const now = Date.now();
  const label = String(name || "").trim().slice(0, 48) || `Veyra ${clean.replace(/^s-/, "").slice(0, 6).toUpperCase()}`;
  const record = {
    id: clean,
    name: label,
    createdAt: now,
    lastUsedAt: now,
    url: "",
    origin: "veyra",
    code: code ? String(code).slice(0, 32) : ""
  };
  writeSession(dir, record);
  return { ok: true, created: true, session: describe(root, clean) };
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

/**
 * Delete the folders of sessions that Veyra no longer has.
 *
 * A Veyra session ends when it is closed or when it has been idle long enough,
 * and the server stops listing it. The folder on this computer used to stay
 * behind anyway, so the list filled up with sessions nobody could open again and
 * a new folder was refused once twelve of those ghosts existed. Pruning is
 * deliberately narrow: only folders this app made for a Veyra session (`origin:
 * "veyra"`), only for the relay code that is paired right now, and only when the
 * server has answered with a list — a failed request must never look like "every
 * session ended" and wipe the person's files.
 */
function pruneEndedSessions(userData, { code, liveIds, keepId } = {}) {
  const paired = String(code || "").trim();
  if (!paired || !Array.isArray(liveIds)) return [];
  const live = new Set(liveIds.map(value => safeId(value)).filter(Boolean));
  const keep = safeId(keepId);
  const removed = [];
  for (const session of listSessions(userData)) {
    if (live.has(session.id)) continue;
    const dir = folderFor(sessionsRoot(userData), session.id);
    const record = readSession(dir) || {};
    if (record.origin !== "veyra") continue;
    if (String(record.code || "") !== paired.slice(0, 32)) continue;
    // The folder for the session that is live right now is made before the
    // server's list is read; a race must not delete the folder just created.
    if (keep && session.id === keep) continue;
    const gone = removeSession(userData, session.id);
    if (gone.ok) removed.push(session.id);
  }
  return removed;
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
  ensureSession,
  pruneEndedSessions,
  touchSession,
  removeSession,
  downloadsFor,
  sizeOf
};
