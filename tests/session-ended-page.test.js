"use strict";
// A tab whose session is gone must never be left showing JSON. When a frame
// navigates to /api/view with a session the server has deleted, the document it
// gets has to be a page a person can read — and it has to tell the client the
// session is over, or the browser keeps a dead session and a broken tab.
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

for (const name of ["MONGODB_URI", "AI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY"]) delete process.env[name];
process.env.VEYRA_TEST_MODE = "1";
process.env.VEYRA_ENV = "test";
process.env.VEYRA_CHROMIUM_ENABLED = "false";
process.env.BROWSER_ENABLED = "0";
process.env.ACCESS_GATE = "0";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-session-ended-"));

const { app } = require("../src/server");

const server = app.listen(0, "127.0.0.1");
server.on("error", error => { console.error("SERVER FAIL", error.message); process.exit(1); });
server.on("listening", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const gone = "0123456789abcdef0123456789abcdef";
  try {
    // A frame navigation: this is the request the browser makes for the tab.
    const frame = await fetch(`${base}/api/view?url=${encodeURIComponent("https://www.google.com/search?q=weather+cardiff")}&sid=${gone}`, {
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "sec-fetch-dest": "iframe",
        "sec-fetch-mode": "navigate"
      }
    });
    assert.equal(frame.status, 404, "a deleted session is a 404");
    assert.match(frame.headers.get("content-type") || "", /text\/html/, "the tab gets a document, not JSON");
    const html = await frame.text();
    assert.match(html, /This session ended/, "the page says the session ended");
    assert.match(html, /Start a new session/, "the page offers a way forward");
    assert.match(html, /veyra:session-expired/, "the page tells the client to drop the dead session");
    assert.doesNotMatch(html, /^\s*\{/, "no JSON leaked into the frame");

    // A script asking the same question still gets the answer it can parse.
    const api = await fetch(`${base}/api/view?url=${encodeURIComponent("https://www.google.com/search?q=weather+cardiff")}&sid=${gone}`, {
      headers: { accept: "application/json" }
    });
    assert.equal(api.status, 404);
    const body = await api.json();
    assert.equal(body.code, "SESSION_NOT_FOUND", "API callers keep the coded error");

    console.log("session-ended-page: a deleted session renders a page, not JSON");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
