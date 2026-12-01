"use strict";
// Registry of VeyraServer origins the browser may rotate between.
// Persisted to MongoDB when configured (so every replica shares it), otherwise a JSON file.
const fs = require("node:fs");
const path = require("node:path");

const KINDS = ["render", "fly", "railway", "koyeb", "vps", "cloudflare", "local", "custom"];
const MAX_SERVERS = 50;

function loopback(host) { return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(String(host || "").toLowerCase()); }

function normalizeUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return "";
    if (u.protocol === "http:" && !loopback(u.hostname)) return "";
    return u.href.replace(/\/$/, "");
  } catch { return ""; }
}

function clean(list) {
  if (!Array.isArray(list)) throw Object.assign(new Error("servers must be an array."), { status: 400, code: "SERVERS_INVALID" });
  if (list.length > MAX_SERVERS) throw Object.assign(new Error(`At most ${MAX_SERVERS} servers are allowed.`), { status: 400, code: "SERVERS_TOO_MANY" });
  const seen = new Set();
  return list.map((s, i) => {
    const url = normalizeUrl(s?.url);
    if (!url) throw Object.assign(new Error(`Server ${i + 1} has an invalid URL. Use https:// (http:// only for localhost).`), { status: 400, code: "SERVERS_BAD_URL" });
    if (seen.has(url)) throw Object.assign(new Error(`Duplicate server: ${url}`), { status: 400, code: "SERVERS_DUPLICATE" });
    seen.add(url);
    const kind = KINDS.includes(s.kind) ? s.kind : "custom";
    return {
      id: String(s.id || `srv-${Date.now().toString(36)}-${i}`).replace(/[^\w-]/g, "").slice(0, 40) || `srv-${i}`,
      name: String(s.name || new URL(url).hostname).slice(0, 60),
      url, kind,
      enabled: s.enabled !== false,
      priority: Number.isFinite(Number(s.priority)) ? Math.max(0, Math.min(999, Number(s.priority))) : (i + 1) * 10
    };
  });
}

class ServerRegistry {
  constructor({ dataDir, persistence }) {
    this.file = path.join(dataDir, "server-registry.json");
    this.persistence = persistence?.enabled ? persistence : null;
    this.state = { servers: [], strategy: "priority", revision: 0, updatedAt: null };
    this.loaded = false;
  }
  async ready() {
    if (this.loaded) return;
    try {
      const stored = this.persistence ? await this.persistence.loadServerRegistry()
        : await fs.promises.readFile(this.file, "utf8").then(JSON.parse).catch(e => (e.code === "ENOENT" ? null : Promise.reject(e)));
      if (stored && Array.isArray(stored.servers)) {
        this.state = { servers: clean(stored.servers), strategy: stored.strategy === "round-robin" ? "round-robin" : "priority", revision: Number(stored.revision) || 0, updatedAt: stored.updatedAt || null };
      }
    } catch { /* keep empty registry; never block the API on this */ }
    this.loaded = true;
  }
  async update({ servers, strategy }) {
    await this.ready();
    const next = {
      servers: clean(servers), strategy: strategy === "round-robin" ? "round-robin" : "priority",
      revision: this.state.revision + 1, updatedAt: new Date().toISOString()
    };
    if (this.persistence) await this.persistence.saveServerRegistry(next);
    else {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    }
    this.state = next;
    return next;
  }
  /** Public view: enabled, non-local servers only, in rotation order. */
  publicView() {
    const servers = this.state.servers.filter(s => s.enabled && s.kind !== "local" && !/^http:/.test(s.url))
      .sort((a, b) => a.priority - b.priority).map(({ id, name, url, kind, priority }) => ({ id, name, url, kind, priority }));
    return { ok: true, strategy: this.state.strategy, revision: this.state.revision, servers };
  }
}
module.exports = { ServerRegistry, normalizeUrl, KINDS };
