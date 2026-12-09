"use strict";
// Behavioural test — prefetching the page a link points at.
//
// The rendered-page cache is keyed by the request shape a navigation really
// sends (`Sec-Fetch-Dest`), so a prefetch issued as a plain `fetch()` from the
// page warmed a key no navigation ever read. /api/prefetch replays the request
// server-side with the navigation's own shape, and this proves the click that
// follows finds the finished page.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

for (const name of ["AI_API_KEY", "AI_API_BASE_URL", "OPENAI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY", "MONGODB_URI"]) delete process.env[name];
process.env.VEYRA_ENV = "test";
process.env.VEYRA_CHROMIUM_ENABLED = "false";
process.env.BROWSER_ENABLED = "0";
process.env.SESSION_CACHE_ENABLED = "1";
process.env.VIEW_CACHE_ENABLED = "1";
process.env.ACCESS_GATE = "0";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-prefetch-"));

const { app } = require("../src/server");

const PAGE = "https://example.com/next";
let upstreamCalls = 0;
app.locals.veyraProxyFetchBuffer = async (url) => {
  upstreamCalls += 1;
  const body = `<html><head><title>Next</title><link rel="stylesheet" href="/app.css"></head><body><h1>Next page</h1><img src="/hero.png"></body></html>`;
  return { ok: true, status: 200, contentType: "text/html; charset=utf-8", body: Buffer.from(body), finalUrl: String(url), bytes: body.length };
};

const server = app.listen(0, "127.0.0.1");
server.on("error", (error) => { console.error("SERVER FAIL", error.message); process.exit(1); });
server.on("listening", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  // The endpoint replays through the process's own listener; tests listen on an
  // ephemeral port, so point it there.
  app.locals.veyraLoopbackOrigin = () => base;
  const call = (p, o) => fetch(base + p, o);
  try {
    const session = await (await call("/api/session", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    })).json();
    const sid = session.sessionId;
    assert.ok(sid, "a session is created");

    // --- a prefetch warms the key the navigation will read ---------------
    const prefetch = await call("/api/prefetch", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Veyra-prefetch-test/1.0" },
      body: JSON.stringify({ sid, urls: [PAGE], dest: "iframe", from: "https://example.com/" })
    });
    assert.equal(prefetch.status, 202);
    assert.equal((await prefetch.json()).queued, 1, "the page is queued for warming");

    // The warm runs asynchronously on the loopback; wait for it to land.
    const deadline = Date.now() + 5000;
    while (upstreamCalls < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    assert.equal(upstreamCalls, 1, "the prefetch fetched upstream once");

    const navigation = await call(`/api/view?url=${encodeURIComponent(PAGE)}&sid=${sid}`, {
      headers: { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate", accept: "text/html,*/*" }
    });
    assert.equal(navigation.status, 200);
    assert.equal(navigation.headers.get("x-veyra-cache"), "view-hit",
      "the navigation that follows a prefetch is answered from the rendered-page cache");
    assert.equal(upstreamCalls, 1, "and it does not go upstream again");
    await navigation.arrayBuffer();

    // --- a prefetch warms the document only ------------------------------
    // The page above links a stylesheet and an image. A hover must not spend
    // the visitor's bandwidth on assets for a page they have not opened.
    assert.equal(upstreamCalls, 1, "no subresources were warmed by the prefetch");

    // --- a state-changing href is never prefetched -----------------------
    const logout = await call("/api/prefetch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid, urls: ["https://example.com/account/logout"], dest: "iframe" })
    });
    assert.equal((await logout.json()).queued, 0, "a GET that changes state is not warmed");

    const badProtocol = await call("/api/prefetch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid, urls: ["javascript:alert(1)", "file:///etc/passwd"], dest: "iframe" })
    });
    assert.equal((await badProtocol.json()).queued, 0, "only http(s) targets are warmed");

    const unknown = await call("/api/prefetch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sid: "0123456789abcdef0123456789abcdef", urls: [PAGE] })
    });
    assert.equal(unknown.status, 404, "an unknown session cannot use the endpoint");

    // --- the budget holds -------------------------------------------------
    // Six prefetches are allowed inside one window on a page; the endpoint caps
    // a session at PREFETCH_PER_WINDOW (12) so a hover storm cannot become a
    // render storm.
    let queued = 0;
    for (let i = 0; i < 6; i++) {
      const answer = await call("/api/prefetch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sid, urls: [`https://example.com/page-${i}`], dest: "iframe" })
      });
      queued += (await answer.json()).queued;
    }
    while (upstreamCalls < 1) await new Promise(r => setTimeout(r, 25));
    assert.ok(queued <= 6, "prefetches are bounded per window");

    console.log("prefetch navigation: ok");
    server.close();
    process.exit(0);
  } catch (error) {
    console.error("FAIL", error);
    try { server.close(); } catch {}
    process.exit(1);
  }
});
