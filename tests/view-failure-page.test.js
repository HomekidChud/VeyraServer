"use strict";
/**
 * Regression — a proxy view that fails at the network layer used to answer a
 * frame navigation with JSON, so the tab sat on a blank white document and the
 * only explanation was a soft "site options" toast. A browser names the
 * failure; now the proxy does too: the navigation gets a coded HTML page, the
 * code (DNS_FAILURE, TLS_FAILURE, TIMEOUT, SITE_UNREACHABLE, …) is in the
 * document and on X-Veyra-Error-Code, and the page reports it to the parent so
 * Veyra renders its own error screen.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");

for (const name of ["AI_API_KEY", "AI_API_BASE_URL", "OPENAI_API_KEY", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY", "GOOGLE_SEARCH_API_KEY", "MONGODB_URI"]) delete process.env[name];
process.env.VEYRA_CHROMIUM_ENABLED = "false";

const serverSource = fs.readFileSync(require.resolve("../src/server"), "utf8");
const { app } = require("../src/server");

assert.match(serverSource, /function networkFailureClass\(code\)/, "network failures must be classified once");
assert.match(serverSource, /ENOTFOUND\|EAI_AGAIN\|DNS[\s\S]{0,120}DNS_FAILURE/, "a failed lookup is a DNS failure");
assert.match(serverSource, /CERT\|TLS\|SSL[\s\S]{0,120}TLS_FAILURE/, "a bad certificate is a TLS failure");
assert.match(serverSource, /ECONNREFUSED\|EHOSTUNREACH[\s\S]{0,120}SITE_UNREACHABLE/, "a refused connection is an unreachable site");
assert.match(serverSource, /wantsHtmlDocument\(req\)\) return sendViewFailurePage/, "a failed navigation gets the coded page, API callers keep JSON");

(async () => {
  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const started = await fetch(`${base}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.ok(started.status === 200 || started.status === 201, `session create: ${started.status}`);
    const { sessionId } = await started.json();

    // 1. A frame navigation gets a coded page, not bare JSON.
    const host = "no-such-host-4f2ab.test";
    const r = await fetch(`${base}/api/view?url=${encodeURIComponent(`https://${host}/`)}&sid=${sessionId}`, {
      headers: { Accept: "text/html,application/xhtml+xml", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate" }
    });
    const body = await r.text();
    assert.equal(r.status, 502);
    assert.match(r.headers.get("content-type") || "", /text\/html/, "a navigation must not receive JSON");
    assert.equal(r.headers.get("x-veyra-error-code"), "DNS_FAILURE", "the failure is classified on the response");
    assert.match(body, /data-veyra-code="DNS_FAILURE"/, "the page names the code");
    assert.match(body, /veyra:proxy-status/, "the page tells the app what happened");
    assert.match(body, /DNS_FAILURE/, "the payload carries the code");
    assert.match(body, /<h1>/, "the page is never blank");

    // 2. An API caller still gets the JSON contract.
    const api = await fetch(`${base}/api/view?url=${encodeURIComponent(`https://${host}/`)}&sid=${sessionId}`, {
      headers: { Accept: "application/json" }
    });
    assert.equal(api.status, 502);
    assert.match(api.headers.get("content-type") || "", /json/);
    const json = await api.json();
    assert.equal(json.code, "PROXY_VIEW_ERROR");
    assert.equal(json.upstreamCode, "ENOTFOUND");

    // 3. A page opened without a usable target gets a coded page, not raw JSON.
    const lost = await fetch(`${base}/api/view`, {
      headers: { Accept: "text/html,application/xhtml+xml", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate" }
    });
    const lostBody = await lost.text();
    assert.equal(lost.status, 400, "a lost target is the caller's mistake, not a site failure");
    assert.match(lost.headers.get("content-type") || "", /text\/html/, "a navigation must not receive JSON");
    assert.match(lostBody, /INVALID_URL/, "the page names the reason");
    assert.match(lostBody, /<h1>/, "the page is never blank");

    // 4. The JSON contract is unchanged for callers that ask for it.
    const lostJson = await fetch(`${base}/api/view`, { headers: { Accept: "application/json" } });
    assert.equal(lostJson.status, 400);
    assert.match(lostJson.headers.get("content-type") || "", /json/);
    assert.equal((await lostJson.json()).code, "INVALID_URL");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log("view-failure-page: ok");
})().catch((e) => { console.error(e); process.exit(1); });
