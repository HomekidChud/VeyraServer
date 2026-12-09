"use strict";

/**
 * Veyra Relay (device egress) — the server half of fetching a refused site
 * from the visitor's own connection. These checks stay offline: they drive the
 * pairing, the long poll, and the answer path directly.
 */

const assert = require("node:assert/strict");
const { DeviceEgress, normalizeRelayCode, relayTargetAllowed, sanitizeResponseHeaders } = require("../src/network/device-egress");

const CODE = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

(async () => {
  assert.equal(normalizeRelayCode(CODE), CODE, "a session-shaped code pairs");
  assert.equal(normalizeRelayCode("short"), "", "a short code is rejected");
  assert.equal(normalizeRelayCode("bad code with spaces"), "", "a code with spaces is rejected");

  assert.equal(relayTargetAllowed("https://example.com/"), true, "public HTTPS is allowed");
  assert.equal(relayTargetAllowed("http://127.0.0.1/"), false, "loopback is refused");
  assert.equal(relayTargetAllowed("http://192.168.1.1/"), false, "a LAN address is refused");
  assert.equal(relayTargetAllowed("http://169.254.169.254/latest/meta-data"), false, "link-local metadata is refused");
  assert.equal(relayTargetAllowed("file:///etc/passwd"), false, "non-HTTP is refused");
  assert.equal(relayTargetAllowed("https://router.local/"), false, "mDNS names are refused");

  const headers = sanitizeResponseHeaders({
    "content-type": "text/html",
    "content-encoding": "gzip",
    "content-length": "999999",
    "bad header": "x",
    "set-cookie": "a=1"
  });
  assert.equal(headers["content-type"], "text/html", "content type survives");
  assert.equal(headers["content-encoding"], undefined, "the proxy owns body encoding");
  assert.equal(headers["content-length"], undefined, "the proxy owns body length");
  assert.equal(headers["bad header"], undefined, "malformed header names are dropped");

  // Pairing lifecycle: a relay is only usable while it keeps polling.
  let now = 1_000;
  const relay = new DeviceEgress({ timeoutMs: 400, staleMs: 5_000, now: () => now });
  assert.equal(relay.connected(CODE), false, "an unknown code is not connected");
  assert.equal(relay.status(CODE).connected, false);

  const poll = relay.poll(CODE, 1_000);
  assert.equal(relay.connected(CODE), true, "polling marks the relay present");
  const waiting = relay.fetch("https://example.com/", { headers: { accept: "text/html" } }, CODE);
  const job = await poll;
  assert.ok(job && job.id, "the relay receives a job");
  assert.equal(job.url, "https://example.com/", "the job carries the target");
  assert.equal(job.headers["accept-encoding"], "identity", "the relay is asked for a decoded body");
  assert.equal(job.headers.host, undefined, "host is left to the relay's own connection");

  relay.complete(CODE, job.id, { status: 200, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("<h1>ok</h1>").toString("base64") });
  const response = await waiting;
  assert.equal(response.status, 200, "the answer becomes a real response");
  assert.equal(response.headers.get("content-type"), "text/html", "upstream headers survive");
  assert.equal(await response.text(), "<h1>ok</h1>", "the body round trips");

  // A refusal from the relay is an error, never a fake success.
  const failing = relay.fetch("https://example.com/refused", {}, CODE);
  const refusedJob = await relay.poll(CODE, 1_000);
  relay.complete(CODE, refusedJob.id, { error: "getaddrinfo ENOTFOUND", errorCode: "DEVICE_RELAY_ERROR" });
  await assert.rejects(failing, error => error.code === "DEVICE_RELAY_ERROR", "relay failures surface as errors");

  // Private targets never reach the relay at all.
  await assert.rejects(
    relay.fetch("http://192.168.0.10/admin", {}, CODE),
    error => error.code === "DEVICE_TARGET_REFUSED",
    "a LAN address is refused before a job is queued"
  );

  // A relay that stops polling stops being trusted.
  now += 6_000;
  assert.equal(relay.connected(CODE), false, "a stale relay is treated as offline");
  await assert.rejects(
    relay.fetch("https://example.com/", {}, CODE),
    error => error.code === "DEVICE_RELAY_OFFLINE",
    "fetching without a live relay fails clearly"
  );

  // Host memory: only after a refusal, and only for a while.
  relay.markHost("sid-1", "krunker.io");
  assert.equal(relay.hostMarked("sid-1", "krunker.io"), true, "a refused host is remembered");
  assert.equal(relay.hostMarked("sid-2", "krunker.io"), false, "host memory is per session");
  now += 31 * 60_000;
  assert.equal(relay.hostMarked("sid-1", "krunker.io"), false, "host memory expires");

  // The relay code names the session it answers for, which is what lets the
  // server decide whether that session's plan includes relay.
  relay.pairSession("session-abc", CODE);
  assert.equal(relay.codeForSession("session-abc"), CODE, "a paired session reports its relay code");
  assert.equal(relay.sessionForCode(CODE), "session-abc", "a paired code resolves back to its session");
  const unpaired = "ffffffffffffffffffffffffffffffff";
  assert.equal(relay.sessionForCode(unpaired), unpaired, "an unpaired code is its own session id");


  // Duplicate requests are one job, not three: a page that repeats a script tag
  // or retries a chunk should not make the visitor's machine fetch it again.
  let clock = 5_000;
  const dedupe = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const firstPoll = dedupe.poll("dupdupdupdupdupdup", 1_000);
  const a = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const b = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const c = dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  const jobA = await firstPoll;
  assert.ok(jobA && jobA.id, "the first duplicate gets a job");
  assert.equal(dedupe.status("dupdupdupdupdupdup").queued, 0, "the duplicates share it instead of queueing");
  dedupe.complete("dupdupdupdupdupdup", jobA.id, {
    status: 200, headers: { "content-type": "application/javascript", "cache-control": "public, max-age=120" },
    bodyB64: Buffer.from("console.log(1)").toString("base64")
  });
  const bodies = await Promise.all((await Promise.all([a, b, c])).map(response => response.text()));
  assert.deepEqual(bodies, ["console.log(1)", "console.log(1)", "console.log(1)"], "every caller gets the answer");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.coalesced, 2, "the extra callers were coalesced");

  // The same GET again is served from the relay cache, so a reload costs the
  // visitor's connection nothing.
  const cached = await dedupe.fetch("https://example.com/app.js", {}, "dupdupdupdupdupdup");
  assert.equal(await cached.text(), "console.log(1)", "the cached body is intact");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.reused, 1, "the repeat was reused");
  assert.equal(dedupe.status("dupdupdupdupdupdup").metrics.jobs, 1, "no second relay job was made");
  assert.equal(await dedupe.poll("dupdupdupdupdupdup", 1_000), null, "nothing was queued for the repeat");

  // A different session never sees that entry.
  const other = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const otherPoll = other.poll("othersession1234567", 1_000);
  const otherFetch = other.fetch("https://example.com/app.js", {}, "othersession1234567");
  const otherJob = await otherPoll;
  assert.ok(otherJob, "another session fetches the file itself");
  other.complete("othersession1234567", otherJob.id, {
    status: 200, headers: { "content-type": "application/javascript" }, bodyB64: Buffer.from("x").toString("base64")
  });
  assert.equal(await (await otherFetch).text(), "x", "the second session gets its own answer");

  // no-store is respected, and so is an expired entry.
  const privateRelay = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const p1 = privateRelay.poll("privatesession12345", 1_000);
  const f1 = privateRelay.fetch("https://example.com/secret.json", {}, "privatesession12345");
  const j1 = await p1;
  privateRelay.complete("privatesession12345", j1.id, {
    status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await f1;
  assert.equal(privateRelay.status("privatesession12345").cachedResponses, 0, "no-store answers are not kept");
  const p2 = privateRelay.poll("privatesession12345", 1_000);
  const f2 = privateRelay.fetch("https://example.com/secret.json", {}, "privatesession12345");
  const j2 = await p2;
  assert.ok(j2, "a no-store URL is fetched again");
  privateRelay.complete("privatesession12345", j2.id, {
    status: 200, headers: { "content-type": "application/json" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await f2;

  // A cached miss does not hammer the relay on every retry.
  const missing = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  const m1 = missing.poll("missingsession12345", 1_000);
  const mf1 = missing.fetch("https://example.com/31805.js", {}, "missingsession12345");
  const mj1 = await m1;
  missing.complete("missingsession12345", mj1.id, {
    status: 404, headers: { "content-type": "text/html" }, bodyB64: Buffer.from("not found").toString("base64")
  });
  assert.equal((await mf1).status, 404, "the miss is passed through");
  const again = await missing.fetch("https://example.com/31805.js", {}, "missingsession12345");
  assert.equal(again.status, 404, "a repeated miss is answered from memory");
  assert.equal(missing.status("missingsession12345").metrics.jobs, 1, "a repeated miss makes no new job");
  clock += 31_000;
  const m2 = missing.poll("missingsession12345", 1_000);
  assert.ok(m2, "after the short window the miss is tried again");

  // A relay code carrying two live sessions is shared between people, so
  // nothing may be reused through it — not even a plain GET that repeats.
  const shared = new DeviceEgress({ timeoutMs: 2_000, staleMs: 60_000, now: () => clock });
  shared.pairSession("alicesession1234", "sharedrelay123456");
  shared.pairSession("bobsession123456", "sharedrelay123456");
  assert.equal(shared.codeShared("sharedrelay123456"), true, "two sessions mean a shared relay");
  assert.equal(shared.codeShared("sharedrelay123456", sid => sid === "alicesession1234"), false, "one live session is not shared");
  const s1 = shared.poll("sharedrelay123456", 1_000);
  const sf1 = shared.fetch("https://example.com/shared.json", {}, "sharedrelay123456");
  const sj1 = await s1;
  shared.complete("sharedrelay123456", sj1.id, {
    status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=300" }, bodyB64: Buffer.from("{}").toString("base64")
  });
  await sf1;
  assert.equal(shared.status("sharedrelay123456").cachedResponses, 0, "a shared relay keeps no responses");
  const s2 = shared.poll("sharedrelay123456", 1_000);
  const sf2 = shared.fetch("https://example.com/shared.json", {}, "sharedrelay123456");
  assert.ok(await s2, "a shared relay fetches the same URL again");
  shared.complete("sharedrelay123456", sj1.id, { status: 200, headers: {}, bodyB64: "" });
  await sf2.catch(() => {});
  assert.equal(shared.status("sharedrelay123456").metrics.reused, 0, "no reuse while shared");

  // Bindings for sessions that are gone are pruned, so an ended session does
  // not look like a second person forever.
  shared.pruneSessions(sid => sid === "alicesession1234");
  assert.equal(shared.codeShared("sharedrelay123456"), false, "a stale binding no longer counts");

  // ---- WebSockets -------------------------------------------------------
  // A socket cannot be a request: after the handshake the relay and the server
  // exchange frames for as long as the page keeps it open.
  {
    let wsClock = 5_000;
    const ws = new DeviceEgress({ timeoutMs: 2_000, staleMs: 30_000, now: () => wsClock });
    const wsCode = "wssocketcode1234567890abcd";
    const firstPoll = ws.poll(wsCode, 1_000);
    assert.equal(ws.connected(wsCode), true);

    const frames = [];
    const opened = ws.openWebSocket(wsCode, {
      url: "wss://game.example.com/live",
      headers: { cookie: "session=abc", origin: "https://game.example.com", host: "evil" },
      protocols: ["lobby"]
    }, {
      onmessage: (data) => frames.push(String(data)),
      onclose: (code) => frames.push(`close:${code}`)
    });

    const openJob = await firstPoll;
    assert.equal(openJob.kind, "ws-open", "the relay is asked to dial the socket");
    assert.equal(openJob.url, "wss://game.example.com/live");
    assert.deepEqual(openJob.protocols, ["lobby"], "subprotocols travel with the job");
    assert.equal(openJob.headers.cookie, "session=abc", "cookies are carried to the socket");
    assert.equal(openJob.headers.host, undefined, "host is left to the relay's own connection");

    ws.complete(wsCode, openJob.id, { kind: "ws-open", protocol: "lobby" });
    const handle = await opened;
    assert.equal(handle.protocol, "lobby", "the negotiated subprotocol comes back");

    // Frames from the site reach the page in order, including a batched burst.
    ws.complete(wsCode, openJob.id, { kind: "ws-frame", text: "hello" });
    ws.complete(wsCode, openJob.id, { kind: "ws-frames", frames: [{ text: "a" }, { text: "b" }] });
    assert.deepEqual(frames, ["hello", "a", "b"], "frames arrive in order");

    // Frames the page sends go out as channel jobs, not as awaited requests.
    handle.send("ping", false);
    const sent = await ws.poll(wsCode, 1_000);
    assert.equal(sent.kind, "ws-send", "an outgoing frame is its own job");
    assert.equal(sent.id, openJob.id, "it is addressed to the same channel");
    assert.equal(sent.text, "ping");

    const binary = Buffer.from([1, 2, 3]);
    handle.send(binary, true);
    const sentBinary = await ws.poll(wsCode, 1_000);
    assert.equal(sentBinary.dataB64, binary.toString("base64"), "binary frames survive");

    ws.complete(wsCode, openJob.id, { kind: "ws-close", closeCode: 1001, reason: "bye" });
    assert.deepEqual(frames.at(-1), "close:1001", "a site close reaches the page");
    assert.equal(ws.streams.size, 0, "a closed channel is forgotten");
    assert.equal(handle.send("late"), false, "a closed channel refuses sends");

    // A socket the relay cannot open is an error, not a silent dead page.
    const secondPoll = ws.poll(wsCode, 1_000);
    const refused = ws.openWebSocket(wsCode, { url: "wss://blocked.example.com/" }, {});
    const refusedJob = await secondPoll;
    ws.complete(wsCode, refusedJob.id, { kind: "ws-error", error: "Cloudflare refused the upgrade" });
    await assert.rejects(refused, error => error.code === "DEVICE_WS_ERROR");

    // Offline relays never get asked to dial anything.
    await assert.rejects(
      ws.openWebSocket("nosuchrelaycode123456789", { url: "wss://game.example.com/" }, {}),
      error => error.code === "DEVICE_RELAY_OFFLINE"
    );
    await assert.rejects(
      ws.openWebSocket(wsCode, { url: "ws://192.168.1.9:81/" }, {}),
      error => error.code === "DEVICE_TARGET_REFUSED",
      "a LAN socket is refused"
    );

    // A relay that stops answering closes its channels instead of leaving them.
    const closed = [];
    const p3 = ws.poll(wsCode, 1_000);
    const live = ws.openWebSocket(wsCode, { url: "wss://game.example.com/live" }, { onclose: (code) => closed.push(code) });
    const liveJob = await p3;
    ws.complete(wsCode, liveJob.id, { kind: "ws-open" });
    await live;
    wsClock += 120_000;
    ws.sweep();
    assert.deepEqual(closed, [1001], "an abandoned socket is closed");
    assert.equal(ws.streams.size, 0);
  }

  // ---- event streams ----------------------------------------------------
  // A reply that is typed out arrives as a stream; buffering it would leave the
  // page blank until the answer finished.
  {
    const live = new DeviceEgress({ timeoutMs: 2_000, staleMs: 30_000, now: () => 1_000 });
    const liveCode = "livestreamcode1234567890ab";
    const firstPoll = live.poll(liveCode, 1_000);
    const streaming = live.fetch("https://chat.example.com/completions", {
      method: "POST",
      headers: { accept: "text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ q: "hello" })
    }, liveCode);

    const streamJob = await firstPoll;
    assert.equal(streamJob.kind, "stream-open", "an event stream is opened, not buffered");
    assert.equal(streamJob.method, "POST", "the method is carried");
    assert.equal(streamJob.url, "https://chat.example.com/completions");
    assert.equal(Buffer.from(streamJob.body, "base64").toString("utf8"), JSON.stringify({ q: "hello" }), "the POST body travels");

    live.complete(liveCode, streamJob.id, {
      kind: "stream-open", status: 200, statusText: "OK",
      headers: { "content-type": "text/event-stream", "content-length": "999" }
    });
    const response = await streaming;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(response.headers.get("content-length"), null, "length is not carried on a stream");

    const chunks = [];
    const reading = (async () => {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return Buffer.concat(chunks).toString("utf8");
        chunks.push(Buffer.from(value));
      }
    })();

    live.complete(liveCode, streamJob.id, { kind: "stream-chunk", dataB64: Buffer.from("data: one\n\n").toString("base64") });
    live.complete(liveCode, streamJob.id, { kind: "stream-chunk", dataB64: Buffer.from("data: two\n\n").toString("base64") });
    live.complete(liveCode, streamJob.id, { kind: "stream-end" });
    assert.equal(await reading, "data: one\n\ndata: two\n\n", "chunks reach the page as they arrive");
    assert.equal(live.streams.size, 0, "a finished stream is forgotten");

    // A stream that fails after it opened ends the body rather than looking
    // like a complete, short answer.
    const failingPoll = live.poll(liveCode, 1_000);
    const failing = live.fetch("https://chat.example.com/other", { headers: { accept: "text/event-stream" } }, liveCode);
    const failJob = await failingPoll;
    live.complete(liveCode, failJob.id, { kind: "stream-open", status: 200, headers: { "content-type": "text/event-stream" } });
    const failResponse = await failing;
    live.complete(liveCode, failJob.id, { kind: "stream-error", error: "upstream reset" });
    await assert.rejects(failResponse.body.getReader().read(), /upstream reset/, "a broken stream is an error, not an empty answer");

    // A stream that cannot be opened fails the request.
    const badPoll = live.poll(liveCode, 1_000);
    const bad = live.fetch("https://chat.example.com/nope", { headers: { accept: "text/event-stream" } }, liveCode);
    const badJob = await badPoll;
    live.complete(liveCode, badJob.id, { kind: "stream-error", error: "refused" });
    await assert.rejects(bad, error => error.code === "DEVICE_RELAY_ERROR");
  }

  console.log("VeyraServer device egress checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });

// A tunnel that blinks while a page is rendering must not take the job with it.
// The relay previously received a render, lost its socket, and the tab waited
// out the whole timeout for a page the visitor's browser had already drawn.
(async () => {
  const relay = new DeviceEgress({ timeoutMs: 5000 });
  const code = "AbCdEfGhIjKlMnOp";
  const sent = [];
  const socket = {
    readyState: 1,
    send(payload) { sent.push(JSON.parse(payload)); },
    close() { this.readyState = 3; }
  };
  const state = relay.attachTunnel(code, socket);
  assert.ok(state, "a tunnel attaches");
  const job = { id: "job-1", kind: "render", url: "https://www.google.com/search?q=x", timeoutMs: 5000 };
  const answer = relay.dispatch(state, job).catch(error => error);
  assert.equal(sent.length, 1, "the job went out over the socket");
  relay.detachTunnel(code, socket);
  assert.equal(state.queue.length, 1, "the carried job is back in the queue");
  assert.equal(state.queue[0].job.id, "job-1", "and it is the same job, first in line");
  assert.equal(job.via, "poll", "it will be handed to a poller next time");
  relay.complete(code, "job-1", { id: "job-1", status: 200, body: "ok" });
  const result = await answer;
  assert.ok(result && (result.id === "job-1" || result.status === 200 || result.body === "ok"), "the re-queued job still answers its caller");
})();
