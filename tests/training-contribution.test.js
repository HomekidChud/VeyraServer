"use strict";
// The training prompt is opt-in. This checks the server half: nothing is
// accepted without the session's own secret, nothing without an explicit yes,
// and what comes back is trimmed to the public fields the search page showed.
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
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-training-"));

const { app } = require("../src/server");

const server = app.listen(0, "127.0.0.1");
server.on("error", error => { console.error("SERVER FAIL", error.message); process.exit(1); });
server.on("listening", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(created.status, 201, "a guest can open a session");
    const session = await created.json();
    const sid = session.sessionId || session.id;
    const secret = session.sessionSecret || session.secret;
    assert.ok(sid && secret, "the session hands back its id and secret");

    const post = (body, headers = {}) => fetch(`${base}/api/neural/contribute?sid=${sid}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    });

    const anon = await post({ consent: true, query: "weather in cardiff", items: [{ url: "https://www.metoffice.gov.uk/weather/cardiff", title: "Cardiff weather" }] });
    assert.equal(anon.status, 403, "another visitor cannot contribute to this session");

    const noConsent = await post({ consent: false, query: "weather in cardiff", items: [{ url: "https://www.metoffice.gov.uk/weather/cardiff", title: "Cardiff weather" }] }, { "x-veyra-session-secret": secret });
    assert.equal(noConsent.status, 400, "no yes means no contribution");

    const empty = await post({ consent: true, query: "", items: [] }, { "x-veyra-session-secret": secret });
    assert.equal(empty.status, 400, "a contribution needs a query and a result");

    const accepted = await post({
      consent: true,
      query: "  weather in cardiff  ",
      items: [
        { url: "https://www.metoffice.gov.uk/weather/cardiff", title: "Cardiff weather", snippet: "Seven day forecast" },
        { url: "not a url", title: "Broken" },
        { url: "https://www.bbc.co.uk/weather/2653822", title: "", snippet: "No title" }
      ]
    }, { "x-veyra-session-secret": secret });
    assert.equal(accepted.status, 200, "an opted-in visitor can contribute");
    const answer = await accepted.json();
    assert.equal(answer.ok, true);
    assert.equal(answer.accepted, 1, "only complete public rows are kept");

    console.log("training-contribution ok");
    server.close(() => process.exit(0));
  } catch (error) {
    console.error(error);
    server.close(() => process.exit(1));
  }
});
