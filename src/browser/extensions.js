"use strict";

/**
 * Chrome extension support for the Chromium browser lane.
 *
 * Veyra's Fast Proxy has its own extension runtime (CSS + content scripts +
 * a background shim) because it renders pages in the visitor's tab. The
 * Chromium lane is a real Chrome, so extensions there can be the real thing:
 * the unpacked files are written to disk and Chrome is started with
 * --load-extension, which gives the extension its full chrome.* surface
 * (webRequest, declarativeNetRequest, storage, tabs, runtime messaging...).
 *
 * Two sources are supported:
 *   - a server operator list in VEYRA_CHROMIUM_EXTENSIONS
 *     (colon-separated directories), applied to every Chrome session;
 *   - per-session uploads from the browser app, which sends the files the
 *     extension panel already read from an unpacked folder.
 *
 * Every directory is content-addressed, so a session that requests the same
 * extension twice reuses one copy, and a deleted extension is simply not
 * referenced again. Nothing here executes extension code; Chrome validates
 * the manifest itself and refuses a broken package, which surfaces as a
 * normal session error rather than a silent no-op.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MAX_EXTENSIONS = 8;
// Match the browser app's 16 MB packaged-extension limit. Tampermonkey is
// ~6 MB, so the old 4 MB ceiling silently dropped it from Chromium sessions
// even though Fast Proxy installed it. The total guard keeps one request
// bounded regardless of how the eight slots are filled.
const MAX_BYTES_PER_EXTENSION = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_FILES_PER_EXTENSION = 4000;

// Reject anything that could escape the extension directory. Chrome accepts
// nested folders, so slashes are allowed but no "." / ".." segments, no
// absolute paths and no backslashes.
function safeRelativePath(raw) {
  const value = String(raw == null ? "" : raw).replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!value || value.length > 260) return "";
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === ".." || /[\0-\x1f]/.test(part))) return "";
  return parts.join("/");
}

function decodeContent(content) {
  const value = typeof content === "string" ? content : "";
  if (!value) return Buffer.alloc(0);
  const dataUrl = /^data:([^;,]*)(;base64)?,/i.exec(value);
  if (!dataUrl) return Buffer.from(value, "utf8");
  const payload = value.slice(dataUrl[0].length);
  if (dataUrl[2]) return Buffer.from(payload, "base64");
  try { return Buffer.from(decodeURIComponent(payload), "utf8"); } catch { return Buffer.from(payload, "utf8"); }
}

function readManifest(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
    return manifest;
  } catch { return null; }
}

function describeDir(dir) {
  const manifest = readManifest(dir);
  if (!manifest) return { path: dir, name: path.basename(dir), version: "", valid: false, reason: "manifest.json is missing or is not valid JSON" };
  const name = typeof manifest.name === "string" ? manifest.name.slice(0, 80) : path.basename(dir);
  const version = typeof manifest.version === "string" ? manifest.version.slice(0, 32) : "";
  return { path: dir, name, version, manifestVersion: Number(manifest.manifest_version) || 0, valid: true, reason: "" };
}

/** Directories an operator configured once, applied to every Chrome session. */
function configuredExtensionDirs(env = process.env) {
  const raw = String(env.VEYRA_CHROMIUM_EXTENSIONS || "");
  const out = [];
  for (const entry of raw.split(path.delimiter === ";" ? /[;\n]/ : /[:\n]/)) {
    const dir = entry.trim();
    if (!dir) continue;
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) continue;
    } catch { continue; }
    const info = describeDir(dir);
    if (info.valid) out.push(dir);
  }
  return out.slice(0, MAX_EXTENSIONS);
}

function normalizeRecords(list) {
  const rejected = [];
  if (!Array.isArray(list)) return { records: [], rejected };
  const out = [];
  const mb = bytes => Math.round(bytes / 1048576);
  let acceptedBytes = 0;
  const reject = (name, reason) => rejected.push({ name: String(name || "Unnamed extension").slice(0, 80), reason });
  for (const item of list.slice(0, MAX_EXTENSIONS)) {
    if (!item || typeof item !== "object") { reject("", "the package is not an object"); continue; }
    const files = item.files && typeof item.files === "object" && !Array.isArray(item.files) ? item.files : null;
    if (!files) { reject(item.name, "no files were sent"); continue; }
    const paths = Object.keys(files);
    if (!paths.length) { reject(item.name, "no files were sent"); continue; }
    if (paths.length > MAX_FILES_PER_EXTENSION) { reject(item.name, `more than ${MAX_FILES_PER_EXTENSION} files`); continue; }
    const decoded = [];
    let total = 0;
    let ok = true;
    for (const rawPath of paths) {
      const rel = safeRelativePath(rawPath);
      if (!rel) { reject(item.name, `unsafe file path "${String(rawPath).slice(0, 60)}"`); ok = false; break; }
      const buf = decodeContent(files[rawPath]);
      total += buf.length;
      if (total > MAX_BYTES_PER_EXTENSION) { reject(item.name, `larger than ${mb(MAX_BYTES_PER_EXTENSION)} MB`); ok = false; break; }
      decoded.push([rel, buf]);
    }
    if (!ok) continue;
    if (!decoded.some(([rel]) => rel === "manifest.json")) { reject(item.name, "no manifest.json at the root"); continue; }
    if (acceptedBytes + total > MAX_TOTAL_BYTES) { reject(item.name, `extensions total more than ${mb(MAX_TOTAL_BYTES)} MB`); continue; }
    acceptedBytes += total;
    decoded.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const hash = crypto.createHash("sha256");
    for (const [rel, buf] of decoded) { hash.update(rel); hash.update("\0"); hash.update(buf); hash.update("\0"); }
    out.push({ name: String(item.name || "").slice(0, 80), digest: hash.digest("hex").slice(0, 32), files: decoded });
  }
  return { records: out, rejected };
}

/**
 * Write one extension's files to <root>/<digest> and return the directory.
 * An identical package already on disk is reused, never rewritten.
 */
function materialize(record, rootDir) {
  const dir = path.join(rootDir, record.digest);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, buf] of record.files) {
      const target = path.join(dir, rel);
      const parent = path.dirname(target);
      // Defend again at write time: the joined path must stay inside dir.
      if (parent !== dir && !parent.startsWith(dir + path.sep)) continue;
      fs.mkdirSync(parent, { recursive: true });
      fs.writeFileSync(target, buf);
    }
  }
  return dir;
}

/**
 * Turn per-session uploads into loadable directories.
 * Returns { dirs, details } where details explains every package, including
 * the ones that were rejected, so the browser UI can say why.
 */
function materializeSessionExtensions(list, rootDir) {
  const { records, rejected } = normalizeRecords(list);
  const dirs = [];
  const details = rejected.map(item => ({ ...item, ok: false }));
  for (const record of records) {
    try {
      fs.mkdirSync(rootDir, { recursive: true });
      const dir = materialize(record, rootDir);
      const info = describeDir(dir);
      if (!info.valid) { details.push({ name: record.name || record.digest, ok: false, reason: info.reason }); continue; }
      dirs.push(dir);
      details.push({ name: info.name, version: info.version, ok: true, path: dir });
    } catch (e) {
      details.push({ name: record.name || record.digest, ok: false, reason: e.message });
    }
  }
  return { dirs: dirs.slice(0, MAX_EXTENSIONS), details };
}

function prune(rootDir, keepDirs, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
  const keep = new Set(keepDirs.map(dir => path.basename(dir)));
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of entries) {
    if (!entry.isDirectory() || keep.has(entry.name)) continue;
    const target = path.join(rootDir, entry.name);
    try {
      const stat = fs.statSync(target);
      if (stat.mtimeMs < cutoff) fs.rmSync(target, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  MAX_EXTENSIONS,
  MAX_BYTES_PER_EXTENSION,
  MAX_TOTAL_BYTES,
  configuredExtensionDirs,
  normalizeRecords,
  materializeSessionExtensions,
  describeDir,
  prune
};
