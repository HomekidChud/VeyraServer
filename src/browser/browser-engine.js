const crypto = require('crypto');
const { followPopupWhenReady, restoreAfterClose } = require('./popup-follow');
const fs = require('fs');
const os = require('os');
const path = require('path');

function id(prefix = 'b') { return `${prefix}_${crypto.randomBytes(12).toString('base64url')}`; }
function sanitizeUrl(value) {
  try {
    const u = new URL(String(value));
    for (const k of [...u.searchParams.keys()]) if (/token|secret|auth|key|session|captcha|challenge/i.test(k)) u.searchParams.set(k, '[redacted]');
    return u.href;
  } catch { return ''; }
}
function safeUrl(value) {
  try {
    const u = new URL(String(value));
    return /^https?:$/.test(u.protocol) ? u.href : '';
  } catch { return ''; }
}
function now() { return new Date().toISOString(); }
function sanitizeHeaderMap(headers = {}) {
  const blocked = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|.*token.*|.*secret.*)$/i;
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) if (!blocked.test(k)) out[k] = String(v).slice(0, 1000);
  return out;
}
function sanitizeRequestWarmHeaders(headers = {}) {
  const out = {};
  const allow = /^(accept|accept-language|cache-control|pragma|dnt|origin|referer|priority|content-type|x-goog-|x-youtube-|x-yt-|x-requested-with|sec-fetch-)/i;
  const blocked = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|.*token.*|.*secret.*)$/i;
  for (const [k, v] of Object.entries(headers || {})) {
    if (!allow.test(k) || blocked.test(k)) continue;
    out[k] = String(v).slice(0, 2000);
  }
  return out;
}

const chromiumExecutableCache = new Map();

// Chromium can arrive as Playwright's own download, a distro/system build, or
// a build installed by a different Playwright version (which puts the binary
// in a differently numbered folder). Any of those can open a page, so accept
// them all instead of failing on a revision mismatch.
function resolveChromiumExecutable(playwright) {
  const explicit = String(process.env.BROWSER_EXECUTABLE_PATH || "").trim();
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), ".cache", "ms-playwright"), path.join(__dirname, "..", "..", "node_modules", ".local-browsers")].filter(Boolean);
  const cacheKey = [explicit, ...roots].join("\0");
  const cached = chromiumExecutableCache.get(cacheKey);
  if (cached) return cached;
  const candidates = [explicit];
  try { candidates.push(playwright.chromium.executablePath()); } catch {}
  candidates.push("/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome");
  for (const root of roots) {
    try {
      for (const name of fs.readdirSync(root)) {
        if (!/^chromium/.test(name)) continue;
        const base = path.join(root, name);
        for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-win/chrome.exe"]) {
          candidates.push(path.join(base, rel));
        }
      }
    } catch {}
  }
  const usable = [];
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) usable.push(candidate);
    } catch {}
  }
  // chrome-headless-shell is a cut-down binary: no extensions, a different GPU
  // stack and an easily fingerprinted surface. Prefer a full Chrome/Chromium
  // whenever one is installed. A shell-only deployment still browses normally;
  // the extension path then refuses with a clear error instead of half-working.
  const isShell = candidate => /headless[_-]?shell|chrome-headless-shell/i.test(String(candidate));
  const chosen = usable.find(candidate => !isShell(candidate)) || usable[0] || '';
  if (chosen) {
    chromiumExecutableCache.set(cacheKey, chosen);
    return chosen;
  }
  return "";
}

class BrowserEngine {
  constructor(cfg, assertPublicUrl, logger = () => {}, discover = () => {}, vpnManager = null) {
    this.cfg = cfg;
    this.assertPublicUrl = assertPublicUrl;
    this.log = logger;
    this.discover = typeof discover === 'function' ? discover : () => {};
    this.vpnManager = vpnManager;
    this.browser = null;
    this.playwright = null;
    this.backend = 'local';
    this.sessions = new Map();
    // Chromium processes started for a session that asked for extensions.
    // They are not the pooled browser and must be closed explicitly.
    this.dedicatedBrowsers = new Set();
    this.startPromise = null;
    this.creatingSessions = 0;
    this.browserMajor = undefined;
    this.metrics = {
      created: 0, heartbeats: 0, leaseRenewals: 0, stopped: 0,
      stoppedExplicit: 0, stoppedLeaseExpired: 0, stoppedProxyExpired: 0,
      stoppedCapacity: 0, stoppedPressure: 0, stoppedSleep: 0, stoppedSessionExpired: 0,
      stoppedShutdown: 0, browserDisconnects: 0, pageCrashes: 0,
      browserStarts: 0, browserStartTotalMs: 0, lastBrowserStartMs: 0,
      navigations: 0, navigationTotalMs: 0, lastNavigationMs: 0, navigationErrors: 0,
      frameStreams: 0, frameFirstTotalMs: 0, lastFrameFirstMs: 0
    };
    
    this.onCrash = null;        
    this.onStorageState = null; 
    this.onVerification = null; 
  }

  
  setFailoverCallbacks({ onCrash, onStorageState, onVerification }) {
    this.onCrash = onCrash || null;
    this.onStorageState = onStorageState || null;
    this.onVerification = onVerification || null;
  }

  
  async exportStorageState(sid) {
    const s = this.sessions.get(String(sid));
    if (!s || !s.context) return null;
    try {
      return await s.context.storageState();
    } catch { return null; }
  }

  
  async _applyStorageState(context, storageState) {
    if (!storageState || !Array.isArray(storageState.cookies)) return;
    try {
      await context.addCookies(storageState.cookies);
    } catch {}
    
    
  }

  // Export a Chromium session's cookies (and its exact user-agent) into the
  // linked fast-proxy session. Called on navigation, on session close, and —
  // critically — when a security verification clears: the clearance cookies
  // the user just earned in real Chromium carry over to the fast proxy, and
  // the proxy then sends the SAME user-agent the check was solved with.
  async #exportSessionState(session) {
    if (!this.onStorageState || !session?.proxySessionId) return;
    try {
      const state = await session.context.storageState();
      const ua = await session.page.evaluate(() => navigator.userAgent).catch(() => '');
      this.onStorageState(session.proxySessionId, state, ua || '');
    } catch {}
  }

  // Re-check a session parked in VERIFICATION_REQUIRED. The fast-proxy UI
  // polls GET /api/browser/session/:id; this lets the server notice the
  // moment the user finishes the check (even when the page self-redirects
  // with no further input events), flip the status back to NORMAL, and sync
  // the freshly-earned cookies into the proxy session.
  async refreshVerification(sid) {
    const s = this.get(sid);
    if (s.status !== 'VERIFICATION_REQUIRED') return this.public(s);
    const challenge = await this.detectVerification(s.page);
    if (!challenge) {
      s.status = 'NORMAL';
      s.verification = null;
      s.canonicalUrl = safeUrl(s.page.url()) || s.canonicalUrl;
      s.title = await s.page.title().catch(() => s.title || '');
      await this.capture(s, true);
      await this.#exportSessionState(s);
    }
    return this.public(s);
  }

  // Connect to an external Chromium host over the Chrome DevTools Protocol.
  // Supports ws(s):// endpoints (Browserless, Browserbase, Steel, chrome
  // --remote-debugging-port) and http(s):// endpoints that expose /json/version.
  async connectRemote() {
    const raw = String(this.cfg.browserBackendUrl || '').trim();
    if (!raw) return null;
    let endpoint = raw;
    try {
      if (/^https?:\/\//i.test(raw)) {
        // Append /json/version to the path while keeping any query string
        // (providers like Browserless put the token in ?token=...).
        const discovery = new URL(raw);
        discovery.pathname = (discovery.pathname.replace(/\/+$/, '') || '') + '/json/version';
        const info = await fetch(discovery.href, { signal: AbortSignal.timeout(10 * 1000) });
        if (!info.ok) throw new Error(`CDP discovery returned HTTP ${info.status}`);
        const meta = await info.json();
        const ws = meta.webSocketDebuggerUrl || meta.webSocketUrl || '';
        if (!ws) throw new Error('CDP discovery response had no websocket endpoint');
        endpoint = ws;
      }
    } catch (e) {
      this.log('warn', 'BROWSER', `Remote Chromium discovery failed (${e.message}); falling back to local launch.`);
      return null;
    }
    try {
      const browser = await this.playwright.chromium.connectOverCDP(endpoint, {
        timeout: Math.max(5 * 1000, Number(this.cfg.browserBackendConnectTimeoutMs) || 30 * 1000)
      });
      this.browser = browser;
      this.backend = 'remote-cdp';
      this.browserMajor = undefined;
      const disconnected = browser;
      disconnected.on?.('disconnected', () => {
        if (this.browser !== disconnected) return;
        const lost = [...this.sessions.values()];
        this.browser = null;
        this.playwright = null;
        this.browserMajor = undefined;
        this.sessions.clear();
        for (const session of lost) {
          session.status = 'ERROR';
          session.error = 'Remote Chromium disconnected.';
          if (this.onCrash) try { this.onCrash(session, 'browser_disconnect'); } catch {}
        }
        this.log('warn', 'BROWSER', `Remote Chromium disconnected; cleared ${lost.length} browser session(s).`);
      });
      this.log('info', 'BROWSER', 'Chromium engine connected to remote provider over CDP.');
      return browser;
    } catch (e) {
      this.log('warn', 'BROWSER', `Remote Chromium connect failed (${e.message}); falling back to local launch.`);
      return null;
    }
  }

  // The flags a session's Chromium is started with. Shared by the pooled
  // browser and the dedicated (extension) browser so both behave the same.
  launchArgs() {
    return [
      '--disable-dev-shm-usage',
      // A real Chrome build that does not advertise automation is far
      // less likely to be served a managed challenge at all.
      '--disable-blink-features=AutomationControlled',

      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-sync',
      '--no-first-run',
      // Streamed pages are often hidden/occluded from Chromium's point of
      // view; without these, timers, rAF and video decode get throttled.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      // Keep memory bounded on small hosts so heavy WebGL games (poxel.io etc.)
      // don't take the whole lane down with an OOM.
      '--renderer-process-limit=2',
      '--disable-features=IsolateOrigins,site-per-process,TranslateUI,BackForwardCache',
      '--disable-site-isolation-trials',
      '--js-flags=--max-old-space-size=384',
      '--disk-cache-size=1',
      '--media-cache-size=1',
      // No GPU in the container: use software GL so WebGL pages render.
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      ...(this.cfg.leanMode ? [
        '--disable-gpu',
        '--disable-extensions',
        '--disable-print-preview'
      ] : [])
    ];
  }

  async ensureBrowser() {
    if (this.cfg.browserEnabled === false) {
      throw Object.assign(new Error('Chromium is disabled. Set VEYRA_CHROMIUM_ENABLED=true to opt in.'), { code: 'BROWSER_ENGINE_UNAVAILABLE' });
    }
    if (this.browser && this.browser.isConnected?.() === false) {
      // The Chromium process died (usually an OOM kill on a small instance).
      // Drop the dead handle so the caller relaunches instead of failing with
      // "Target page, context or browser has been closed".
      this.browser = null;
      this.playwright = null;
      this.browserMajor = undefined;
      this.sessions.clear();
    }
    if (this.browser) return this.browser;
    if (this.startPromise) return this.startPromise;
    const startAt = Date.now();
    this.startPromise = (async () => {
      try {
        if (this.cfg.playwrightBrowsersPath != null) process.env.PLAYWRIGHT_BROWSERS_PATH = String(this.cfg.playwrightBrowsersPath);
        this.playwright = require('playwright');
        // Remote Chromium over CDP: run the browser OUTSIDE this server on a
        // dedicated browser provider (Browserless, Browserbase, Steel, a
        // self-hosted Chrome, ...). This keeps Render's CPU/RAM free for the
        // proxy lane and makes the browser lane dramatically faster.
        if (this.cfg.browserBackend === 'remote' && this.cfg.browserBackendUrl) {
          const connected = await this.connectRemote();
          if (connected) return connected;
        }
        const executable = resolveChromiumExecutable(this.playwright);
        if (!executable) {
          throw Object.assign(new Error('Chromium executable is not installed in the deployment image. Run npx playwright install chromium during the build, set BROWSER_EXECUTABLE_PATH, or point BROWSER_BACKEND_URL at a remote Chromium.'), { code: 'BROWSER_ENGINE_UNAVAILABLE' });
        }
        this.browser = await this.playwright.chromium.launch({
          headless: this.cfg.browserHeadless !== false,
          executablePath: executable,
          args: this.launchArgs()
        });
        const launchedBrowser = this.browser;
        launchedBrowser.on?.('disconnected', () => {
          if (this.browser !== launchedBrowser) return;
          const lost = [...this.sessions.values()];
          this.browser = null;
          this.playwright = null;
          this.browserMajor = undefined;
          let cleared = 0;
          for (const session of lost) {
            // A session that asked for extensions runs in its own Chromium, so
            // the pooled browser dying says nothing about it. Dropping it here
            // would orphan that process and its profile.
            if (session.dedicatedBrowser) continue;
            this.sessions.delete(session.id);
            cleared += 1;
            session.status = 'ERROR';
            session.error = 'Chromium disconnected unexpectedly.';
            session.screenshot = null;
            
            if (this.onStorageState && session.proxySessionId) {
              try { this.onStorageState(session.proxySessionId, { cookies: [], origins: [] }); } catch {}
            }
            
            if (this.onCrash) try { this.onCrash(session, 'browser_disconnect'); } catch {}
          }
          if (cleared) this.log('warn', 'BROWSER', `Chromium disconnected unexpectedly; cleared ${cleared} browser session(s).`);
        });
        const elapsed = Date.now() - startAt;
        this.metrics.browserStarts += 1;
        this.metrics.browserStartTotalMs += elapsed;
        this.metrics.lastBrowserStartMs = elapsed;
        this.log('info', 'BROWSER', `Chromium browser engine started in ${elapsed}ms.`);
        return this.browser;
      } catch (e) {
        this.log('warn', 'BROWSER', `Chromium unavailable: ${e.message}`);
        this.browser = null;
        throw Object.assign(new Error(`Browser engine unavailable: ${e.message}`), { code: 'BROWSER_ENGINE_UNAVAILABLE' });
      } finally {
        this.startPromise = null;
      }
    })();
    return this.startPromise;
  }

  capacity() {
    return {
      sessions: this.sessions.size,
      creating: this.creatingSessions,
      maxSessions: this.cfg.maxBrowserSessions,
      pages: [...this.sessions.values()].reduce((n, s) => n + s.pages.size, 0),
      maxPages: this.cfg.maxBrowserPages,
      contexts: this.sessions.size,
      maxContexts: this.cfg.maxBrowserContexts
    };
  }

  get(sid) {
    const s = this.sessions.get(String(sid));
    if (!s) throw Object.assign(new Error('Browser session not found.'), { code: 'BROWSER_SESSION_NOT_FOUND' });
    s.lastUsed = Date.now();
    return s;
  }

  renewLease(sid, reason = 'heartbeat') {
    const s = this.get(sid);
    const nowMs = Date.now();
    const leaseMs = Math.max(30000, Number(this.cfg.browserLeaseMs) || 90000);
    s.leaseLastSeen = nowMs;
    s.leaseExpiresAt = nowMs + leaseMs;
    s.leaseReason = String(reason || 'activity').slice(0, 40);
    this.metrics.heartbeats += reason === 'heartbeat' ? 1 : 0;
    this.metrics.leaseRenewals += 1;
    return s;
  }

  getByTabId(tabId) {
    const needle = String(tabId || '');
    if (!needle) return null;
    for (const session of this.sessions.values()) if (session.tabId === needle) return session;
    return null;
  }

  
  
  
  
  async create(tabId, target, jobId = '', vpnProfile = null, extra = {}) {
    const url = safeUrl(target);
    if (!url) throw Object.assign(new Error('Invalid HTTP(S) browser URL.'), { code: 'INVALID_URL' });
    await this.assertPublicUrl(url);

    const existing = this.getByTabId(tabId);
    if (existing) {
      const existingVpn = existing.vpnProfileId || null;
      const requestedVpn = vpnProfile?.id || vpnProfile?.profileId || null;
      if (existingVpn === requestedVpn) {
        existing.jobId = String(jobId || existing.jobId || '');
        // A reused tab keeps its live page, but the calling tab now owns a new
        // proxy session. Frames/screenshots are gated on this id, so leaving
        // the old one behind made the stream 404 forever ("Starting Chromium…").
        if (extra.proxySessionId) existing.proxySessionId = String(extra.proxySessionId);
        if (existing.status === 'ERROR') { existing.status = 'NORMAL'; existing.error = ''; }
        const navigation = this.navigateSession(existing, url, { fast: !!extra.fastStart, capture: extra.captureOnNavigate });
        // A reused tab must not hold the POST open either. A Cloudflare hold on
        // the new URL used to stall the response for the whole navigation
        // budget, so the caller timed out and deleted a perfectly good session.
        if (extra.awaitNavigation === false) {
          existing.status = 'LOADING';
          existing.navigationActive = true;
          existing.navigationStartedAt = Date.now();
          navigation.catch(() => {});
          return this.public(existing);
        }
        await navigation;
        return this.public(existing);
      }
      await this.stop(existing.id).catch(() => {});
    }

    if (this.sessions.size + this.creatingSessions >= this.cfg.maxBrowserSessions) {
      const candidates = [...this.sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed);
      // A hung navigation owns a slot it can never use; reclaim it before
      // reporting the engine as full.
      const stuck = candidates.find(s => s.navigationActive && Date.now() - (s.navigationStartedAt || s.lastUsed) > 45000);
      if (stuck) await this.stop(stuck.id).catch(() => {});
      // A dedicated lane runs a single session, so waiting out an idle delay
      // just wedges the new tab. Reclaim the least-recently-used page that is
      // not currently navigating; a session that is navigating keeps its slot.
      const reusable = candidates.find(s => !s.navigationActive);
      if (reusable && this.cfg.browserEvictIdleOnCapacity) await this.stop(reusable.id).catch(() => {});
      if (this.sessions.size + this.creatingSessions >= this.cfg.maxBrowserSessions) {
        throw Object.assign(new Error('Browser session capacity is full; this tab will continue with FAST_PROXY.'), { code: 'BROWSER_CAPACITY' });
      }
    }

    this.creatingSessions += 1;
    try {
      const browser = await this.ensureBrowser();
      const contextOptions = {
        acceptDownloads: true,
        viewport: { width: 1365, height: 820 },
        serviceWorkers: 'allow'
      };
      // Sites like MSN bot-wall the default "HeadlessChrome/x.y" user agent and
      // redirect to sign-in walls. Present the real desktop Chrome identity
      // (version taken from the launched browser) so streamed pages behave like
      // a normal visitor.
      let major = this.browserMajor;
      if (major === undefined) {
        try {
          const version = (await browser.version()) || '';
          major = /^(\d+)/.exec(version)?.[1] || '';
        } catch { major = ''; }
        this.browserMajor = major;
      }
      if (major) contextOptions.userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
      contextOptions.locale = contextOptions.locale || 'en-US';
      // Client Hints travel on the request too; server-side bot rules compare
      // them with the UA, so advertise the same Chrome build there.
      if (major) contextOptions.extraHTTPHeaders = {
        'sec-ch-ua': `"Not)A;Brand";v="8", "Chromium";v="${major}", "Google Chrome";v="${major}"`,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"'
      };
      if (vpnProfile?.proxy) {
        contextOptions.proxy = { ...vpnProfile.proxy };
        const hints = vpnProfile.contextHints || {};
        if (hints.timezoneId) contextOptions.timezoneId = hints.timezoneId;
        if (hints.locale) contextOptions.locale = hints.locale;
      } else if (vpnProfile?.server) {
        contextOptions.proxy = { server: vpnProfile.server };
        if (vpnProfile.username) contextOptions.proxy.username = vpnProfile.username;
        if (vpnProfile.password) contextOptions.proxy.password = vpnProfile.password;
        if (vpnProfile.bypass) contextOptions.proxy.bypass = vpnProfile.bypass;
      }

      
      contextOptions.bypassCSP = true;
      
      if (extra.storageState) {
        contextOptions.storageState = extra.storageState;
      }
      // Chrome extensions only run in a persistent profile, and Playwright's
      // pooled browser hands out incognito contexts that ignore them. A session
      // that asked for extensions therefore gets its own Chromium: same flags,
      // same fingerprint masks, plus --load-extension. The profile lives in a
      // temp directory and is removed when the session stops.
      let extensionDirs = Array.isArray(extra.extensionDirs)
        ? extra.extensionDirs.filter(dir => typeof dir === 'string' && dir).slice(0, 8)
        : [];
      let context = null;
      let page = null;
      let dedicated = null;
      let profileDir = '';
      // Extensions are a bonus, never a reason to lose the tab. A deployment
      // that only has chrome-headless-shell, or a remote browser backend with
      // no local binary, falls back to a normal context and reports why.
      let extensionFailure = '';
      try {
        if (extensionDirs.length) {
          try {
            const executable = resolveChromiumExecutable(this.playwright);
            if (executable && /headless[_-]?shell|chrome-headless-shell/i.test(executable)) {
              throw Object.assign(new Error('Chrome extensions need a full Chrome or Chromium build; this deployment only has chrome-headless-shell. Install Chromium with `npx playwright install chromium` or set BROWSER_EXECUTABLE_PATH.'), { code: 'BROWSER_EXTENSION_UNAVAILABLE' });
            }
            profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-ext-profile-'));
            const args = this.launchArgs().filter(arg => arg !== '--disable-extensions');
            args.push(`--disable-extensions-except=${extensionDirs.join(',')}`);
            args.push(`--load-extension=${extensionDirs.join(',')}`);
            const persistentOptions = { ...contextOptions };
            delete persistentOptions.storageState;
            context = await this.playwright.chromium.launchPersistentContext(profileDir, {
              headless: this.cfg.browserHeadless !== false,
              ...(executable ? { executablePath: executable } : {}),
              args,
              ...persistentOptions
            });
            dedicated = context.browser();
            this.dedicatedBrowsers.add(dedicated);
            page = context.pages()[0] || await context.newPage();
            this.log('info', 'BROWSER', `Chromium started with ${extensionDirs.length} extension(s) loaded natively.`);
          } catch (extensionError) {
            if (context) await context.close().catch(() => {});
            context = null;
            dedicated = null;
            page = null;
            if (profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {} }
            profileDir = '';
            extensionFailure = extensionError.message || 'Chrome extensions could not be loaded.';
            extensionDirs = [];
            this.log('warn', 'BROWSER', `Running without Chrome extensions: ${extensionFailure}`);
          }
        }
        if (!context) context = await browser.newContext(contextOptions);
        // Playwright leaves navigator.webdriver=true and a bare window.chrome,
        // which challenge pages (Cloudflare, OpenAI login) use to escalate to an
        // interactive check. Mask those tells for a normal browser fingerprint.
        await context.addInitScript((major) => {
          try {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
            if (!window.chrome) window.chrome = { runtime: {} };
            Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
            Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
            Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
            Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
            // The UA string says Chrome but Client Hints still advertise
            // HeadlessChrome, which is a reliable bot signal for Turnstile.
            const brands = [
              { brand: 'Not)A;Brand', version: '8' },
              { brand: 'Chromium', version: String(major) },
              { brand: 'Google Chrome', version: String(major) }
            ];
            Object.defineProperty(Navigator.prototype, 'userAgentData', {
              get: () => ({ brands, mobile: false, platform: 'Windows', getHighEntropyValues: async () => ({ brands, mobile: false, platform: 'Windows', platformVersion: '10.0.0', architecture: 'x86', model: '', uaFullVersion: `${major}.0.0.0` }) })
            });
          } catch {}
        }, String(major || 131)).catch(() => {});
        await context.route('**/*', async route => {
          const targetUrl = route.request().url();
          try {
            const u = new URL(targetUrl);
            if (/^(https?|wss?):$/i.test(u.protocol)) {
              const check = u.protocol === 'wss:' ? `https://${u.host}${u.pathname}${u.search}` : targetUrl;
              await this.assertPublicUrl(check);
            }
          } catch (e) {
            if (/^(https?|wss?):/i.test(targetUrl)) return route.abort('blockedbyclient');
          }
          return route.continue();
        });
        if (!page) page = await context.newPage();
      } catch (e) {
        await context?.close().catch(() => {});
        if (profileDir) try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
        throw e;
      }
      const sid = id('bs');
      const session = {
        id: sid,
        tabId: String(tabId || ''),
        jobId: String(jobId || ''),
        context,
        page,
        dedicatedBrowser: dedicated || null,
        profileDir,
        extensions: extensionDirs,
        extensionFailure,
        createdAt: Date.now(),
        lastUsed: Date.now(),
        leaseLastSeen: Date.now(),
        leaseExpiresAt: Date.now() + Math.max(30000, Number(this.cfg.browserLeaseMs) || 90000),
        leaseReason: 'create',
        stopReason: '',
        canonicalUrl: url,
        title: '',
        status: 'LOADING',
        error: '',
        verification: null,
        vpnProfileId: vpnProfile?.id || vpnProfile?.profileId || null,
        proxySessionId: String(extra.proxySessionId || ''),
        navigationActive: false,
        console: [],
        network: [],
        downloads: [],
        pages: new Set([page]),
        requestSeq: 0,
        screenshot: null,
        screenshotAt: 0
      };
      this.sessions.set(sid, session);
      this.metrics.created += 1;
      this.attachPage(session, page);
      const finishNavigation = async () => {
        try {
          await this.navigateSession(session, url, { fast: !!extra.fastStart, capture: extra.captureOnNavigate });
          return this.public(session);
        } catch (e) {
          session.navigationActive = false;
          session.navigationStartedAt = 0;
          session.status = 'ERROR';
          session.error = e.message;
          return this.public(session);
        }
      };
      // Deferred mode hands the session back as soon as Chromium owns the
      // page and lets the first navigation finish in the background. Waiting
      // on it here meant a cold start or a Cloudflare hold blocked the POST
      // past the client's timeout, orphaning the session and wedging the slot.
      if (extra.awaitNavigation === false) {
        void finishNavigation();
        return this.public(session);
      }
      return await finishNavigation();
    } catch (e) {
      throw e;
    } finally {
      this.creatingSessions = Math.max(0, this.creatingSessions - 1);
    }
  }

  attachPage(session, page) {
    page.on('console', msg => this.pushConsole(session, msg.type(), msg.text()));
    page.on('pageerror', err => this.pushConsole(session, 'error', err?.message || String(err)));
    page.on?.('crash', () => {
      this.metrics.pageCrashes += 1;
      session.status = 'ERROR';
      session.error = 'Chromium page crashed.';
      session.screenshot = null;
      this.pushConsole(session, 'error', 'Chromium page crashed; the page will be recovered on the next navigation.');
      
      if (this.onCrash) try { this.onCrash(session, 'page_crash'); } catch {}
    });
    page.on('requestfailed', req => this.pushNetwork(session, {
      type: 'requestfailed', method: req.method(), url: sanitizeUrl(req.url()), error: req.failure()?.errorText || 'request failed', resourceType: req.resourceType()
    }));
    page.on('response', response => {
      const req = response.request();
      const safe = sanitizeUrl(response.url());
      this.pushNetwork(session, {
        type: 'response', method: req.method(), url: safe, status: response.status(), resourceType: req.resourceType(), headers: sanitizeHeaderMap(response.headers())
      });
      if (req.method() === 'GET' && response.status() < 400 && safe) {
        try { this.discover(session, { url: new URL(response.url()).href, type: req.resourceType(), status: response.status(), method: req.method() }); } catch {}
      }
    });
    page.on('request', req => {
      const row = { type: 'request', method: req.method(), url: sanitizeUrl(req.url()), resourceType: req.resourceType(), requestHeaders: {} };
      this.pushNetwork(session, row);
      
      
      void req.allHeaders?.().then(h => { row.requestHeaders = sanitizeRequestWarmHeaders(h); }).catch(() => {});
    });
    page.on('framenavigated', frame => {
      if (page === session.page && frame === page.mainFrame()) {
        session.canonicalUrl = safeUrl(frame.url()) || session.canonicalUrl;
        session.lastUsed = Date.now();
      }
    });
    page.on('download', download => {
      const item = { id: id('dl'), filename: download.suggestedFilename(), url: sanitizeUrl(download.url()), state: 'started', startedAt: now(), path: null };
      session.downloads.unshift(item);
      while (session.downloads.length > 50) session.downloads.pop();
      download.path().then(p => {
        item.path = p; item.state = 'complete'; item.completedAt = now();
      }).catch(e => {
        item.state = 'error'; item.error = e.message;
      });
    });
    page.on('popup', popup => {
      if (session.pages.size >= this.cfg.maxBrowserPages) {
        popup.close().catch(() => {});
        this.pushConsole(session, 'warn', 'Popup blocked: browser page capacity reached.');
        return;
      }
      session.pages.add(popup);
      this.attachPage(session, popup);
      // The streamed surface and all input target session.page: follow the
      // popup so a window the site actually needs (OAuth, launcher, auth) is
      // visible and clickable instead of opening invisibly in the background.
      followPopupWhenReady(session, page, popup);
      this.pushConsole(session, 'info', `Popup opened: ${sanitizeUrl(popup.url()) || 'new page'}`);
    });
    page.on('close', () => {
      // When the active page closes (an auth popup finishing), hand control
      // back to the opener instead of leaving session.page on a dead page.
      const wasActive = session.page === page;
      const next = restoreAfterClose(session, page);
      if (wasActive && next) this.pushConsole(session, 'info', `Popup closed; back on ${sanitizeUrl(next.url()) || 'the previous page'}.`);
    });
  }

  pushConsole(session, level, message) {
    session.lastUsed = Date.now();
    session.console.push({ time: now(), level, message: String(message).slice(0, 4000) });
    if (session.console.length > 300) session.console.splice(0, session.console.length - 300);
  }

  pushNetwork(session, row) {
    session.lastUsed = Date.now();
    session.network.push({ time: now(), ...row });
    if (session.network.length > 600) session.network.splice(0, session.network.length - 600);
  }

  /**
   * Races a promise against a hard deadline. Chromium calls such as
   * page.title(), page.evaluate() or page.screenshot() can hang forever when a
   * page's main thread is wedged. An unbounded await there leaves the session
   * stuck in LOADING with navigationActive=true, which permanently blocks the
   * only browser slot on a small instance.
   */
  withDeadline(promise, ms, label = 'Chromium step') {
    const budget = Math.max(250, Number(ms) || 5000);
    let timer;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${Math.round(budget / 1000)}s.`), { code: 'BROWSER_STEP_TIMEOUT' })), budget);
      if (timer.unref) timer.unref();
    });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
  }

  async navigateSession(session, target, options = {}) {
    const url = safeUrl(target);
    if (!url) throw Object.assign(new Error('Invalid browser URL.'), { code: 'INVALID_URL' });
    await this.assertPublicUrl(url);
    session.status = 'LOADING';
    session.navigationActive = true;
    session.navigationStartedAt = Date.now();
    session.error = '';
    session.verification = null;
    session.screenshot = null;
    session.lastUsed = Date.now();
    const navigationStartedAt = Date.now();
    // Handing back a snapshot taken before the finally block cleared
    // navigationActive made callers see "still navigating" for a settled page
    // (and vice versa on deferred creates), so settle explicitly instead.
    const settled = () => {
      session.navigationActive = false;
      session.navigationStartedAt = 0;
      session.lastUsed = Date.now();
      return this.public(session);
    };
    try {
      await this.withDeadline(this.performNavigation(session, url, options), options.fast ? 30000 : 50000, 'Chromium navigation');
      const elapsed = Date.now() - navigationStartedAt;
      this.metrics.navigations += 1;
      this.metrics.navigationTotalMs += elapsed;
      this.metrics.lastNavigationMs = elapsed;
      return settled();
    } catch (e) {
      this.metrics.navigationErrors += 1;
      if (e?.code === 'BROWSER_STEP_TIMEOUT') {
        // Something on the page is still fetching slowly. Keep whatever was
        // captured so the tab shows real content instead of an error card.
        session.status = 'NORMAL';
        session.error = 'Page is still loading slowly; some resources have not finished.';
        this.pushConsole(session, 'warn', session.error);
        return settled();
      }
      session.status = 'ERROR';
      session.error = e?.message || 'Chromium navigation failed.';
      session.screenshot = null;
      throw Object.assign(new Error(session.error), { code: e?.code || (/timeout/i.test(session.error) ? 'BROWSER_NAVIGATION_TIMEOUT' : 'BROWSER_NAVIGATION_ERROR'), cause: e });
    } finally {
      session.navigationActive = false;
      session.navigationStartedAt = 0;
      session.lastUsed = Date.now();
    }
  }

  async performNavigation(session, url, options = {}) {
    let response;
    try {
      response = await session.page.goto(url, {
        waitUntil: 'commit',
        timeout: this.cfg.browserNavigationTimeoutMs
      });
    } catch (gotoError) {
      const current = safeUrl(session.page.url());
      const message = String(gotoError?.message || '');
      if (!current || current === 'about:blank') throw gotoError;
      if (/ERR_ABORTED/i.test(message)) {
        this.pushConsole(session, 'info', `Navigation reported ERR_ABORTED after document handoff; continuing with ${sanitizeUrl(current)}`);
      } else {
        let sameTarget = false;
        try {
          const actual = new URL(current), expected = new URL(url);
          sameTarget = actual.origin === expected.origin && actual.pathname === expected.pathname;
        } catch {}
        if (!/timeout/i.test(message) || !sameTarget) throw gotoError;
        this.pushConsole(session, 'warn', `Navigation timed out after reaching ${sanitizeUrl(current)}; keeping the partial page available for challenge verification.`);
      }
    }
    await session.page.waitForLoadState('domcontentloaded', { timeout: Math.min(8000, this.cfg.browserPageTimeoutMs) }).catch(() => {});
    await session.page.waitForLoadState('load', { timeout: options.fast ? 1800 : Math.min(4000, this.cfg.browserPageTimeoutMs) }).catch(() => {});
    session.canonicalUrl = safeUrl(session.page.url()) || url;
    session.title = await this.withDeadline(session.page.title(), 4000, 'Reading the page title').catch(() => session.title || '');
    const challenge = await this.withDeadline(this.detectVerification(session.page, session.title), 6000, 'Detecting a security check').catch(() => null);
    if (challenge) {
      session.status = 'VERIFICATION_REQUIRED';
      session.verification = challenge;
      if (this.onVerification) try { this.onVerification(session, challenge); } catch {}
    } else {
      session.status = 'NORMAL';
    }
    if (response && response.status() >= 400 && !challenge) session.error = `HTTP ${response.status()}`;
    // Bootstrap-only sessions exist to establish cookies and hand the tab to
    // the fast proxy. A JPEG encode on a 0.15-CPU lane costs seconds and can
    // time out twice over (Playwright then CDP), which held navigationActive
    // true for ~30s and blocked the handoff entirely.
    if (options.capture !== false) await this.capture(session, true);
    await this.#exportSessionState(session);
    return this.public(session);
  }

  async renderedContent(sid, timeoutMs = 1800) {
    const s = this.get(sid);
    if (!s?.page) throw Object.assign(new Error('Browser session is unavailable.'), { code: 'BROWSER_SESSION_NOT_FOUND' });
    s.lastUsed = Date.now();
    const html = await Promise.race([
      s.page.content(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Rendered content snapshot timed out.')), Math.max(500, Number(timeoutMs) || 1800)))
    ]);
    return { html: String(html || ''), url: safeUrl(s.page.url()) || s.canonicalUrl, title: await s.page.title().catch(() => s.title || '') };
  }

  async detectVerification(page, knownTitle = null) {
    try {
      const url = page.url();
      const title = knownTitle == null ? await page.title().catch(() => '') : String(knownTitle);
      const text = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
      const signal = /captcha|verify you are human|security verification|attention required|just a moment|checking your browser|challenge|robot check failed|couldn['’]t confirm.{0,80}robot|session wasn['’]t started/i;
      if (signal.test(url) || signal.test(title) || signal.test(text.slice(0, 12000))) return { url, title: String(title).slice(0, 200) };
    } catch {}
    return null;
  }

  async capture(session, force = false) {
    if (!force && session.screenshot && Date.now() - session.screenshotAt < 250) return session.screenshot;
    try {
      
      
      
      
      // Heavy pages (games, ad stacks) stall the encoder while webfonts load,
      // which used to hold the navigation open for the full 30s screenshot
      // timeout. A bounded capture keeps the tab responsive and leaves the
      // stream to fill in the picture.
      session.screenshot = await this.withDeadline(
        session.page.screenshot({ type: 'jpeg', quality: 80, timeout: 6000 }),
        6500,
        'Chromium screenshot'
      );
      session.screenshotAt = Date.now();
      return session.screenshot;
    } catch (e) {
      // Chat apps keep webfonts pending forever, which blocks Playwright's
      // screenshot forever. Grab the compositor's own frame instead.
      try {
        const cdp = await this.pageCdp(session);
        const shot = await this.withDeadline(
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }),
          6000,
          'Chromium capture'
        );
        session.screenshot = Buffer.from(shot.data, 'base64');
        session.screenshotAt = Date.now();
        session.error = '';
        return session.screenshot;
      } catch {
        session.error = e.message;
        return null;
      }
    }
  }

  async pageCdp(session) {
    if (session.cdp && session.cdpPage === session.page) return session.cdp;
    const cdp = await session.page.context().newCDPSession(session.page);
    session.cdp = cdp;
    session.cdpPage = session.page;
    return cdp;
  }

  /**
   * DevTools for a Chromium-lane tab.
   *
   * The Fast Proxy answers DevTools calls with the in-page runtime in
   * devtools-bridge.js; a streamed Chromium tab has no such channel, which is
   * why the panel used to sit empty. The same runtime is installed into the
   * remote page instead, so Elements, Console, Network, Application, Styles
   * and the element picker behave identically in both lanes.
   */
  async devtools(sid, method, params = {}) {
    const session = this.get(sid);
    const page = session.page;
    if (!page || page.isClosed?.()) throw Object.assign(new Error('This Chromium tab has no live page.'), { code: 'BROWSER_PAGE_CLOSED' });
    // The Console and Network panels poll this while a remote tab is open.
    // Chromium already records both streams for the session, so serve them
    // from there instead of installing another observer in the page.
    if (method === 'logs.get') {
      return {
        console: session.console.map(row => ({ time: row.time, level: row.level, message: row.message, url: row.url || '', line: row.line || 0, column: row.column || 0 })),
        network: session.network.map(row => ({ type: row.type, method: row.method, url: row.url, status: row.status || 0, resourceType: row.resourceType || '', headers: row.headers || {}, error: row.error || undefined, time: row.time }))
      };
    }
    let installed = false;
    try { installed = await page.evaluate(() => !!(window.__veyraDevtools && window.__veyraDevtools.call)); } catch {}
    if (!installed) {
      const { source } = require('./devtools-bridge');
      try { await page.addScriptTag({ content: source }); } catch (e) {
        throw Object.assign(new Error(`DevTools could not attach to this page: ${e.message}`), { code: 'BROWSER_DEVTOOLS_UNAVAILABLE' });
      }
      await page.evaluate(() => { if (!window.__veyraDevtools && typeof window.installVeyraDevtools === 'function') window.installVeyraDevtools(); }).catch(() => {});
    }
    const outcome = await page.evaluate(async ([m, p]) => {
      try {
        const bridge = window.__veyraDevtools;
        if (!bridge || typeof bridge.call !== 'function') return { ok: false, error: 'The DevTools runtime did not start on this page.' };
        const value = await bridge.call(m, p);
        return { ok: true, result: value === undefined ? null : value };
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e) };
      }
    }, [String(method || ''), params && typeof params === 'object' ? params : {}]);
    if (!outcome || outcome.ok !== true) {
      throw Object.assign(new Error(outcome && outcome.error ? outcome.error : 'DevTools call failed.'), { code: 'BROWSER_DEVTOOLS_ERROR' });
    }
    session.lastUsed = Date.now();
    return outcome.result;
  }

  async input(sid, action, { interactive = false } = {}) {
    const s = this.get(sid), p = s.page;
    if (s.status === 'CLOSED') throw new Error('Browser session is closed.');
    s.lastUsed = Date.now();
    const wasVerifying = s.status === 'VERIFICATION_REQUIRED';
    const kind = String(action?.type || '');
    const live = interactive && s.frameLease?.active && s.status === 'NORMAL' && !s.navigationActive;
    
    
    
    if (kind === 'click') {
      await p.mouse.move(Number(action.x) || 0, Number(action.y) || 0, { steps: live ? 1 : 5 });
      await p.mouse.click(Number(action.x) || 0, Number(action.y) || 0, { button: action.button || 'left' });
    }
    else if (kind === 'dblclick') await p.mouse.dblclick(Number(action.x) || 0, Number(action.y) || 0);
    else if (kind === 'wheel') await p.mouse.wheel(Number(action.deltaX) || 0, Number(action.deltaY) || 0);
    else if (kind === 'type') await p.keyboard.insertText(String(action.text || '').slice(0, 10000));
    else if (kind === 'key') await p.keyboard.press(String(action.key || '').slice(0, 100));
    else if (kind === 'hover') await p.mouse.move(Number(action.x) || 0, Number(action.y) || 0, { steps: 5 });
    else throw new Error('Unsupported browser input action.');
    if (live) {
      // Render updates come from screencast events. Avoid a timed sleep,
      // screenshot and repeated metadata reads for each input.
      s.checkAfterInput = true;
      return this.summary(s);
    }
    
    
    
    // Input events already reach Chromium synchronously. A short settling
    // window is enough for SPA click handlers and avoids adding 200ms to
    // every keyboard/click request when the live stream is unavailable.
    await new Promise(r => setTimeout(r, 50));
    s.canonicalUrl = safeUrl(p.url()) || s.canonicalUrl;
    s.title = await p.title().catch(() => s.title || '');
    const challenge = await this.detectVerification(p);
    s.status = challenge ? 'VERIFICATION_REQUIRED' : 'NORMAL';
    s.verification = challenge;
    await this.capture(s, true);
    // The user just finished a security check in real Chromium — sync the
    // clearance cookies + user-agent into the fast-proxy session right away.
    if (wasVerifying && !challenge) await this.#exportSessionState(s);
    return this.public(s);
  }

  async inspect(sid, x, y) {
    const s = this.get(sid);
    return s.page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const attrs = Object.fromEntries([...el.attributes].slice(0, 80).map(a => [a.name, a.value]));
      const cs = getComputedStyle(el), styles = {};
      for (const k of ['display','position','color','backgroundColor','fontSize','fontFamily','fontWeight','margin','padding','width','height','overflow','zIndex']) styles[k] = cs[k];
      const r = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(), id: el.id || '',
        classes: el.className && typeof el.className === 'string' ? el.className : '', attrs,
        outerHTML: el.outerHTML.slice(0, 30000), text: (el.textContent || '').slice(0, 5000),
        styles, computed: styles, rect: { x: r.x, y: r.y, width: r.width, height: r.height },
        scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight, pageUrl: location.href
      };
    }, { x: Number(x) || 0, y: Number(y) || 0 });
  }

  async history(sid, direction) {
    const s = this.get(sid), p = s.page;
    if (direction === 'back') await p.goBack({ waitUntil: 'domcontentloaded', timeout: this.cfg.browserNavigationTimeoutMs }).catch(() => {});
    else if (direction === 'forward') await p.goForward({ waitUntil: 'domcontentloaded', timeout: this.cfg.browserNavigationTimeoutMs }).catch(() => {});
    else await p.reload({ waitUntil: 'domcontentloaded', timeout: this.cfg.browserNavigationTimeoutMs }).catch(() => {});
    s.canonicalUrl = safeUrl(p.url()) || s.canonicalUrl;
    s.title = await p.title().catch(() => s.title || '');
    const c = await this.detectVerification(p);
    s.status = c ? 'VERIFICATION_REQUIRED' : 'NORMAL';
    s.verification = c;
    await this.capture(s, true);
    return this.public(s);
  }

  async stop(sid, reason = 'explicit') {
    const s = this.get(sid);
    
    await this.#exportSessionState(s);
    s.status = 'CLOSED';
    s.stopReason = String(reason || 'explicit').slice(0, 40);
    this.metrics.stopped += 1;
    const metricKey = `stopped${s.stopReason[0]?.toUpperCase() || ''}${s.stopReason.slice(1)}`;
    if (Object.hasOwn(this.metrics, metricKey)) this.metrics[metricKey] += 1;
    clearTimeout(s.browserPoll);
    await s.context.close().catch(() => {});
    if (s.dedicatedBrowser) {
      try { await s.dedicatedBrowser.close(); } catch {}
      this.dedicatedBrowsers.delete(s.dedicatedBrowser);
    }
    if (s.profileDir) { try { fs.rmSync(s.profileDir, { recursive: true, force: true }); } catch {} }
    this.sessions.delete(String(sid));
    if (!this.sessions.size) this.lastSessionClosedAt = Date.now();
    // Never tear the browser down while a session is being created against it;
    // the new context would be built on a browser that is closing.
    if (!this.sessions.size && !this.creatingSessions && this.browser && !this.cfg.browserKeepWarm) {
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.playwright = null;
      this.log('info', 'BROWSER', 'Chromium browser engine stopped after the last session closed.');
    }
    return { ok: true };
  }

  async stopNavigation(sid) {
    const s = this.get(sid);
    await s.page.evaluate(() => window.stop()).catch(() => {});
    s.navigationActive = false;
    return this.public(s);
  }

  
  async stopForProxySession(proxySid) {
    let n = 0;
    for (const [sid, s] of this.sessions) if (proxySid && s.proxySessionId === proxySid) { await this.stop(sid, 'proxyExpired').catch(() => {}); n += 1; }
    return n;
  }

  
  async shedIdle(minIdleMs = 30000, reason = 'pressure') {
    let n = 0;
    const cutoff = Date.now() - minIdleMs;
    for (const [sid, s] of this.sessions) if (!s.navigationActive && s.lastUsed < cutoff && s.leaseExpiresAt <= Date.now()) { await this.stop(sid, reason).catch(() => {}); n += 1; }
    return n;
  }

  async expireIdle() {
    const nowMs = Date.now();
    
    
    if (!this.sessions.size && this.browser && this.cfg.browserKeepWarm && this.cfg.browserWarmIdleMs > 0 && this.lastSessionClosedAt && nowMs - this.lastSessionClosedAt > this.cfg.browserWarmIdleMs) {
      await this.browser.close().catch(() => {});
      this.browser = null; this.playwright = null;
      this.log('info', 'BROWSER', 'Chromium stopped after staying idle (BROWSER_WARM_IDLE_MS).');
    }
    const ttlCutoff = nowMs - this.cfg.browserSessionTtlMs;
    const stuckCutoff = nowMs - Math.max(45000, this.cfg.browserNavigationTimeoutMs * 3);
    for (const [sid, s] of this.sessions) {
      // A wedged page can keep navigationActive=true forever; without this the
      // stuck tab blocks every later handoff on a single-session instance.
      if (s.navigationActive && (s.navigationStartedAt || s.lastUsed) < stuckCutoff && s.leaseExpiresAt <= nowMs) {
        this.log('warn', 'BROWSER', `Reaping ${sid}: navigation stuck for ${Math.round((nowMs - (s.navigationStartedAt || s.lastUsed)) / 1000)}s.`);
        await this.stop(sid, 'leaseExpired').catch(() => {});
        continue;
      }
      if (!s.navigationActive && s.createdAt < ttlCutoff) {
        await this.stop(sid, 'sessionExpired').catch(() => {});
        continue;
      }
      if (!s.navigationActive && s.leaseExpiresAt <= nowMs) await this.stop(sid, 'leaseExpired').catch(() => {});
    }
  }

  async screenshot(sid) {
    const s = this.get(sid);
    if (s.screenshotPending) return s.screenshotPending;
    s.screenshotPending = this.capture(s, true).then(() => s.screenshot);
    try { return await s.screenshotPending; } finally { s.screenshotPending = null; }
  }

  async refreshInteractive(s) {
    if (s.metadataPending) return s.metadataPending;
    s.checkAfterInput = false;
    const page = s.page;
    s.metadataPending = (async () => {
      const title = await page.title().catch(() => s.title);
      const challenge = await this.detectVerification(page);
      if (s.page !== page || s.status !== 'NORMAL' || s.navigationActive) return;
      s.canonicalUrl = safeUrl(page.url()) || s.canonicalUrl;
      s.title = title;
      if (challenge) { s.status = 'VERIFICATION_REQUIRED'; s.verification = challenge; }
    })();
    try { await s.metadataPending; } finally { s.metadataPending = null; }
  }

  summary(s) {
    return {
      id: s.id,
      canonicalUrl: safeUrl(s.page?.url()) || s.canonicalUrl,
      title: s.title || '',
      status: s.status,
      navigationActive: !!s.navigationActive,
      navigationFailed: s.status === 'ERROR',
      readyForHandoff: s.status === 'NORMAL' && !s.navigationActive,
      lastError: s.error || ''
    };
  }

  public(s) {
    return {
      id: s.id,
      tabId: s.tabId,
      jobId: s.jobId,
      canonicalUrl: safeUrl(s.page?.url()) || s.canonicalUrl,
      title: s.title || '',
      status: s.status,
      error: s.error,
      verification: s.verification,
      createdAt: new Date(s.createdAt).toISOString(),
      lastUsed: new Date(s.lastUsed).toISOString(),
      console: s.console.slice(-80),
      network: s.network.slice(-120),
      downloads: s.downloads.slice(0, 50),
      vpnProfileId: s.vpnProfileId || null,
      capacity: this.capacity(),
      // The owning proxy session id is deliberately not returned: the caller
      // already has it, and echoing it turned this response into a way to
      // learn the browsing capability behind a tab.
      leaseLastSeen: new Date(s.leaseLastSeen || s.lastUsed).toISOString(),
      leaseExpiresAt: new Date(s.leaseExpiresAt || s.lastUsed).toISOString(),
      stopReason: s.stopReason || null,
      frameFirstFrameMs: Number.isFinite(s.frameFirstFrameMs) ? s.frameFirstFrameMs : null,
      // Readiness contract for callers that must not hand a tab to the proxy
      // (or read its cookies) until the Chromium side has settled.
      navigationActive: !!s.navigationActive,
      navigationFailed: s.status === 'ERROR',
      readyForHandoff: s.status === 'NORMAL' && !s.navigationActive && !s.navigationFailed
    };
  }

  status() {
    return {
      enabled: !!this.cfg.browserEnabled,
      available: !!this.browser,
      backend: this.backend,
      remoteConfigured: !!(this.cfg.browserBackend === 'remote' && this.cfg.browserBackendUrl),
      ...this.capacity(),
      sessionList: [...this.sessions.values()].map(s => ({
        id: s.id, tabId: s.tabId, proxySessionId: s.proxySessionId ? `${s.proxySessionId.slice(0, 6)}…` : null, url: safeUrl(s.page?.url()) || s.canonicalUrl,
        status: s.status, navigationActive: !!s.navigationActive, lastUsed: s.lastUsed,
        frameFirstFrameMs: Number.isFinite(s.frameFirstFrameMs) ? s.frameFirstFrameMs : null
        , leaseLastSeen: s.leaseLastSeen, leaseExpiresAt: s.leaseExpiresAt, stopReason: s.stopReason || null
      })),
      metrics: { ...this.metrics },
      timing: {
        averageBrowserStartMs: this.metrics.browserStarts ? Math.round(this.metrics.browserStartTotalMs / this.metrics.browserStarts) : null,
        averageNavigationMs: this.metrics.navigations ? Math.round(this.metrics.navigationTotalMs / this.metrics.navigations) : null,
        averageFirstFrameMs: this.metrics.frameStreams ? Math.round(this.metrics.frameFirstTotalMs / this.metrics.frameStreams) : null
      },
      leaseMs: Math.max(30000, Number(this.cfg.browserLeaseMs) || 90000)
    };
  }
}

module.exports = { BrowserEngine };
