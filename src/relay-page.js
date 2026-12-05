"use strict";

/**
 * Veyra Relay — pairing link page.
 *
 * The relay prints a link like `<server>/relay#code=<CODE>&secret=<SECRET>`
 * once it is running,
 * so a second computer can join the same session without copying a code by
 * hand. The code lives in the URL fragment: fragments are never sent to the
 * server, never appear in access logs and are not passed in a Referer header,
 * so the page reads it client-side and keeps it there.
 *
 * Nothing on this page talks to the network. It renders two commands and
 * copies them; the visitor decides what to run.
 */

const RELAY_SCRIPT_URL = "https://raw.githubusercontent.com/HomekidChud/VeyraServer/main/relay/veyra-relay.js";

function relayJoinPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<meta name="robots" content="noindex" />
<title>Veyra Relay — pairing link</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0f110f;
    --surface: #161917;
    --border: #2b312c;
    --text: #e8eae3;
    --muted: #a2aaa2;
    --faint: #6f776f;
    --accent: #63d3a6;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100dvh;
    padding: clamp(1.25rem, 5vw, 3rem);
    font: 400 16px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    color: var(--text);
    background: var(--bg);
    display: flex;
    justify-content: center;
  }
  main { width: 100%; max-width: 42rem; }
  .eyebrow {
    font: 500 12px/1 var(--mono);
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
    margin-bottom: 0.85rem;
  }
  h1 { font-size: clamp(1.5rem, 4vw, 2rem); line-height: 1.15; letter-spacing: -0.015em; margin-bottom: 0.75rem; }
  .lede { color: var(--muted); margin-bottom: 1.75rem; max-width: 46ch; }
  .card {
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    padding: 1rem;
    margin-bottom: 1rem;
  }
  .label {
    display: block;
    font: 500 11px/1 var(--mono);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--faint);
    margin-bottom: 0.6rem;
  }
  .cmd { position: relative; }
  pre {
    font: 400 13px/1.65 var(--mono);
    color: #d7e0d8;
    background: #0a0c0a;
    border: 1px solid #20261f;
    border-radius: 8px;
    padding: 0.7rem 4.2rem 0.7rem 0.85rem;
    overflow-x: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-variant-ligatures: none;
  }
  button {
    position: absolute;
    top: 0.4rem;
    right: 0.4rem;
    font: 500 10px/1 var(--mono);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--faint);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.3rem 0.45rem;
    cursor: pointer;
  }
  button:hover, button:focus-visible { color: var(--accent); border-color: #2f6b53; }
  .note { font-size: 13px; color: var(--faint); line-height: 1.55; }
  .note + .note { margin-top: 0.5rem; }
  .warn {
    border: 1px dashed var(--border);
    border-radius: 12px;
    padding: 0.9rem 1rem;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.55;
  }
  .warn strong { color: var(--text); font-weight: 600; }
  .code-chip {
    font: 500 13px/1 var(--mono);
    color: var(--accent);
    background: rgba(99, 211, 166, 0.09);
    border-radius: 6px;
    padding: 0.35rem 0.5rem;
    display: inline-block;
    margin-top: 0.5rem;
    letter-spacing: 0.02em;
  }
  a { color: var(--accent); text-underline-offset: 3px; }
  .hidden { display: none; }
</style>
</head>
<body>
<main>
  <p class="eyebrow">Veyra Relay</p>
  <h1 id="title">Pair another computer</h1>
  <p class="lede" id="lede">Run these on the machine that should carry requests a site refused. This is the same session as the link you opened.</p>

  <div id="ready">
    <div class="card">
      <span class="label">1 · Save the relay</span>
      <div class="cmd">
        <pre id="cmd-download"></pre>
        <button type="button" data-copy="cmd-download">Copy</button>
      </div>
      <p class="note">Needs Node 18 or newer. No dependencies.</p>
    </div>

    <div class="card">
      <span class="label">2 · Run it with this session code</span>
      <div class="cmd">
        <pre id="cmd-run"></pre>
        <button type="button" data-copy="cmd-run">Copy</button>
      </div>
      <p class="note">Leave it running while you browse. Ctrl+C stops it and leaves nothing behind.</p>
      <p class="note">Relay is included with paid plans. If this session's account is not on one, the relay says so and stops.</p>
    </div>

    <div class="warn">
      <strong>Treat this link as a secret.</strong> It carries this session's relay credential, so
      anyone who has it can answer for that session's refused requests. It does not carry the
      browsing session id, and it cannot be used to act as the session. Send it only to a machine
      you control, and stop the relay when you are done.
    </div>
  </div>

  <div id="missing" class="hidden">
    <div class="warn">
      <strong>This link has no pairing code.</strong> Open the link the relay printed in your terminal,
      or add a code to the end: <span class="code-chip">/relay#code=YOUR_CODE</span>
    </div>
    <p class="note" style="margin-top:1rem">You can find the command in Veyra under Settings → Veyra VPN → Veyra Relay, or in the banner shown when a site refuses Veyra.</p>
  </div>
</main>
<script>
(function () {
  var SCRIPT = ${JSON.stringify(RELAY_SCRIPT_URL)};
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

  var valid = /^[A-Za-z0-9_-]{12,64}$/.test(code) && secret.length >= 16;
  var ready = document.getElementById("ready");
  var missing = document.getElementById("missing");

  if (!valid) {
    ready.classList.add("hidden");
    missing.classList.remove("hidden");
    document.getElementById("title").textContent = "This pairing link is incomplete";
    document.getElementById("lede").textContent = "A pairing link needs both the code and the secret the relay printed.";
    return;
  }

  document.getElementById("cmd-download").textContent = "curl -fsSL -o veyra-relay.js " + SCRIPT;
  document.getElementById("cmd-run").textContent = "node veyra-relay.js --code " + code + " --secret " + secret;

  document.querySelectorAll("button[data-copy]").forEach(function (button) {
    button.addEventListener("click", function () {
      var text = document.getElementById(button.getAttribute("data-copy")).textContent;
      var done = function () {
        button.textContent = "Copied";
        setTimeout(function () { button.textContent = "Copy"; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
      } else {
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        try { document.execCommand("copy"); done(); } catch (e) {}
        document.body.removeChild(area);
      }
    });
  });
})();
</script>
</body>
</html>`;
}

module.exports = { relayJoinPage, RELAY_SCRIPT_URL };
