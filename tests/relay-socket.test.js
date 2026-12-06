"use strict";

/**
 * The relay's own WebSocket client (relay/veyra-relay.js → MiniSocket).
 *
 * Sockets for a relayed page are dialled by the visitor's machine, and Node has
 * no built-in WebSocket client to do it with, so the relay speaks RFC 6455
 * itself. These checks run against a local `ws` server: handshake, subprotocol,
 * masking, fragmentation, binary frames, ping/pong and close codes.
 */

const assert = require("node:assert/strict");
const http = require("node:http");
const { WebSocketServer } = require("ws");
const { MiniSocket } = require("../relay/veyra-relay");

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(() => resolve()));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const server = http.createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ server, path: "/live", handleProtocols: protocols => (protocols.has("lobby") ? "lobby" : false) });
  const received = [];
  wss.on("connection", (ws, req) => {
    received.push({ origin: req.headers.origin, cookie: req.headers.cookie });
    ws.on("message", (data, binary) => {
      if (binary) ws.send(Buffer.concat([Buffer.from([0xaa]), data]));
      else if (String(data) === "close-me") ws.close(4002, "asked");
      else if (String(data) === "fragment") { ws.send("part-one|", { fin: false }); ws.send("part-two", { fin: true }); }
      else ws.send(`echo:${data}`);
    });
  });
  const port = await listen(server);

  // Handshake, subprotocol, origin and cookies.
  const socket = await MiniSocket.connect(`ws://127.0.0.1:${port}/live`, { origin: "https://game.example.com", cookie: "a=1" }, { protocols: ["lobby", "other"], what: "game.example.com" });
  assert.equal(socket.protocol, "lobby", "the server's chosen subprotocol is reported");
  assert.deepEqual(received[0], { origin: "https://game.example.com", cookie: "a=1" }, "the socket carries the page's origin and cookies");

  // Text and binary round trips, with the relay's masking accepted by the server.
  const messages = [], binaries = [];
  socket.on({ message: text => messages.push(text), binary: buffer => binaries.push(buffer) });
  socket.send("hello");
  socket.sendBinary(Buffer.from([1, 2, 3]));
  await wait(120);
  assert.deepEqual(messages, ["echo:hello"], "text frames reach the server and answers come back");
  assert.deepEqual([...binaries[0]], [0xaa, 1, 2, 3], "binary frames keep their bytes and their type");

  // Fragmented messages are reassembled, not dropped.
  messages.length = 0;
  socket.send("fragment");
  await wait(120);
  assert.deepEqual(messages, ["part-one|part-two"], "a fragmented message arrives whole");

  // A site-initiated close is reported with its code and reason.
  let closedWith = null;
  socket.on({ close: () => { closedWith = socket.closeInfo; } });
  socket.send("close-me");
  await wait(150);
  assert.equal(closedWith?.code, 4002, "the site's close code survives");
  assert.equal(closedWith?.reason, "asked", "the close reason survives");

  // A handshake the site refuses fails loudly instead of hanging.
  await assert.rejects(
    MiniSocket.connect(`ws://127.0.0.1:${port}/nope`, {}, { what: "game.example.com", timeout: 2000 }),
    /refused the connection/,
    "a refused upgrade is an error"
  );

  await close(server);
  console.log("Veyra Relay socket checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
