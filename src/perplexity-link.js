// A Perplexity link pairs one external Perplexity chat with one Veyra browser.
// The link token is the whole credential, so it is long, random and expiring.
// Veyra's frontend polls the link for chat messages and commands, executes the
// commands in the live browser, and posts the results back. Perplexity reads
// the same event stream and posts messages or commands through the API.
const crypto = require("crypto");

const LINK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS = 400;
const MAX_TEXT = 8000;
const links = new Map();

function prune(now = Date.now()) {
  for (const [token, link] of links) if (link.expiresAt <= now) links.delete(token);
}

function publicLink(token, link) {
  return {
    token,
    created_at: new Date(link.createdAt).toISOString(),
    expires_at: new Date(link.expiresAt).toISOString(),
    connected: !!link.connectedAt,
    events: link.events.length
  };
}

function linkFor(token) {
  prune();
  const link = links.get(String(token || ""));
  if (!link) throw Object.assign(new Error("This Perplexity link is unknown or has expired."), { status: 404, code: "PERPLEXITY_LINK_NOT_FOUND" });
  return link;
}

function push(link, event) {
  const item = { id: link.nextId++, at: new Date().toISOString(), ...event };
  link.events.push(item);
  if (link.events.length > MAX_EVENTS) link.events.splice(0, link.events.length - MAX_EVENTS);
  return item;
}

function text(value) {
  const out = String(value == null ? "" : value).slice(0, MAX_TEXT);
  if (!out.trim()) throw Object.assign(new Error("A message is required."), { status: 400, code: "PERPLEXITY_MESSAGE_REQUIRED" });
  return out;
}

function registerPerplexityLink(app) {
  app.post("/api/perplexity/link", (req, res) => {
    prune();
    const token = crypto.randomBytes(24).toString("base64url");
    const now = Date.now();
    const link = { createdAt: now, expiresAt: now + LINK_TTL_MS, connectedAt: 0, events: [], nextId: 1 };
    links.set(token, link);
    res.set("Cache-Control", "no-store").json({ ok: true, ...publicLink(token, link) });
  });

  app.get("/api/perplexity/link/:token", (req, res) => {
    try {
      const link = linkFor(req.params.token);
      res.set("Cache-Control", "no-store").json({ ok: true, ...publicLink(req.params.token, link) });
    } catch (e) { res.status(e.status || 404).json({ ok: false, error: e.message, code: e.code }); }
  });

  // Veyra's pet marks the link live the first time it polls, so the settings
  // page can say Connected only after a real browser is on the other end.
  app.get("/api/perplexity/link/:token/events", (req, res) => {
    try {
      const link = linkFor(req.params.token);
      if (req.query.pet === "1") link.connectedAt = link.connectedAt || Date.now();
      const after = Math.max(0, Number(req.query.after) || 0);
      const events = link.events.filter(e => e.id > after);
      res.set("Cache-Control", "no-store").json({ ok: true, connected: !!link.connectedAt, events, cursor: events.length ? events[events.length - 1].id : after });
    } catch (e) { res.status(e.status || 404).json({ ok: false, error: e.message, code: e.code }); }
  });

  app.post("/api/perplexity/link/:token/message", (req, res) => {
    try {
      const link = linkFor(req.params.token);
      const from = req.body?.from === "pet" ? "pet" : "perplexity";
      const event = push(link, { type: "message", from, text: text(req.body?.text) });
      res.set("Cache-Control", "no-store").json({ ok: true, event });
    } catch (e) { res.status(e.status || 400).json({ ok: false, error: e.message, code: e.code }); }
  });

  app.post("/api/perplexity/link/:token/command", (req, res) => {
    try {
      const link = linkFor(req.params.token);
      const action = String(req.body?.action || "").trim().slice(0, 40);
      if (!action) throw Object.assign(new Error("An action is required."), { status: 400, code: "PERPLEXITY_ACTION_REQUIRED" });
      const args = req.body?.args && typeof req.body.args === "object" ? req.body.args : {};
      const event = push(link, { type: "command", action, args });
      res.set("Cache-Control", "no-store").json({ ok: true, event });
    } catch (e) { res.status(e.status || 400).json({ ok: false, error: e.message, code: e.code }); }
  });

  app.post("/api/perplexity/link/:token/result", (req, res) => {
    try {
      const link = linkFor(req.params.token);
      const event = push(link, {
        type: "result",
        command_id: Number(req.body?.command_id) || 0,
        ok: req.body?.ok !== false,
        result: req.body?.result ?? null
      });
      res.set("Cache-Control", "no-store").json({ ok: true, event });
    } catch (e) { res.status(e.status || 400).json({ ok: false, error: e.message, code: e.code }); }
  });
}

module.exports = { registerPerplexityLink, LINK_TTL_MS };
