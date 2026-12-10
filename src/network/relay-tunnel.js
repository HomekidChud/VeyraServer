"use strict";

/**
 * Veyra Relay tunnels — one WebSocket per relay instead of a poll per request.
 *
 * The relay normally learns about work by long-polling /api/relay/poll and
 * answering each job with its own POST. That costs two round trips per request
 * and leaves dozens of idle requests open for a page with many assets. Here the
 * relay holds one socket open and the server writes jobs down it the moment they
 * exist; answers come back the same way. Polling stays as the fallback for a
 * relay that cannot reach this path (old script, blocked upgrade, flaky link).
 *
 * Path lives under /ws/, not /api/: Cloudflare in front of Render answers a bare
 * 400 to WebSocket upgrades on /api/*.
 *
 * Frame shapes (JSON text):
 *   server → relay  {"type":"job","job":{id,url,method,headers,body,maxBytes}}
 *                   {"type":"pong"}
 *   relay → server  {"type":"result","result":{id,status,headers,bodyB64,...}}
 *                   {"type":"ping"}
 */

let WebSocketServer = null;
try { ({ WebSocketServer } = require("ws")); } catch {}

const TUNNEL_PATH = "/ws/device-relay";
// A frame is still bounded, but a big asset is not sent as one: past a few
// megabytes the relay posts the answer over HTTP instead, because a 34 MB JSON
// frame of base64 would either be refused here or block every job behind it.
const MAX_PAYLOAD_BYTES = Number(process.env.RELAY_TUNNEL_MAX_PAYLOAD || 32 * 1024 * 1024);

class RelayTunnel {
  constructor({ deviceEgress, authorize, onSeen, log = () => {} } = {}) {
    this.deviceEgress = deviceEgress;
    this.authorize = authorize;
    // Called with the relay code whenever the socket proves it is alive, so the
    // server can hold the sessions behind it open instead of timing them out.
    this.onSeen = typeof onSeen === "function" ? onSeen : () => {};
    this.log = log;
    this.wss = null;
  }

  attach(server) {
    if (!WebSocketServer || !server || !this.deviceEgress) return null;
    // noServer plus our own path check: several WebSocketServers share one HTTP
    // server here, and ws aborts any upgrade a server did not claim.
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
    this.wss.on("connection", (ws, req) => {
      this.onConnection(ws, req).catch(error => {
        this.log("warn", "RELAY-TUNNEL", `Tunnel handler failed: ${error.message}`);
        try { ws.close(1011, "tunnel error"); } catch {}
      });
    });
    this.wss.on("error", error => this.log("warn", "RELAY-TUNNEL", `Server error: ${error.message}`));
    server.on("upgrade", (req, socket, head) => {
      try {
        const pathname = String(req.url || "").split("?")[0];
        if (pathname !== TUNNEL_PATH) return;
        this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit("connection", ws, req));
      } catch { try { socket.destroy(); } catch {} }
    });
    return this.wss;
  }

  async onConnection(ws, req) {
    const verdict = await this.authorize(req).catch(error => ({ ok: false, error: error.message }));
    if (!verdict || !verdict.ok) {
      try { ws.close(4003, String(verdict?.code || "RELAY_REFUSED")); } catch {}
      return;
    }
    const code = verdict.code;
    // What this relay program can do (today: `render`, meaning it can load a
    // page in the visitor's own browser). Sent on the connect URL so the
    // server never asks a program for work it does not understand.
    try {
      const params = new URLSearchParams(String(req.url || "").split("?")[1] || "");
      const caps = params.get("caps");
      if (caps) this.deviceEgress.setCaps(code, caps);
      // The build this program is running, so the status page can tell a relay
      // that has taken the latest script from one that is still on an old copy.
      const script = params.get("script");
      if (script) this.deviceEgress.setScript(code, script);
      // Which computer is holding this socket. A code can be paired on more
      // than one machine, and only the one holding the tunnel is asked for
      // work — so a page that fails has to name the computer that failed it.
      const instance = params.get("inst") || params.get("host");
      if (instance) {
        this.deviceEgress.noteInstance(code, {
          id: instance,
          platform: params.get("os") || "",
          browser: params.get("browser") || "",
          connect: true
        });
      }
    } catch {}
    // The device-egress layer talks to the socket directly: it only needs
    // readyState, send and close, which a ws object already has.
    const state = this.deviceEgress.attachTunnel(code, ws);
    if (!state) { try { ws.close(4004, "unknown relay"); } catch {} return; }
    this.log("info", "RELAY-TUNNEL", `Relay ${code.slice(0, 4)}… connected over one socket.`);
    try { this.onSeen(code); } catch {}
    ws.on("message", data => {
      this.deviceEgress.markSeen(code);
      try { this.onSeen(code); } catch {}
      let message = null;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (message.type === "result" && message.result && message.result.id) {
        const accepted = this.deviceEgress.complete(code, message.result.id, message.result);
        // The relay keeps an answer until it hears this. A tunnel that dies on
        // the way back used to lose a page the visitor's browser had already
        // drawn: the request then waited out its whole budget and the tab sat
        // on "Loading…" for a page that existed. No ack, no forgetting.
        if (accepted) { try { ws.send(JSON.stringify({ type: "ack", id: message.result.id })); } catch {} }
        return;
      }
      if (message.type === "ping") {
        try { ws.send(JSON.stringify({ type: "pong" })); } catch {}
      }
    });
    ws.on("close", () => {
      this.deviceEgress.detachTunnel(code, ws);
      this.log("info", "RELAY-TUNNEL", `Relay ${code.slice(0, 4)}… socket closed; polling takes over.`);
    });
    ws.on("error", () => {});
    // The relay pings its own socket every 15 s, but a proxy in the middle can
    // still decide a quiet connection is finished. Answering with a ping of our
    // own makes the traffic two-way and regular, which is what keeps the socket
    // — and the job it is carrying — alive through a slow render.
    const keepAlive = setInterval(() => {
      try { ws.send(JSON.stringify({ type: "ping" })); } catch { clearInterval(keepAlive); }
    }, 10_000);
    keepAlive.unref?.();
    ws.on("close", () => clearInterval(keepAlive));
    // The relay knows the job sizes it can take; the server only needs the count.
    try { ws.send(JSON.stringify({ type: "ready" })); } catch {}
  }
}

module.exports = { RelayTunnel, TUNNEL_PATH };
