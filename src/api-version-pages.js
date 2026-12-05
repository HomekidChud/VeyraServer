"use strict";
// Human-facing pages for the versioned browsing API.
//
// Each version root (/api/v2/, /api/v3/, ...) renders a small animated card so
// an operator who opens the URL in a browser sees which version they hit and how
// it authenticates, plus a link to that version's documentation
// (/api/v2/doc). These are static strings: no templating engine, no user input
// is interpolated, and every value that reaches the markup comes from the
// frozen profile table in server.js.

const MODULES = {
  session: {
    title: "Sessions",
    blurb: "Create a clean-room session, read it, keep it warm, and close it.",
    endpoints: [
      ["POST", "/session", "Create a session. Returns id, sessionSecret and v4 capabilities."],
      ["GET", "/session/:sid", "Session metadata: state, timings, limits, features."],
      ["POST", "/session/:sid/heartbeat", "Extend an active session."],
      ["GET", "/session/:sid/cookies", "Read the session's cookie jar."],
      ["DELETE", "/session/:sid/cookies", "Clear the session's cookie jar."],
      ["POST", "/session/:sid/prefs", "Update per-session preferences."],
      ["POST", "/session/:sid/close", "Close the session and release its lane."]
    ]
  },
  vpn: {
    title: "VPN",
    blurb: "Inspect the tunnel and drive connect, disconnect and rotation.",
    endpoints: [
      ["GET", "/vpn/status", "Tunnel state for the caller's session."],
      ["GET", "/vpn/profiles", "Sanitized profile catalog."],
      ["GET", "/vpn/session", "VPN state attached to a session id."],
      ["GET", "/vpn/ip", "Egress address as seen by the tunnel."],
      ["POST", "/vpn/connect", "Connect the session to a profile."],
      ["POST", "/vpn/disconnect", "Drop the tunnel."],
      ["POST", "/vpn/rotate", "Re-key onto a fresh exit."]
    ]
  },
  cast: {
    title: "Cast",
    blurb: "Hand a session to a paired device and drive it from there.",
    endpoints: [
      ["POST", "/cast/create", "Mint a cast session and its cast token."],
      ["GET", "/cast/poll/:id", "Poll for pending cast commands."],
      ["POST", "/cast/push/:id", "Push content to the cast target."],
      ["POST", "/cast/send/:id", "Send an input event to the cast target."],
      ["POST", "/cast/close/:id", "End the cast session."]
    ]
  },
  browser: {
    title: "Browser lane",
    blurb: "Server-side Chromium control: navigate, input, screenshot, frames.",
    endpoints: [
      ["POST", "/browser/session", "Start a browser lane bound to a session."],
      ["GET", "/browser/session/:sid", "Lane state and current URL."],
      ["POST", "/browser/session/:sid/navigate", "Navigate the lane."],
      ["POST", "/browser/session/:sid/input", "Click, type, scroll, key."],
      ["GET", "/browser/session/:sid/screenshot", "Capture a frame."],
      ["GET", "/browser/session/:sid/frames", "Stream frames as they render."],
      ["DELETE", "/browser/session/:sid", "Stop the lane."]
    ]
  }
};

const AUTH = {
  1: {
    label: "Session secret (legacy paths)",
    tone: "amber",
    summary:
      "Unprefixed routes. They carried the session id as the only credential, so today they also require the session secret header and fail closed without it.",
    header: "x-veyra-session-secret: <sessionSecret>",
    detail:
      "v1 exists so older clients keep working, not so new ones can skip authentication. Anything new should call v2 or above."
  },
  2: {
    label: "Session secret",
    tone: "green",
    summary:
      "Every call carries the secret that was minted with the session. The id identifies the session; the secret proves you own it.",
    header: "x-veyra-session-secret: <sessionSecret>",
    detail:
      "Compared in constant time on the server. Create a session without a secret, then send the secret it returned on every following request."
  },
  3: {
    label: "Signed request",
    tone: "blue",
    summary:
      "Each request is signed with the session secret, so the secret itself never travels on the wire.",
    header: "x-veyra-signature: HMAC-SHA256(secret, method\\npath\\ntimestamp\\nnonce\\nsha256(body))",
    detail:
      "Send x-veyra-timestamp (within five minutes) and a unique x-veyra-nonce alongside the signature. Replayed nonces are rejected with SIGNATURE_REPLAYED."
  },
  4: {
    label: "Capability token",
    tone: "violet",
    summary:
      "The server issues a short-lived token scoped to the actions you actually need, so a leaked token cannot do everything.",
    header: "x-veyra-capability: v4.<payload>.<signature>",
    detail:
      "Tokens live ten minutes and carry explicit scopes: session:read, session:write, vpn:control, cast:control, browser:control. Ask for one at session creation."
  }
};

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusTone(profile) {
  if (profile.status === "beta") return "violet";
  if (profile.status === "legacy") return "amber";
  return "green";
}

const BASE_CSS = `
  :root{
    color-scheme: dark;
    --bg:#05060a; --panel:rgba(255,255,255,.045); --line:rgba(255,255,255,.1);
    --ink:#eef1f7; --dim:#9aa3b5; --faint:#6b7488;
    --green:#3ddc97; --amber:#ffc857; --blue:#6aa9ff; --violet:#b489ff;
    --accent:#6aa9ff;
  }
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%}
  body{
    background:
      radial-gradient(900px 520px at 18% -8%, rgba(106,169,255,.18), transparent 62%),
      radial-gradient(760px 460px at 88% 6%, rgba(180,137,255,.14), transparent 60%),
      var(--bg);
    color:var(--ink);
    font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,sans-serif;
    -webkit-font-smoothing:antialiased;
    padding:clamp(20px,4vw,56px);
  }
  a{color:inherit}
  .wrap{max-width:940px;margin:0 auto}
  .top{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
  .brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:.14em;font-size:12px;color:var(--dim);text-transform:uppercase}
  .mark{width:22px;height:22px;border-radius:7px;background:linear-gradient(140deg,#6aa9ff,#b489ff);box-shadow:0 0 22px rgba(106,169,255,.45)}
  .pill{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);background:var(--panel);
    border-radius:999px;padding:6px 12px;font-size:12px;letter-spacing:.09em;text-transform:uppercase;color:var(--dim)}
  .dot{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 10px currentColor}
  .dot.amber{background:var(--amber)} .dot.violet{background:var(--violet)} .dot.blue{background:var(--blue)}
  h1,h2,h3{margin:0;letter-spacing:-.02em}
  code,kbd,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .footer{margin-top:44px;color:var(--faint);font-size:13px;display:flex;gap:18px;flex-wrap:wrap;align-items:center}
  .footer a{color:var(--dim);text-decoration:none;border-bottom:1px solid transparent}
  .footer a:hover{color:var(--ink);border-bottom-color:var(--line)}
  @media (prefers-reduced-motion: reduce){*{animation:none!important;transition:none!important}}
`;

// ---------------------------------------------------------------- landing page

function versionLandingPage(version, profile) {
  const auth = AUTH[version] || AUTH[2];
  const tone = statusTone(profile);
  const curl = version === 2
    ? `curl -H "x-veyra-session-secret: $VEYRA_SECRET" \\\n  ${"/api/v2/session/<sid>"}`
    : version === 3
      ? `curl -H "x-veyra-signature: <hmac>" \\\n  -H "x-veyra-timestamp: <ts>" \\\n  -H "x-veyra-nonce: <nonce>" \\\n  ${"/api/v3/session/<sid>"}`
      : version === 4
        ? `curl -H "x-veyra-capability: $VEYRA_CAP" \\\n  ${"/api/v4/session/<sid>"}`
        : `curl -H "x-veyra-session-secret: $VEYRA_SECRET" \\\n  ${"/api/session/<sid>"}`;
  const headings = ["V", String(version), "&nbsp;A", "P", "I"];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>V${version} API — Veyra</title>
<style>${BASE_CSS}
  .hero{margin:clamp(48px,9vh,104px) 0 0;text-align:left}
  .eyebrow{font-size:12px;letter-spacing:.28em;text-transform:uppercase;color:var(--faint);margin-bottom:18px;
    animation:rise .7s .05s cubic-bezier(.2,.7,.2,1) both}
  .title{display:flex;align-items:baseline;gap:0;flex-wrap:wrap;line-height:.92;
    font-size:clamp(64px,17vw,168px);font-weight:760;letter-spacing:-.055em}
  .title span{display:inline-block;animation:pop .85s cubic-bezier(.16,.9,.2,1) both}
  .title .v{background:linear-gradient(150deg,#fff 10%,#9dc2ff 55%,#b489ff 95%);
    -webkit-background-clip:text;background-clip:text;color:transparent;
    filter:drop-shadow(0 12px 44px rgba(106,169,255,.35))}
  .title .n{background:linear-gradient(150deg,#6aa9ff,#b489ff);-webkit-background-clip:text;background-clip:text;
    color:transparent;font-variant-numeric:tabular-nums}
  .title .api{font-size:.42em;font-weight:600;letter-spacing:.28em;color:var(--dim);margin-left:.12em}
  .rule{height:1px;margin:34px 0 26px;background:linear-gradient(90deg,rgba(106,169,255,.6),rgba(180,137,255,.25),transparent);
    transform-origin:left;animation:grow 1s .45s cubic-bezier(.2,.8,.2,1) both}
  .meta{display:flex;gap:10px;flex-wrap:wrap;animation:rise .7s .5s cubic-bezier(.2,.7,.2,1) both}
  .chip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--line);background:var(--panel);
    border-radius:10px;padding:8px 12px;font-size:13px;color:var(--dim)}
  .chip b{color:var(--ink);font-weight:600}
  .lede{max-width:62ch;margin:26px 0 0;color:#c3cad8;font-size:17.5px;
    animation:rise .7s .6s cubic-bezier(.2,.7,.2,1) both}
  .cta{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:34px;
    animation:rise .7s .72s cubic-bezier(.2,.7,.2,1) both}
  .docbtn{position:relative;display:inline-flex;align-items:center;gap:12px;text-decoration:none;
    padding:15px 24px;border-radius:14px;font-weight:640;font-size:15.5px;color:#04121f;
    background:linear-gradient(135deg,#8fc0ff,#b489ff);
    box-shadow:0 14px 44px rgba(106,169,255,.32), inset 0 1px 0 rgba(255,255,255,.5);
    transition:transform .28s cubic-bezier(.2,.8,.2,1), box-shadow .28s}
  .docbtn:hover{transform:translateY(-2px);box-shadow:0 20px 56px rgba(140,150,255,.42), inset 0 1px 0 rgba(255,255,255,.6)}
  .docbtn:active{transform:translateY(0)}
  .docbtn .arrow{transition:transform .28s}
  .docbtn:hover .arrow{transform:translateX(4px)}
  .ghost{color:var(--dim);text-decoration:none;font-size:14px;border-bottom:1px solid var(--line);padding-bottom:2px}
  .ghost:hover{color:var(--ink)}
  .term{margin-top:44px;border:1px solid var(--line);border-radius:14px;background:rgba(8,10,16,.72);
    backdrop-filter:blur(8px);overflow:hidden;animation:rise .8s .85s cubic-bezier(.2,.7,.2,1) both}
  .term .bar{display:flex;align-items:center;gap:7px;padding:11px 14px;border-bottom:1px solid var(--line);
    font-size:11.5px;letter-spacing:.13em;text-transform:uppercase;color:var(--faint)}
  .term .bar i{width:9px;height:9px;border-radius:50%;background:#2a2f3d;display:block}
  .term pre{margin:0;padding:18px 18px 22px;font-size:13.5px;line-height:1.75;color:#cdd6e6;overflow-x:auto}
  .term .cmd{color:var(--green)} .term .flag{color:#8fc0ff} .term .url{color:#e8edf7}
  .cursor{display:inline-block;width:8px;height:15px;background:var(--green);vertical-align:-2px;margin-left:2px;
    animation:blink 1.1s steps(2,start) infinite}
  @keyframes pop{from{opacity:0;transform:translateY(.28em) rotate(2deg)}}
  @keyframes rise{from{opacity:0;transform:translateY(14px)}}
  @keyframes grow{from{transform:scaleX(0)}}
  @keyframes blink{50%{opacity:0}}
  .title span:nth-child(1){animation-delay:.10s}
  .title span:nth-child(2){animation-delay:.20s}
  .title span:nth-child(3){animation-delay:.30s}
  .title span:nth-child(4){animation-delay:.38s}
  .title span:nth-child(5){animation-delay:.46s}
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="brand"><span class="mark"></span>Veyra</div>
    <div class="pill"><span class="dot ${tone === "green" ? "" : tone}"></span>${esc(profile.status)} &middot; v${version}</div>
  </div>

  <div class="hero">
    <div class="eyebrow">Browsing API</div>
    <h1 class="title" aria-label="V${version} API">
      ${headings.map(ch => `<span class="${ch === "V" ? "v" : ch === String(version) ? "n" : "api"}">${ch}</span>`).join("")}
    </h1>
    <div class="rule"></div>
    <div class="meta">
      <span class="chip">Auth <b>${esc(auth.label)}</b></span>
      <span class="chip">Base <b>/api/v${version}</b></span>
      <span class="chip">JSON <b>always</b></span>
    </div>
    <p class="lede">${esc(auth.summary)}</p>

    <div class="cta">
      <a class="docbtn" href="/api/v${version}/doc">Documentation <span class="arrow">&rarr;</span></a>
      <a class="ghost" href="/api/versions">Compare all versions</a>
    </div>

    <div class="term">
      <div class="bar"><i></i><i></i><i></i><span style="margin-left:8px">first request</span></div>
      <pre><span class="cmd">${esc(curl.split("\n")[0])}</span>
${curl.split("\n").slice(1).map(line => esc(line)).join("\n")}<span class="cursor"></span></pre>
    </div>
  </div>

  <div class="footer">
    <span>Veyra Server</span>
    <a href="/api/versions">/api/versions</a>
    <a href="/api/v${version}/doc">/api/v${version}/doc</a>
  </div>
</div>
</body>
</html>`;
}

// ------------------------------------------------------------------- docs page

function versionDocPage(version, profile, allVersions) {
  const auth = AUTH[version] || AUTH[2];
  const base = version === 1 ? "/api" : `/api/v${version}`;
  const origin = "https://veyraserver-xscy.onrender.com";
  const absolute = `${origin}${base}`;
  const tone = statusTone(profile);

  const versionNav = (allVersions || [])
    .map(v => {
      const active = Number(v.version) === Number(version);
      return `<a class="vlink${active ? " on" : ""}" href="/api/v${esc(v.version)}/">v${esc(v.version)}<em>${esc(v.status)}</em></a>`;
    })
    .join("");

  const groups = Object.entries(MODULES).map(([key, mod]) => `
    <section class="group">
      <div class="grouphead">
        <h3>${esc(mod.title)}</h3>
        <p>${esc(mod.blurb)}</p>
      </div>
      <ul class="eps">
        ${mod.endpoints.map(([method, path, desc]) => `
          <li>
            <span class="m ${method.toLowerCase()}">${esc(method)}</span>
            <code>${esc(base)}${esc(path)}</code>
            <span class="d">${esc(desc)}</span>
          </li>`).join("")}
      </ul>
    </section>`).join("");

  const example = version === 1
    ? `curl -s ${absolute}/session/<sid> \\\n  -H "x-veyra-session-secret: $VEYRA_SECRET"`
    : version === 2
      ? `# 1. create one session; the response carries its secret exactly once
CREATED=$(curl -s -X POST https://veyraserver-xscy.onrender.com/api/v2/session)
SID=$(printf '%s' "$CREATED" | jq -r .sessionId)
SECRET=$(printf '%s' "$CREATED" | jq -r .sessionSecret)

# 2. use that secret on every following call
curl -s ${absolute}/session/$SID -H "x-veyra-session-secret: $SECRET"`
      : version === 3
        ? `TS=$(date +%s)
NONCE=$(openssl rand -hex 16)
BODY_HASH=$(printf '' | sha256sum | cut -d' ' -f1)
SIG=$(printf '%s\\n%s\\n%s\\n%s\\n%s' GET ${base}/session/$SID "$TS" "$NONCE" "$BODY_HASH" \\
  | openssl dgst -sha256 -hmac "$SECRET" -binary | base64)

curl -s ${absolute}/session/$SID \\
  -H "x-veyra-timestamp: $TS" \\
  -H "x-veyra-nonce: $NONCE" \\
  -H "x-veyra-signature: $SIG"`
        : `# capabilities are issued with the session
curl -s -X POST https://veyraserver-xscy.onrender.com/api/v4/session \\
  | jq -r '.capabilities.token' > cap.txt

curl -s ${absolute}/session/$SID -H "x-veyra-capability: $(cat cap.txt)"`;

  const errors = [
    ["SESSION_SECRET_REQUIRED", "403", "The session id was sent without a valid secret."],
    ["SESSION_NOT_FOUND", "404", "Unknown or expired session id."],
    ["SIGNATURE_INVALID", "403", "v3 signature did not verify against the session secret."],
    ["SIGNATURE_REPLAYED", "403", "That nonce was already used for this session."],
    ["CAPABILITY_INVALID", "403", "v4 token missing, expired, or bad signature."],
    ["CAPABILITY_SCOPE", "403", "v4 token does not carry the scope this route needs."],
    ["API_VERSION_UNSUPPORTED", "404", "That version does not exist."]
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>V${version} API documentation — Veyra</title>
<style>${BASE_CSS}
  .head{margin:clamp(36px,6vh,64px) 0 0}
  .head h1{font-size:clamp(38px,7vw,64px);font-weight:740;letter-spacing:-.04em;line-height:1;
    display:flex;align-items:baseline;gap:12px;flex-wrap:wrap}
  .head h1 .num{background:linear-gradient(150deg,#8fc0ff,#b489ff);-webkit-background-clip:text;background-clip:text;color:transparent}
  .head h1 small{font-size:.34em;font-weight:600;letter-spacing:.24em;text-transform:uppercase;color:var(--dim)}
  .nav{display:flex;gap:8px;flex-wrap:wrap;margin-top:24px}
  .vlink{display:inline-flex;align-items:center;gap:8px;text-decoration:none;padding:8px 14px;border-radius:10px;
    border:1px solid var(--line);background:var(--panel);font-size:13.5px;font-weight:600;color:var(--dim);
    transition:border-color .2s,color .2s,background .2s}
  .vlink em{font-style:normal;font-size:10.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--faint)}
  .vlink:hover{color:var(--ink);border-color:rgba(255,255,255,.24)}
  .vlink.on{color:var(--ink);border-color:rgba(106,169,255,.55);background:rgba(106,169,255,.12)}
  .panel{margin-top:30px;border:1px solid var(--line);border-radius:16px;background:var(--panel);padding:22px 24px}
  .panel h2{font-size:15px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim);font-weight:600}
  .panel p{margin:12px 0 0;color:#c3cad8}
  .kv{display:grid;grid-template-columns:auto 1fr;gap:8px 18px;margin-top:16px;font-size:13.5px}
  .kv dt{color:var(--faint);letter-spacing:.08em;text-transform:uppercase;font-size:11.5px;padding-top:3px}
  .kv dd{margin:0}
  .kv code{color:#dfe6f3}
  .group{margin-top:34px}
  .grouphead h3{font-size:19px;font-weight:650}
  .grouphead p{margin:6px 0 0;color:var(--dim);font-size:14px}
  .eps{list-style:none;margin:14px 0 0;padding:0;border:1px solid var(--line);border-radius:14px;overflow:hidden}
  .eps li{display:grid;grid-template-columns:64px minmax(0,1.1fr) minmax(0,1.4fr);gap:14px;align-items:baseline;
    padding:11px 16px;border-top:1px solid rgba(255,255,255,.06);font-size:13.5px}
  .eps li:first-child{border-top:0}
  .eps li:hover{background:rgba(255,255,255,.03)}
  .m{font-size:10.5px;font-weight:700;letter-spacing:.09em;text-align:center;padding:3px 0;border-radius:6px;
    border:1px solid var(--line);color:var(--dim)}
  .m.get{color:var(--green);border-color:rgba(61,220,151,.35);background:rgba(61,220,151,.08)}
  .m.post{color:var(--blue);border-color:rgba(106,169,255,.35);background:rgba(106,169,255,.08)}
  .m.delete{color:#ff8f8f;border-color:rgba(255,143,143,.32);background:rgba(255,143,143,.08)}
  .eps code{color:#dfe6f3;word-break:break-all}
  .eps .d{color:var(--dim)}
  pre.sample{margin:14px 0 0;padding:16px 18px;border:1px solid var(--line);border-radius:12px;
    background:rgba(8,10,16,.72);font-size:13px;line-height:1.7;color:#cdd6e6;overflow-x:auto}
  table{border-collapse:collapse;width:100%;margin-top:12px;font-size:13.5px}
  th,td{text-align:left;padding:9px 10px;border-top:1px solid rgba(255,255,255,.07)}
  th{color:var(--faint);font-size:11px;letter-spacing:.12em;text-transform:uppercase;font-weight:600}
  td code{color:#dfe6f3} td:first-child{white-space:nowrap}
  .back{display:inline-flex;align-items:center;gap:8px;margin-top:34px;text-decoration:none;color:var(--dim);font-size:14px}
  .back:hover{color:var(--ink)}
  @media (max-width:700px){
    .eps li{grid-template-columns:58px 1fr}
    .eps .d{grid-column:2}
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="top">
    <div class="brand"><span class="mark"></span>Veyra</div>
    <div class="pill"><span class="dot ${tone === "green" ? "" : tone}"></span>${esc(profile.status)}</div>
  </div>

  <div class="head">
    <h1><span class="num">V${version}</span> <small>API documentation</small></h1>
    <div class="nav">${versionNav}</div>
  </div>

  <div class="panel">
    <h2>Authentication</h2>
    <p>${esc(auth.summary)}</p>
    <dl class="kv">
      <dt>Header</dt><dd><code>${esc(auth.header)}</code></dd>
      <dt>Base URL</dt><dd><code>https://veyraserver-xscy.onrender.com${esc(base)}</code></dd>
      <dt>Status</dt><dd>${esc(profile.status)}</dd>
      <dt>Secret</dt><dd>Returned once by <code>POST /api/v2/session</code> as <code>sessionSecret</code></dd>
    </dl>
    <p style="color:var(--dim);font-size:14px">${esc(auth.detail)}</p>
    <pre class="sample">${esc(example)}</pre>
  </div>

  ${groups}

  <section class="group">
    <div class="grouphead">
      <h3>Errors</h3>
      <p>Every failure is JSON with <code>error</code> and a stable <code>code</code>.</p>
    </div>
    <table>
      <thead><tr><th>Code</th><th>Status</th><th>Meaning</th></tr></thead>
      <tbody>
        ${errors.map(([code, status, meaning]) => `<tr><td><code>${esc(code)}</code></td><td>${esc(status)}</td><td>${esc(meaning)}</td></tr>`).join("")}
      </tbody>
    </table>
  </section>

  <a class="back" href="/api/v${version}/">&larr; Back to V${version}</a>

  <div class="footer">
    <span>Veyra Server</span>
    <a href="/api/versions">/api/versions</a>
    <a href="/api/v${version}/">/api/v${version}/</a>
  </div>
</div>
</body>
</html>`;
}

module.exports = { versionLandingPage, versionDocPage, apiVersionProfiles: AUTH, apiVersionModules: MODULES };
