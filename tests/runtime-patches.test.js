// Regression tests for the injected runtime patches that MSN Games
// (PolyTrack) depends on. Each test pins a marker in the runtime that
// injectRuntime emits into every proxied page.
const assert = require('assert');
const { injectRuntime } = require('../src/server');

const out = injectRuntime('<html><head><title>t</title></head><body><h1>hi</h1></body></html>', 'https://example.com/page', 'sess-test');

// window.postMessage must stay native. An earlier relaxation patch replaced
// it to re-address posts aimed at a site's real origin, but a wrapper executes
// in the receiving frame's realm, so Chrome reported the receiver as
// event.source for every message: child frames arrived as self-posts, origin
// checks saw Veyra's proxy origin, and consent managers refused to bind their
// buttons. Native postMessage keeps source (and therefore the virtualised
// event.origin) faithful.
assert.doesNotMatch(out, /window\.postMessage\s*=/);
assert.doesNotMatch(out, /var nativePM=window\.postMessage;/);
assert.doesNotMatch(out, /Window\.prototype\.postMessage\s*=/);
// The origin fix that replaces the patched postMessage: each frame publishes
// its own site origin and MessageEvent.origin reports the sender's one.
assert.match(out, /window\.__VEYRA_ORIGIN__=/);
assert.match(out, /Object\.getOwnPropertyDescriptor\(proto,'origin'\)/);
assert.match(out, /if\(s&&s!==window\)\{var o=s\.__VEYRA_ORIGIN__;/);

// Workers constructed from blob:/data: URLs (DRACO decoder, meshopt) must go
// to the native Worker constructor. resolve() rewrites a blob: URL to its
// inner http URL, which the proxy then 404s — PolyTrack's geometry decoding
// stalled forever on this.
assert.match(out, /var raw=String\(realUrl\(url\)\|\|''\);/);
assert.match(out, /if\(\/\^\(blob:\|data:\)\/i\.test\(raw\)\)return new NativeWorker\(url,opts\);/);

// Games that gate themselves to their publisher's domains via
// location.hostname (PolyTrack: *.msn.com / *.msnfun.com) halt with an
// "unofficial version" screen on any other host, including the proxy origin.
// The game's own escape hatch for mirrors is set here.
assert.match(out, /if\(!window\.polytrackModConfiguration\)window\.polytrackModConfiguration=\{unblocked:true\}/);

// Sanity: the runtime still anchors the page URL and is injected as a script.
assert.match(out, /<script data-veyra-runtime>/);
assert.match(out, /let virtualUrl=CANONICAL;/);
assert.match(out, /window\.__VEYRA_PAGE_URL__=virtualUrl;/);

// The escaped path is the website's real path. A root-relative API request
// must keep /api/, not fall through to a Next.js 404 page in the game portal.
{
  const script = out.match(/<script data-veyra-runtime>([\s\S]*?)<\/script>/)[1];
  const resolver = script.slice(script.indexOf("const VEYRA_ROUTES"), script.indexOf("// Read a Request"));
  const location = new URL("https://veyra.example/g/test-game");
  const from = "https://bloxity.io/g/test-game";
  const fix = (escaped) => new Function("virtualUrl", "ESCAPED_DOCUMENT", "ownOrigin", "cleanVeyraParams",
    `${resolver}\nreturn fixOwn;`)(from, escaped, o => o === location.origin, u => u);
  assert.equal(fix(true)(new URL("/api/identity/principal", location)).href,
    "https://bloxity.io/api/identity/principal");
  assert.equal(fix(false)(new URL("/api/font.woff2", location)).href,
    "https://bloxity.io/font.woff2", "legacy proxy-directory recovery still works");
  assert.equal(fix(true)(new URL("/api/resource?url=fixture", location)).origin, location.origin,
    "Veyra routes stay on the proxy origin");
}

// Site code that derives API hosts from location.hostname (Roblox's RealTime
// gateway builder: hostname minus "www." prefixed with "apis.") produces
// <sub>.<proxy-host> URLs under the proxy. On a public proxy host those DNS
// names don't exist and every request 502s (Roblox special-cases localhost
// in its own bundle, so local testing hides it). The runtime must remap the
// proxy-host suffix back onto the virtual site's host.
assert.match(out, /function fixDerivedHost\(u\)\{/);
assert.match(out, /return cleanVeyraParams\(fixDerivedHost\(ownOrigin\(u\.origin\)\?fixOwn\(u\):u\)\)\}/);
// DOM-inserted resource elements (<script src> etc.) go through srcFix, which
// must apply the same remap — Roblox loads its rotating-client-service prelude
// via an injected <script src="https://apis.<proxy-host>/...">.
assert.match(out, /u=fixDerivedHost\(u\);\s*\n\s*if\(VAPI\.test\(u\.pathname\)\)return v;/);

// Behavioral check: run the emitted fixDerivedHost/toVirtual with a fake
// proxy-origin location (like the Render deployment) and confirm derived
// hosts are remapped while real site URLs pass through untouched.
{
  const script = out.match(/<script data-veyra-runtime>([\s\S]*?)<\/script>/)[1];
  const fnSrc = script.slice(script.indexOf('function fixDerivedHost'), script.indexOf('function resolve('));
  const toVirtual = new Function('location', 'virtualUrl', 'URL', 'cleanVeyraParams', 'ownOrigin', 'fixOwn',
    fnSrc + '\nreturn toVirtual;')(
    { hostname: 'veyraserver-xscy.onrender.com', origin: 'https://veyraserver-xscy.onrender.com', protocol: 'https:', href: 'https://veyraserver-xscy.onrender.com/api/view?url=x' },
    'https://www.roblox.com/', URL, (u) => u, () => false, (u) => u);
  assert.equal(toVirtual('https://apis.veyraserver-xscy.onrender.com/rotating-client-service/v1/prelude/latest').href,
    'https://apis.roblox.com/rotating-client-service/v1/prelude/latest');
  assert.equal(toVirtual('https://chat.veyraserver-xscy.onrender.com/v1/connect').href,
    'https://chat.roblox.com/v1/connect');
  assert.equal(toVirtual('https://apis.roblox.com/already-fine').href,
    'https://apis.roblox.com/already-fine');
  assert.equal(toVirtual('https://apis.veyraserver-xscy.onrender.com/x?a=1&b=2').href,
    'https://apis.roblox.com/x?a=1&b=2');
}

// Worker scope: the prelude re-anchors worker-resolved URLs onto the real
// site. Site code that derives API hosts from location.hostname (Roblox's
// RealTime gateway) builds <sub>.<proxy-host> URLs inside blob workers too;
// the worker prelude must remap the proxy-host suffix back onto the virtual
// site's host before proxying, mirroring fixDerivedHost in the page runtime.
{
  const { workerScopePrelude } = require('../src/server');
  const prelude = workerScopePrelude('https://www.roblox.com/', 'sess-test');
  const captured = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (u) => { captured.push(String(u)); return Promise.resolve({ ok: true }); };
  function FakeXHR() {}
  FakeXHR.prototype.open = (m, u) => { captured.push(String(u)); };
  const RealXHR = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXHR;
  const scope = {
    location: { origin: 'https://veyraserver-xscy.onrender.com', hostname: 'veyraserver-xscy.onrender.com', href: 'https://veyraserver-xscy.onrender.com/api/resource?url=blobworker' },
  };
  scope.self = scope;
  new Function('self', prelude)(scope);
  const derived = 'https://apis.veyraserver-xscy.onrender.com/rotating-client-service/v1/prelude/latest';
  scope.fetch(derived);
  new globalThis.XMLHttpRequest().open('GET', derived);
  scope.fetch('https://apis.roblox.com/rotating-client-service/v1/prelude/latest');
  globalThis.fetch = realFetch;
  if (RealXHR === undefined) delete globalThis.XMLHttpRequest; else globalThis.XMLHttpRequest = RealXHR;
  const remapped = captured.filter(u => u.startsWith('https://veyraserver-xscy.onrender.com/api/resource?url=https%3A%2F%2Fapis.roblox.com%2Frotating-client-service'));
  assert.equal(remapped.length, 3, 'worker fetch/XHR must proxy derived hosts onto the virtual site: ' + JSON.stringify(captured));
  assert.ok(captured.every(u => !u.includes('%2F%2Fapis.veyraserver-xscy.onrender.com')), 'no request may target the derived proxy subdomain: ' + JSON.stringify(captured));
}

console.log('runtime patch regression checks passed');

// Webpack-style chunk loaders derive their public path from
// document.currentScript.src. The rewritten tag points at
// /api/resource?url=..., so reading it back handed the loader a proxy URL and
// every lazy chunk was requested from the wrong base (poxel.io/455.tag.min.js
// instead of api.adinplay.com/.../455.tag.min.js) and 404'd. The getter must
// unwrap proxy URLs while the setter keeps loading through the proxy.
assert.match(out, /var scriptProto=window\.HTMLScriptElement&&HTMLScriptElement\.prototype;/);
assert.match(out, /get:function\(\)\{\s*var value=nativeGet\.call\(this\);\s*try\{var real=unwrap\(value\);if\(real&&real!==value\)return real\}catch\(e\)\{\}/);
assert.match(out, /set:function\(value\)\{return nativeSet\.call\(this,value\)\}/);

// A consent wall drawn on a relay-rendered page is a dialog whose script lives
// in the visitor's browser, so a press in the copy on screen did nothing at all
// (neal.fun's "Consent" button, and every Google Funding Choices wall around
// it). The page now says the wall is there and takes a press on the wall only.
assert.match(out, /type:'veyra:consent-wall'/, 'the page reports a consent wall it cannot answer');
assert.match(out, /iframe\[src\*="fundingchoicesmessages"\]/, 'Google Funding Choices is recognised');
assert.match(out, /#onetrust-banner-sdk/, 'OneTrust is recognised');
assert.match(out, /if\(!isPageDocument\(\)\)return '';[\s\S]*?document\.querySelector\(CONSENT_SELECTORS\)/, 'only the page document decides a wall is present');
// The page document is the one the app displays, not the browser's top window:
// inside the app every page sits in the tab's frame, so comparing with
// window.top made every page look nested and no wall was ever reported.
assert.match(out, /function isPageDocument\(\)\{[\s\S]{0,260}window\.parent\.__VEYRA_PROXY__/, 'the page document is recognised inside the app frame');
assert.match(out, /function inTopDocument\(\)\{return isPageDocument\(\)\}/, 'both runtimes agree on which document is the page');
assert.match(out, /if\(armedConsent\)\{[\s\S]*?closest\(window\.__VEYRA_CONSENT_SELECTOR\)/, 'an armed wall takes presses on the wall itself');
assert.match(out, /fundingchoices\|consentmanager\|onetrust\|didomi\|sourcepoint\|usercentrics\|quantcast\|cookielaw\|cmpbox/, 'a press inside the consent frame counts as a press on the wall');
