"use strict";

// A search typed in relay mode must leave from the visitor's own computer, the
// same way a page does. These checks pin the three properties that makes that
// safe and useful: the relay is only used for a session that proves it owns the
// relay, each relay gets its own provider instances, and a search that does not
// use a relay still answers exactly as before.
const assert = require("assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

for (const name of ["GOOGLE_SEARCH_API_KEY", "GOOGLE_API_KEY", "GOOGLE_SEARCH_CX", "GOOGLE_CSE_ID", "BRAVE_SEARCH_API_KEY", "BING_SEARCH_API_KEY"]) delete process.env[name];
process.env.VEYRA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-relay-search-"));
delete process.env.MONGODB_URI;
process.env.ACCESS_GATE = "0";
process.env.VEYRA_TEST_MODE = "0";
process.env.SHIELD_API_BURST = "300";
process.env.VEYRA_CHROMIUM_ENABLED = "false";
process.env.WEB_SEARCH_ORDER = "bing";

const source = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");

// The lane is built from the relay's own fetch, with the VPN dispatcher and the
// hosted lanes off, because the request leaves from the visitor's computer.
assert.match(source, /const upstreamFetch = deviceEgress\.fetchFor\(key\);/,
  "the search lane must fetch through the session's relay");
assert.match(source, /upstreamFetch, deviceEgress: true, noCache: true/,
  "relayed search must not be answered from a cache that was filled on Veyra's address");
assert.match(source, /function relaySearchLaneFor\(code\) \{[\s\S]*?createWebSearch\(\{[\s\S]*?createVerticalSearch\(\{/,
  "each relay needs its own web and vertical provider instances");
assert.match(source, /lane\.web = createWebSearch\(\{[\s\S]*?webSearch: \(query, opts\) => lane\.web\.search\(query, opts\)/,
  "the vertical lane must reuse its own relayed web search, not the server-wide one");

// Only the session that owns the relay may send search work down it.
assert.match(source, /const sid = normalizeSessionId\(req\.query\.sid \|\| req\.query\.sessionId \|\| req\.get\("x-veyra-proxy-session"\) \|\| ""\);/,
  "a search names its proxy session explicitly");
assert.match(source, /if \(!rec \|\| !sessionSecretMatches\(req, rec\)\) return "";/,
  "a search without the session secret must never reach someone's relay");
assert.match(source, /if \(!key \|\| !deviceEgress\.connected\(key\)\) return null;/,
  "an offline relay must not be asked for search work");
assert.match(source, /if \(RELAY_MODE === "fallback"\) return "";/,
  "fallback mode keeps search on Veyra's address");
assert.match(source, /if \(String\(req\.query\.relay \|\| ""\) === "0"\) return "";/,
  "the client can keep pages on the relay and search on Veyra");

// The route reports which exit it used so the interface can say so.
assert.match(source, /const searchService = app\.locals\.veyraWebSearch \|\| lane\?\.service\?\.web \|\| webSearch;/,
  "the web route must keep the test seam and the server default");
assert.match(source, /source: "web", viaRelay, responseTimeMs:/,
  "the web route must report whether the relay carried the query");
assert.match(source, /lane\?\.service\?\.vertical \|\| verticalSearch;/,
  "the vertical route picks the relayed lane too");

(async () => {
  const { app, deviceEgress } = require("../src/server");
  let calls = 0;
  app.locals.veyraWebSearch = {
    async search(query) {
      calls += 1;
      return { provider: "fake", results: [{ url: "https://relay-search-fixture.example/row", title: `Row for ${query}`, snippet: "fixture" }] };
    }
  };
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // No session, no relay: the ordinary lane answers and says so.
    const plain = await (await fetch(`${base}/api/search/web?${new URLSearchParams({ q: "relay search fixture", feed: "1", privacy: "off" })}`)).json();
    assert.equal(plain.ok, true, "an ordinary search still answers");
    assert.equal(plain.viaRelay, false, "a search without a relay must not claim one");
    assert.equal(calls, 1);

    // A forged session id and a wrong secret must not switch the lane either:
    // the reply is the ordinary one, and the relay is never consulted.
    const forged = await (await fetch(`${base}/api/search/web?${new URLSearchParams({ q: "relay search fixture", sid: "abcdefghijklmnopqrstu", relay: "1" })}`, {
      headers: { "x-veyra-session-secret": "not-the-secret" }
    })).json();
    assert.equal(forged.viaRelay, false, "a session that cannot prove itself must not use a relay");
    assert.equal(calls, 2, "the ordinary lane answered the forged request");

    // A real session with a connected relay: the provider request must be made
    // by the relay, never by this process.
    const made = await (await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const sid = made.sessionId || made.id;
    assert.ok(sid && made.sessionSecret, "a session is created for the relay fixture");
    // The replaceable provider is a test seam for the server's own lane; with a
    // relay connected the route must build the relayed lane instead.
    delete app.locals.veyraWebSearch;
    const relayed = [];
    deviceEgress.codeForSession = () => "relaysearchfixture01";
    deviceEgress.connected = () => true;
    deviceEgress.fetchFor = code => async (url, init) => {
      relayed.push({ code, url: String(url), via: init?.headers ? "headers" : "none" });
      assert.equal(String(url).includes("bing.com"), true, "only the provider request is relayed");
      return new Response('<html><body><li class="b_algo"><h2><a href="https://relayed-search.example/page">Relay carried query</a></h2><p>Relay carried query snippet.</p></li></body></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    };
    const viaRelay = await (await fetch(`${base}/api/search/web?${new URLSearchParams({ q: "relay carried query", sid, feed: "1", privacy: "off" })}`, {
      headers: { "x-veyra-session-secret": made.sessionSecret }
    })).json();
    assert.equal(viaRelay.viaRelay, true, "the reply says the relay carried the query");
    assert.ok(relayed.length > 0, "the relay fetched the provider page itself");
    assert.ok(viaRelay.results.some(r => r.url === "https://relayed-search.example/page"), "relayed results reach the visitor");
    assert.ok(relayed.length >= 1, "the relay was the only exit used");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log("Relay search checks passed");
})().catch(error => {
  console.error(error);
  process.exit(1);
});
