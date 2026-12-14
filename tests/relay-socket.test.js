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
const net = require("node:net");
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

  // Frames handed straight to the parser, so the exact bytes a site sends can
  // be tested without a server that would refuse to emit them.
  const frame = (opcode, payload, fin = true) => {
    const body = Buffer.from(payload);
    const first = (fin ? 0x80 : 0) | opcode;
    let header;
    if (body.length < 126) header = Buffer.from([first, body.length]);
    else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = first; header[1] = 126; header.writeUInt16BE(body.length, 2); }
    else { header = Buffer.alloc(10); header[0] = first; header[1] = 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
    return Buffer.concat([header, body]);
  };
  const parser = () => {
    const ws = Object.create(MiniSocket.prototype);
    ws.buffer = Buffer.alloc(0); ws.handlers = []; ws.partial = null; ws.partialBinary = null; ws.closed = false; ws.socket = { write() {} };
    return ws;
  };

  // A multi-byte character split across two frames must survive as one
  // character: decoding each frame separately is how a fragmented message
  // arrived with replacement characters in the middle of it.
  {
    const ws = parser();
    const texts = [];
    ws.on({ message: text => texts.push(text) });
    const bytes = Buffer.from("café", "utf8");
    ws.buffer = Buffer.concat([frame(1, bytes.subarray(0, 4), false), frame(0, bytes.subarray(4), true)]);
    ws.drain();
    assert.deepEqual(texts, ["café"], "a character split across fragments is decoded once, whole");
  }

  // A fragmented binary message is a binary message. Its continuations carry no
  // type of their own, so the parser has to remember what the first frame said.
  {
    const ws = parser();
    const texts = [], binaries = [];
    ws.on({ message: text => texts.push(text), binary: buffer => binaries.push(buffer) });
    ws.buffer = Buffer.concat([frame(2, [1, 2], false), frame(0, [3, 4], true)]);
    ws.drain();
    assert.deepEqual(texts, [], "a fragmented binary message is not reported as text");
    assert.deepEqual([...binaries[0]], [1, 2, 3, 4], "a fragmented binary message arrives whole");
  }

  // A 101 that does not echo the key is not this site's handshake.
  {
    const impostor = net.createServer(sock => {
      sock.once("data", () => sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"));
    });
    const port2 = await new Promise(resolve => impostor.listen(0, "127.0.0.1", () => resolve(impostor.address().port)));
    await assert.rejects(
      MiniSocket.connect(`ws://127.0.0.1:${port2}/x`, {}, { what: "the site", timeout: 2000 }),
      /handshake incorrectly/,
      "a handshake without the accept hash is refused"
    );
    await new Promise(resolve => impostor.close(resolve));
  }

  await close(server);
  console.log("Veyra Relay socket checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
