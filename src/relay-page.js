"use strict";

/**
 * Veyra Relay — pairing link handoff.
 *
 * The relay prints a link like `<server>/relay#code=<CODE>&secret=<SECRET>`
 * once it is running. The fragment never reaches this server, so this page
 * cannot redirect on the server side: it reads the fragment in the browser and
 * hands the pairing to the Veyra app instead of printing commands.
 *
 * The app opens with `#relay=<code>&secret=<secret>`, adopts that identity for
 * the new browsing session, and sends its traffic through the relay that is
 * already running. Nothing here contacts the network; the only navigation is
 * to the app on the same device.
 */

const RELAY_SCRIPT_URL = "https://raw.githubusercontent.com/HomekidChud/VeyraServer/main/relay/veyra-relay.js";
const DEFAULT_APP_URL = "https://homekidchud.github.io/VeyraBrowser/web/";

function relayJoinPage({ appUrl = DEFAULT_APP_URL } = {}) {
  const target = String(appUrl || DEFAULT_APP_URL);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<meta name="robots" content="noindex" />
<title>Opening Veyra…</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f110f;
    --surface: #161917;
    --border: #2b312c;
    --text: #e8eae3;
    --muted: #a2aaa2;
    --accent: #63d3a6;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px;
    background: var(--bg);
    color: var(--text);
    font: 15px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  main {
    width: min(440px, 100%);
    padding: 28px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface);
  }
  h1 { font-size: 18px; letter-spacing: -0.01em; margin-bottom: 8px; }
  p { color: var(--muted); }
  .bar {
    height: 4px;
    margin: 18px 0 0;
    border-radius: 999px;
    background: var(--border);
    overflow: hidden;
  }
  .bar span {
    display: block;
    width: 40%;
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
    animation: slide 1.1s ease-in-out infinite;
  }
  @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(260%); } }
  a { color: var(--accent); }
  .hidden { display: none; }
  .actions { margin-top: 18px; }
  .actions a {
    display: inline-block;
    padding: 10px 16px;
    border-radius: 10px;
    background: var(--accent);
    color: #07130d;
    font-weight: 600;
    text-decoration: none;
  }
</style>
</head>
<body>
<main>
  <h1 id="title">Opening Veyra…</h1>
  <p id="lede">Handing this pairing to the Veyra app.</p>
  <div class="bar" id="bar"><span></span></div>
  <div class="actions hidden" id="actions"><a id="manual" href="${target}">Open Veyra</a></div>
</main>
<script>
(function () {
  var APP = ${JSON.stringify(target)};
  var hash = String(location.hash || "").replace(/^#/, "");
  var code = "", secret = "";
  hash.split("&").forEach(function (part) {
    var eq = part.indexOf("=");
    var key = eq < 0 ? part : part.slice(0, eq);
    if (key !== "code" && key !== "c" && key !== "secret" && key !== "s") return;
    var value = "";
    try { value = decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1)); } catch (e) { value = ""; }
    if (key === "secret" || key === "s") secret = value.trim(); else code = value.trim();
  });

  var manual = document.getElementById("manual");
  var valid = /^[A-Za-z0-9_-]{12,64}$/.test(code) && secret.length >= 16;

  if (!valid) {
    document.getElementById("title").textContent = "This pairing link is incomplete";
    document.getElementById("lede").textContent = "A pairing link needs both the code and the secret that Veyra printed. Copy a fresh link from Settings → Veyra VPN → Veyra Relay.";
    document.getElementById("bar").className = "bar hidden";
    manual.href = APP;
    document.getElementById("actions").className = "actions";
    return;
  }

  var link = APP + "#relay=" + encodeURIComponent(code) + "&secret=" + encodeURIComponent(secret);
  manual.href = link;
  document.getElementById("actions").className = "actions";
  location.replace(link);
})();
</script>
</body>
</html>`;
}

module.exports = { relayJoinPage, RELAY_SCRIPT_URL, DEFAULT_APP_URL };
