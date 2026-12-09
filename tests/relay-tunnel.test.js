// The tunnel is the point of this file: one socket carries jobs down and
// answers up, so a request costs no poll round trip, and closing the socket
// drops straight back to polling without losing the pairing.
const assert = require("node:assert");
const http = require("node:http");
const { WebSocket } = require("ws");
const { DeviceEgress } = require("../src/network/device-egress");
const { RelayTunnel } = require("../src/network/relay-tunnel");

const CODE = "tunneltest123456";

(async () => {
  const deviceEgress = new DeviceEgress({ timeoutMs: 5_000, staleMs: 60_000 });
  const tunnel = new RelayTunnel({ deviceEgress, authorize: async () => ({ ok: true, code: CODE }) });
  const server = http.createServer((req, res) => res.end("ok"));
  assert.ok(tunnel.attach(server), "the tunnel attaches when ws is available");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/device-relay?code=${CODE}`, { headers: { "x-veyra-relay-secret": "s".repeat(32) } });
  const jobs = [];
  const acks = [];
  socket.on("message", data => {
    const message = JSON.parse(String(data));
    if (message.type === "job") jobs.push(message.job);
    if (message.type === "ack") acks.push(message.id);
  });
  await new Promise((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });

  const answer = deviceEgress.fetch("https://example.com/tunnel.html", {}, CODE);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(jobs.length, 1, "the job arrives on the socket, not on a poll");
  assert.equal(jobs[0].url, "https://example.com/tunnel.html");
  socket.send(JSON.stringify({
    type: "result",
    result: { id: jobs[0].id, status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<h1>tunnelled</h1>").toString("base64") }
  }));
  const response = await answer;
  assert.equal(await response.text(), "<h1>tunnelled</h1>", "the answer comes back over the same socket");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(acks, [jobs[0].id], "the server acknowledges an answer, so a relay knows it can let go of it");
  assert.equal(deviceEgress.status(CODE).tunnel, true, "status reports the tunnel");

  // Polling still works the moment the socket goes away.
  socket.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(deviceEgress.status(CODE).tunnel, false, "closing the socket detaches the tunnel");
  const polled = deviceEgress.poll(CODE, 2_000);
  const viaPoll = deviceEgress.fetch("https://example.com/polled.html", {}, CODE);
  const job = await polled;
  assert.ok(job, "the relay can still poll after the tunnel closes");
  deviceEgress.complete(CODE, job.id, { status: 200, headers: {}, bodyB64: Buffer.from("polled").toString("base64") });
  assert.equal(await (await viaPoll).text(), "polled");

  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  console.log("relay-tunnel: jobs and answers share one socket, polling still works");
})().catch(error => { console.error(error); process.exitCode = 1; });
