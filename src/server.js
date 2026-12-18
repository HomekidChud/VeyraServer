const express = require("express");
const cors = require("cors");
const cheerio = require("cheerio");
const { parse: parseModuleImports } = require("es-module-lexer");
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { BrowserEngine } = require("./browser/browser-engine");
const chromiumExtensions = require("./browser/extensions");
const { blockPlaybackPopup } = require("./browser/popup-follow");
const { pageActionsRuntime } = require("./browser/page-actions-runtime");
const { VpnManager } = require("./network/vpn");
const { createShield } = require("./network/shield");
const { upstreamHeaderCapOptions } = require("./network/header-cap");
const { createWebSearch, GENERAL_ENGINES, WEB_FEED_STEP, WEB_FEED_INDEX_OFFSET, canonicalKey, rankResultsByRelevance, isTopicalResult, diversifyWebResults, minimumMatches } = require("./services/websearch");
const { languageTag, normalizeSearchText, unicodeWords } = require("./services/search-language");
const { walkSitemap, hasRel } = require("./services/crawl-sitemap");
const { india, indiaAffinity, isIndianProductUrl } = require("./services/search-region");
const { createVerticalSearch, TYPES: SEARCH_VERTICALS, lastVerticalPage, indexedWatchPage, safeUrl: verticalResultUrl } = require("./services/vertical-search");
const { createPublisherMedia } = require("./services/publisher-media");
const { merchantProductUrl, PRODUCT_BYTES } = require("./services/india-storefronts");
const { publicImageUrl, imageIdentity } = require("./services/crawl-page-data");
const { parseSiteScope, allowsSiteUrl } = require("./services/search-site-scope");
const { searchPrivacy, masksSearchScope, allowsSearchResult } = require("./services/search-privacy");
const { annotateMatchBatch, matchModelVersion } = require("./services/search-match");
const { createSourceSearch, defaultEvidence, sourcePageUrl } = require("./services/source-search");
const { referenceResults, navigationResult } = require("./services/reference-catalog");
const { installBrandRoutes, isReservedOriginPath, brandNotFoundHtml } = require("./services/brand");
const VEYRA_VERSION = require("../package.json").version;
const { SessionManager } = require("./core/session-manager");
const { AuthStore } = require("./core/auth");
const { AccessGate } = require("./core/access-gate");
const { AccessPolicy } = require("./core/access-policy");
const { WorkerPool } = require("./core/worker-pool");
const { MongoStore } = require("./core/mongo-store");
const { SubscriptionStore, SessionPolicyFile, planList, planKey } = require("./core/subscriptions");
const youtubeCompat = require("./browser/youtube");
const { watchVideo, installWatchPlayer } = require("./browser/youtube-watch-player");
const mediaErrors = require("./browser/media-errors");
const { watchEmptyProxyShell, announceProxyStatus } = require("./browser/proxy-shell");
const { isMainThread } = require("worker_threads");
const { NeuralRobotPool } = require("./services/neural-robots");
const { NeuralCrawlerModel } = require("./services/neural-crawler");
const { NeuralLearningWorker } = require("./services/neural-learning");
const { createPublicCrawlTrainer, trainingUrl } = require("./services/neural-training-data");
const { isChallengePage, detectChallengeType } = require("./browser/challenge-detector");
const { CastServer, InternetConnectionManager } = require("./network/cast-server");
const { WsRelay } = require("./network/ws-relay");
const { RelayTunnel } = require("./network/relay-tunnel");
const { DeviceEgress, normalizeRelayCode, isLargeAssetRequest } = require("./network/device-egress");
const { RelayIdentities } = require("./network/relay-identities");
const { registerPerplexityLink } = require("./perplexity-link");
const { createRelayFirstPolicy } = require("./network/relay-first-hosts");
const { relayJoinPage, RELAY_SCRIPT_URL } = require("./relay-page");
// The render budget comes from configuration (RELAY_RENDER_TIMEOUT_MS) rather
// than the device layer's own default, so an operator can widen one number and
// have both the queue deadline and the proxy's outer timer follow it.
const deviceEgress = new DeviceEgress({ renderTimeoutMs: Number(process.env.RELAY_RENDER_TIMEOUT_MS || 120000) });
// Relay identities outlive browsing sessions on purpose: the relay is a program
// the visitor started, and it should keep working until they stop it.
const relayIdentities = new RelayIdentities({ log: (level, source, message) => setImmediate(() => serverLog(level, source, message)) });
// Sign-in pages and chess.com's login are relay-first: the first request has to
// leave from the visitor's own connection, because a refusal there has already
// broken the flow by the time a retry could fix it.
const relayFirstPolicy = createRelayFirstPolicy();
// How much of the browsing traffic a connected relay carries.
//
//   only     (default) — every request this session makes leaves through the
//                        relay on the visitor's computer. No direct fetch, no
//                        VPN exit, no hosted Chromium. Ordinary lanes resume
//                        only when the relay itself is not running.
//   required          — same, and browsing refuses to happen at all while the
//                        relay is down, instead of quietly using Veyra's
//                        address. VEYRA_RELAY_MODE=required turns this on.
//   fallback          — the historical behaviour (refusal retry plus the
//                        relay-first host list) for operators who want it.
const RELAY_MODE = /^(?:fallback|refused|off)$/i.test(String(process.env.VEYRA_RELAY_MODE || ""))
  ? "fallback"
  : /^(?:required|always|strict)$/i.test(String(process.env.VEYRA_RELAY_MODE || ""))
    ? "required"
    : "only";
function relayCodeFor(sid, rec = null) {
  if (!sid) return "";
  return deviceEgress.codeForSession(sid) || String(rec?.relayCode || "");
}
// A session is relay-only while its relay is actually polling. The decision is
// made once here, so every caller agrees on whether this request may leave
// Veyra at all.
// True whenever this session's relay is connected, whatever the mode: while a
// relay is carrying a session nothing on Veyra's side may open a Chromium page
// for it, because that browser would leave from Veyra's address.
// Files a relay refused even on the browser-shaped retry, per session, so a
// reload does not restart a minute-long lift for a file that is not coming.
const relayAssetRefusals = new Map();

function relayActiveFor(sid) {
  const code = relayCodeFor(sid);
  return !!code && deviceEgress.connected(code);
}

function relayOnlyFor(sid, rec = null) {
  if (!sid || RELAY_MODE === "fallback") return false;
  const record = rec || sessionManager.peek(sid);
  if (!record) return false;
  if (record.prefs?.relayOnly === false) return false; // explicit opt-out
  const code = relayCodeFor(sid, record);
  return !!code && deviceEgress.connected(code);
}
// Page engines that run on the visitor's own computer. "relay" is the Relay
// Proxy: every request is fetched there and a page is only rendered in the
// computer's browser when a site challenges it. "relay-chromium" renders every
// page in that computer's Chromium, with no fallback. "relay-both" renders in
// Chromium and, if the browser cannot render a page, falls back to the Relay
// Proxy so the page still loads.
const RELAY_PAGE_ENGINES = ["relay", "relay-chromium", "relay-both"];
function relayPageEngineFor(sid, rec = null) {
  const record = rec || (sid ? sessionManager.peek(sid) : null);
  const engine = String(record?.prefs?.pageEngine || "");
  return RELAY_PAGE_ENGINES.includes(engine) ? engine : "";
}
function relayRendersEveryPage(sid) {
  const engine = relayPageEngineFor(sid);
  return (engine === "relay-chromium" || engine === "relay-both") && relayOnlyFor(sid)
    && deviceEgress.renderCapable(relayCodeFor(sid));
}
function relayRequiredButOffline(sid, rec = null) {
  if (!sid || RELAY_MODE !== "required") return false;
  const record = rec || sessionManager.peek(sid);
  if (!record) return false;
  if (record.prefs?.relayOnly === false) return false;
  return !!relayCodeFor(sid, record) && !deviceEgress.connected(relayCodeFor(sid, record));
}
const { AIAnswerEngine } = require("./services/ai-answer");
const { discoverAnswerSources, STRATEGY: answerDiscoveryStrategy, SHORTLIST: answerDiscoveryShortlist } = require("./services/answer-discovery");
const { createVenueSearch } = require("./services/venue-search");
const { AcquisitionManager, rankSearchCandidates } = require("./services/acquisition-manager");
const { RenewingManager } = require("./services/renewing-system");
const fullPage = require("./browser/full-page.js");
const { FailoverController } = require("./browser/browser-failover.js");
const { SnapshotStore } = require("./browser/snapshot-store.js");
const { createSourceViewerStore, parseSourceScheme, sourcePage, consolePage: renderConsolePage } = require("./services/console-ui");
const httpReader = require("./services/http-reader");
const IS_THREAD_WORKER = !isMainThread && process.env.VEYRA_THREAD_WORKER === "1";
const { fetch: undiciFetch, Agent: UndiciAgent } = require("undici");
const https = require("node:https");
const zlib = require("node:zlib");
const { setTimeout: wait } = require("node:timers/promises");
const { isGoogleAccountsUrl, requestGoogleAccounts } = require("./network/google-accounts-transport");
const { h2Fetch, H2_UNSUPPORTED } = require("./network/http2-transport");
const { searchEntry, googleProxySearchQuery } = require("./services/search-entry");
const veyraConfigModule = require("./config");


const VEYRA_CONFIG = veyraConfigModule.applyToProcessEnv(veyraConfigModule.loadConfig());

const app = express();
const sourceViewerStore = createSourceViewerStore({ maxEntries: 100, ttlMs: 5 * 60_000 });
const PORT = numberEnv("PORT", 10000, 1, 65535);

function numberEnv(name, fallback, min, max) {
  const raw = process.env[name];
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}
function floatEnv(name, fallback, min, max) {
  const raw = process.env[name];
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function boolEnv(name, fallback) {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}
function csvEnv(name, fallback = []) {
  const raw = String(process.env[name] ?? "").trim();
  return raw ? raw.split(",").map(x => x.trim()).filter(Boolean) : fallback;
}
function enumEnv(name, fallback, allowed) {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  return allowed.includes(raw) ? raw : fallback;
}


function detectCgroupMemoryLimitBytes() {
  const candidates = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (!raw || raw === "max") continue;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 64 * 1024 * 1024 && n < 1024 * 1024 * 1024 * 1024) return n;
    } catch {}
  }
  const hint = Number(process.env.MEMORY_LIMIT_MB);
  if (Number.isFinite(hint) && hint > 0) return hint * 1024 * 1024;
  return 0;
}
function detectedMemoryMb() { const b = detectCgroupMemoryLimitBytes(); return b ? Math.round(b / 1024 / 1024) : 0; }


const RESOURCE_PROFILE = VEYRA_CONFIG.resourceProfile;
const MEMORY_LIMIT_MB = numberEnv("MEMORY_LIMIT_MB", detectedMemoryMb() || VEYRA_CONFIG.plan.ramMb || 0, 0, 262144);
const PROFILE_CAPS = veyraConfigModule.LEGACY_CAPS;
function detectResourceProfile() { return RESOURCE_PROFILE; }
function capForProfile(profile, values) { return values[profile] ?? values.balanced; }
const P = VEYRA_CONFIG.caps;




const LEAN_MODE = boolEnv("VEYRA_LEAN_MODE", VEYRA_CONFIG.plan.key === "free");
// When Chromium runs on an external provider the local plan caps no longer
// apply — the remote host carries the CPU/RAM, so Veyra can drive more pages.
const REMOTE_BROWSER = String(process.env.BROWSER_BACKEND || "local").trim().toLowerCase() === "remote";
const MB = 1024 * 1024;
function chromiumInstalled() {
  if (String(process.env.BROWSER_BACKEND_URL || "").trim()) return true;
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), ".cache", "ms-playwright"), path.join(__dirname, "..", "node_modules", ".local-browsers")].filter(Boolean);
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      if (fs.readdirSync(root).some(name => /^chromium/.test(name))) return true;
    } catch {}
  }
  return false;
}

const CFG = Object.freeze({
  leanMode: LEAN_MODE,
  
  
  leanAutoBrowser: boolEnv("LEAN_AUTO_BROWSER", false),
  
  
  youtubeFastProxyOnly: boolEnv("YT_FAST_PROXY_ONLY", LEAN_MODE),
  youtubeMaxHeight: numberEnv("YT_MAX_HEIGHT", 360, 144, 1080),
  // YouTube discovers a large, mostly speculative asset graph. Warming it
  // after every proxied document can starve the foreground request lane,
  // especially when several mobile tabs are opened at once.
  youtubeWarmResources: boolEnv("YT_WARM_RESOURCES", false),
  // Cookie-free YouTube home HTML is safe to reuse briefly across sessions;
  // this avoids a full upstream round-trip for every new mobile tab.
  youtubeDocumentCache: boolEnv("YT_DOCUMENT_CACHE", true),
  // YouTube's own bundles do not need Veyra URL rewriting: the injected
  // runtime already intercepts fetch/XHR and handles relative-resource fallback.
  youtubeSkipStaticJsRewrite: boolEnv("YT_SKIP_STATIC_JS_REWRITE", true),
  // 8.28.22: the cross-origin 302 sent the browser off to YouTube's CDN,
  // where the fast-proxy iframe could not follow it. Keep YouTube's bundles
  // inside the proxy so they load in-frame. Only enable the direct path
  // when the caller is already the same origin as YouTube (native tab).
  youtubeDirectStaticAssets: boolEnv("YT_DIRECT_STATIC_ASSETS", false),
  processRole: enumEnv("PROCESS_ROLE", "web", ["web", "worker", "all"]),
  
  
  
  // Logical robots are schedulers, not sockets. Keep the fleet above 10k for
  // broad work sharing while MAX_ACTIVE_FETCHES remains the real network cap.
  logicalRobots: numberEnv("CRAWLER_ROBOTS", 12000, 1, 20000),
  requestedMaxActiveFetches: numberEnv("MAX_ACTIVE_FETCHES", numberEnv("MAX_GLOBAL_CONCURRENCY", P.maxActiveFetches, 1, 256), 1, 256),
  maxActiveFetches: Math.min(numberEnv("MAX_ACTIVE_FETCHES", numberEnv("MAX_GLOBAL_CONCURRENCY", P.maxActiveFetches, 1, 256), 1, 256), P.maxActiveFetches),
  globalConcurrency: Math.min(numberEnv("MAX_ACTIVE_FETCHES", numberEnv("MAX_GLOBAL_CONCURRENCY", P.maxActiveFetches, 1, 256), 1, 256), P.maxActiveFetches),
  perHostConcurrency: numberEnv("CRAWLER_PER_HOST_CONCURRENCY", numberEnv("MAX_PER_HOST_CONCURRENCY", 8, 1, 32), 1, 32),
  robotTaskCapacity: numberEnv("ROBOT_TASK_CAPACITY", 4, 1, 16),
  robotActiveTasks: numberEnv("ROBOT_ACTIVE_TASKS", 4, 1, 8),
  robotHelpEnabled: boolEnv("ROBOT_HELP_ENABLED", true),
  robotHelpThreshold: numberEnv("ROBOT_HELP_THRESHOLD", 2, 1, 16),
  robotHelpCooldownMs: numberEnv("ROBOT_HELP_COOLDOWN_MS", 250, 0, 10000),
  robotHelpScanLimit: numberEnv("ROBOT_HELP_SCAN_LIMIT", 24, 1, 128),
  robotWorksetSize: numberEnv("ROBOT_WORKSET_SIZE", 10000, 8, 10000),
  robotQueueCapacity: numberEnv("ROBOT_QUEUE_CAPACITY", 8, 2, 32),
  robotStealBatch: numberEnv("ROBOT_STEAL_BATCH", 2, 1, 8),
  robotStealOnIdle: boolEnv("ROBOT_STEAL_ON_IDLE", true),
  robotBundleSize: numberEnv("ROBOT_BUNDLE_SIZE", 4, 1, 8),
  robotDispatchBatch: numberEnv("ROBOT_DISPATCH_BATCH", 1024, 64, 8192),
  robotHelpMaxInFlight: numberEnv("ROBOT_HELP_MAX_INFLIGHT", 64, 1, 256),
  adaptiveHostConcurrency: boolEnv("ADAPTIVE_HOST_CONCURRENCY", true),
  minPerHostConcurrency: numberEnv("MIN_PER_HOST_CONCURRENCY", 2, 1, 32),
  hostSuccessRamp: numberEnv("HOST_SUCCESS_RAMP", 4, 1, 100),
  hostErrorPenalty: numberEnv("HOST_ERROR_PENALTY", 2, 1, 10),
  criticalResourceBudget: numberEnv("CRITICAL_RESOURCE_BUDGET", 48, 8, 256),
  maxBrowserDiscovered: numberEnv("MAX_BROWSER_DISCOVERED", 2500, 100, 20000),
  maxBrowserDiscoveredHosts: Math.min(numberEnv("MAX_BROWSER_DISCOVERED_HOSTS", 24, 2, 100), P.maxCrossOriginResources > 0 ? 100 : 2),
  maxDiscoveryPerPage: numberEnv("MAX_DISCOVERY_PER_PAGE", 5000, 100, 20000),
  maxScriptDiscovery: numberEnv("MAX_SCRIPT_DISCOVERY", 4000, 100, 20000),
  maxJsonUrlDiscovery: numberEnv("MAX_JSON_URL_DISCOVERY", 2000, 50, 10000),
  maxBroadScanChars: numberEnv("MAX_BROAD_SCAN_CHARS", 1500000, 10000, 10000000),
  maxSrcsetCandidates: numberEnv("MAX_SRCSET_CANDIDATES", 100, 10, 500),
  browserMaxActiveFetches: Math.min(numberEnv("BROWSER_MAX_ACTIVE_FETCHES", P.browserMaxActiveFetches, 1, 64), P.browserMaxActiveFetches),
  browserPerHostConcurrency: numberEnv("BROWSER_PER_HOST_CONCURRENCY", 8, 1, 32),
  // Chromium remains opt-in, but an explicit opt-in is valid on a small plan
  // when the deployed image actually contains Chromium. This is important for
  // game/challenge hosts such as poxel.io: the browser-enabled container has a
  // bounded one-session lane, while the ordinary proxy image still fails
  // closed because chromiumInstalled() is false. Remote CDP is also allowed
  // because its CPU/RAM live outside this server.
  browserEnabled: (() => {
    const installed = chromiumInstalled();
    const requested = boolEnv("VEYRA_CHROMIUM_ENABLED", boolEnv("BROWSER_ENABLED", installed));
    const remoteConfigured = String(process.env.BROWSER_BACKEND_URL || "").trim().length > 0;
    return requested && (VEYRA_CONFIG.plan.key !== "free" || remoteConfigured || installed);
  })(),
  browserHeadless: boolEnv("BROWSER_HEADLESS", true),
  maxBrowserSessions: REMOTE_BROWSER ? Math.min(numberEnv("MAX_BROWSER_SESSIONS", Math.max(4, P.browserSessions), 1, 64), 64) : Math.min(numberEnv("MAX_BROWSER_SESSIONS", P.browserSessions, 1, 16), P.browserSessions),
  maxBrowserPages: REMOTE_BROWSER ? Math.min(numberEnv("MAX_BROWSER_PAGES", Math.max(8, P.browserPages), 1, 64), 64) : Math.min(numberEnv("MAX_BROWSER_PAGES", P.browserPages, 1, 32), P.browserPages),
  maxBrowserContexts: REMOTE_BROWSER ? Math.min(numberEnv("MAX_BROWSER_CONTEXTS", Math.max(8, P.browserContexts), 1, 64), 64) : Math.min(numberEnv("MAX_BROWSER_CONTEXTS", P.browserContexts, 1, 16), P.browserContexts),
  browserIdleTimeoutMs: numberEnv("BROWSER_IDLE_TIMEOUT_MS", LEAN_MODE ? 90000 : 300000, 10000, 86400000),
  browserSessionTtlMs: numberEnv("BROWSER_SESSION_TTL_MS", 1800000, 60000, 86400000),
  browserNavigationTimeoutMs: numberEnv("BROWSER_NAVIGATION_TIMEOUT_MS", LEAN_MODE ? 20000 : 30000, 5000, 120000),
  browserPageTimeoutMs: numberEnv("BROWSER_PAGE_TIMEOUT_MS", LEAN_MODE ? 12000 : 30000, 5000, 120000),
  browserEvictIdleOnCapacity: boolEnv("BROWSER_EVICT_IDLE_ON_CAPACITY", true),
  browserEvictMinIdleMs: numberEnv("BROWSER_EVICT_MIN_IDLE_MS", 60000, 10000, 86400000),
  browserBackend: enumEnv("BROWSER_BACKEND", "local", ["local", "remote"]),
  browserBackendUrl: process.env.BROWSER_BACKEND_URL || "",
  browserBackendConnectTimeoutMs: numberEnv("BROWSER_BACKEND_CONNECT_TIMEOUT_MS", 30000, 5000, 120000),
  dnsCacheTtlMs: numberEnv("DNS_CACHE_TTL_MS", 5000, 0, 60000),
  maxPendingQueue: Math.min(numberEnv("MAX_PENDING_QUEUE", P.maxPendingQueue, 50, 20000), P.maxPendingQueue),
  maxPages: Math.min(numberEnv("MAX_PAGES", P.maxPages, 1, 100000), P.maxPages),
  maxResources: Math.min(numberEnv("MAX_RESOURCES", P.maxResources, 1, 250000), P.maxResources),
  maxLinks: Math.min(numberEnv("MAX_LINKS", P.maxLinks, 100, 1000000), P.maxLinks),
  maxScanBytes: numberEnv("MAX_SCAN_BYTES", 512 * 1024 * 1024, 1024 * 1024, 8 * 1024 * 1024 * 1024),
  maxTextBytesPerResource: Math.min(numberEnv("MAX_TEXT_BYTES_PER_RESOURCE", P.maxTextBytesPerResource, 64 * 1024, 16 * 1024 * 1024), P.maxTextBytesPerResource),
  maxSourceFiles: numberEnv("MAX_SOURCE_FILES", 20000, 100, 250000),
  requestTimeoutMs: numberEnv("REQUEST_TIMEOUT_MS", 15000, 1000, 120000),
  // A request the visitor's relay answers may first be handed to the browser on
  // that computer to clear a challenge, which takes far longer than a plain
  // fetch. Nothing on Veyra's side is waiting on a network hop of its own.
  relayTimeoutMs: numberEnv("RELAY_TIMEOUT_MS", 55000, 5000, 120000),
  // A subresource is not a document: a game engine's wasm or data archive is
  // tens of megabytes, and it has to travel down to the relay and then back up
  // the visitor's own line. 55 s cancels it mid-flight and the page never
  // finishes loading. This budget covers the relay's fetch and the tunnel's
  // patience; the device layer adds its own slack on top.
  relayAssetTimeoutMs: numberEnv("RELAY_ASSET_TIMEOUT_MS", 120000, 5000, 300000),
  // A render is the relay's browser opening a page, warming it, clearing a
  // challenge and serialising the finished document. Ninety seconds covered a
  // quiet page and nothing else; a Google search spends most of that on the
  // warm visit and the consent handshake before its results are even drawn.
  relayRenderTimeoutMs: numberEnv("RELAY_RENDER_TIMEOUT_MS", 120000, 20000, 300000),
  bodyTimeoutMs: numberEnv("BODY_TIMEOUT_MS", 15000, 1000, 120000),
  dnsTimeoutMs: numberEnv("DNS_TIMEOUT_MS", 4000, 500, 30000),
  maxRedirects: numberEnv("MAX_REDIRECTS", 6, 0, 15),
  maxRetries: numberEnv("MAX_RETRIES", 2, 0, 5),
  retryBaseMs: numberEnv("RETRY_BASE_MS", 400, 50, 10000),
  hostBackoffMs: numberEnv("HOST_BACKOFF_MS", 1200, 100, 60000),
  maxHostBackoffMs: numberEnv("MAX_HOST_BACKOFF_MS", 30000, 1000, 300000),
  robotsTimeoutMs: numberEnv("ROBOTS_TIMEOUT_MS", 8000, 1000, 60000),
  sitemapTimeoutMs: numberEnv("SITEMAP_TIMEOUT_MS", 12000, 1000, 60000),
  maxSitemapFiles: Math.min(numberEnv("MAX_SITEMAP_FILES", P.maxSitemapFiles, 1, 1000), P.maxSitemapFiles),
  maxSitemapUrls: numberEnv("MAX_SITEMAP_URLS", 50000, 100, 500000),
  maxJobAgeMs: numberEnv("MAX_JOB_AGE_MS", 60 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
  // Pages are never served from a cache. A stale consent wall, a page caught in
  // the middle of a sign-in, or a snapshot taken while a challenge was up all
  // look like real bugs to the person reading the page, so every view is a
  // fresh read of the site. Set CACHE_TTL_MS to opt back in.
  proxyCacheMs: numberEnv("CACHE_TTL_MS", 0, 0, 300000),
  proxyStaleWhileRevalidateMs: numberEnv("CACHE_STALE_WHILE_REVALIDATE_MS", 120000, 0, 900000),
  maxProxyCacheEntries: numberEnv("MAX_CACHE_ENTRIES", LEAN_MODE ? 60 : 200, 10, 5000),
  searchCacheMs: numberEnv("SEARCH_CACHE_TTL_MS", 30000, 0, 600000),
  maxSearchCacheEntries: numberEnv("MAX_SEARCH_CACHE_ENTRIES", 100, 10, 5000),
  maxRequestLog: numberEnv("MAX_REQUEST_LOG", 500, 50, 5000),
  maxServerLog: numberEnv("MAX_SERVER_LOG", 800, 100, 10000),
  maxClientLog: numberEnv("MAX_CLIENT_LOG", 500, 50, 5000),
  maxSearchQueryChars: numberEnv("MAX_SEARCH_QUERY_CHARS", 256, 32, 1000),
  maxSearchResults: numberEnv("MAX_SEARCH_RESULTS", 20, 1, 50),
  maxProxyBodyBytes: numberEnv("MAX_PROXY_BODY_BYTES", 8 * 1024 * 1024, 64 * 1024, 256 * 1024 * 1024),
  maxProxyTextBytes: numberEnv("MAX_PROXY_TEXT_BYTES", LEAN_MODE ? 8 * 1024 * 1024 : 16 * 1024 * 1024, 256 * 1024, 256 * 1024 * 1024),
  maxProxyImageBytes: numberEnv("MAX_PROXY_IMAGE_BYTES", LEAN_MODE ? 4 * MB : 64 * 1024 * 1024, 256 * 1024, 512 * 1024 * 1024),
  maxProxyMediaBytes: numberEnv("MAX_PROXY_MEDIA_BYTES", LEAN_MODE ? 16 * MB : 256 * 1024 * 1024, 512 * 1024, 2 * 1024 * 1024 * 1024),
  maxProxyOtherBytes: numberEnv("MAX_PROXY_OTHER_BYTES", LEAN_MODE ? 8 * 1024 * 1024 : 64 * 1024 * 1024, 256 * 1024, 512 * 1024 * 1024),
  maxFormBodyBytes: numberEnv("MAX_FORM_BODY_BYTES", 1 * 1024 * 1024, 16 * 1024, 8 * 1024 * 1024),
  maxDownloadBytes: numberEnv("MAX_DOWNLOAD_BYTES", 512 * 1024 * 1024, 256 * 1024, 4 * 1024 * 1024 * 1024),
  maxCacheBodyBytes: Math.min(numberEnv("MAX_CACHE_BODY_BYTES", RESOURCE_PROFILE === "free" ? 1024 * 1024 : 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024), RESOURCE_PROFILE === "free" ? 1024 * 1024 : 4 * 1024 * 1024),
  proxySessionTtlMs: numberEnv("PROXY_SESSION_TTL_MS", 30 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
  maxProxySessions: numberEnv("MAX_PROXY_SESSIONS", P.maxProxySessions || 500, 10, 5000),
  maxSessionCookies: numberEnv("MAX_SESSION_COOKIES", 50, 5, 500),
  proxyWarmRobots: Math.min(numberEnv("PROXY_WARM_ROBOTS", P.proxyWarmRobots, 1, 1000), P.proxyWarmRobots),
  proxyWarmConcurrency: Math.min(numberEnv("PROXY_WARM_CONCURRENCY", P.proxyWarmConcurrency, 1, 64), P.proxyWarmConcurrency),
  proxyWarmLimit: numberEnv("PROXY_WARM_LIMIT", LEAN_MODE ? 24 : 128, 1, 256),
  proxyWarmPerHost: numberEnv("PROXY_WARM_PER_HOST", LEAN_MODE ? 2 : 4, 1, 16),
  proxyCriticalPreloadLimit: numberEnv("PROXY_CRITICAL_PRELOAD_LIMIT", LEAN_MODE ? 12 : 24, 4, 40),
  proxyWarmHardMs: numberEnv("PROXY_WARM_HARD_MS", LEAN_MODE ? 3500 : 10000, 1500, 30000),
  // Rendered-page cache: the fully rewritten HTML of a proxied page is reused
  // for a short window so back/forward, reloads, prefetches and repeat visits
  // skip upstream fetch + parse + rewrite entirely (sub-10 ms responses).
  // Tests drive stubbed upstreams and per-request state transitions, so the
  // rendered-page cache stays off there; it must never outlive a real change.
  viewCacheEnabled: boolEnv("VIEW_CACHE_ENABLED", false),
  // Three minutes rather than one. A cold render of a large page costs seconds
  // of CPU on a small instance, so a page that is read twice in a few minutes
  // should not be rewritten twice.
  viewCacheTtlMs: numberEnv("VIEW_CACHE_TTL_MS", 180000, 1000, 900000),
  // After the fresh window the page is still served immediately and refreshed
  // in the background, so a revisit minutes later is as quick as a repeat.
  viewCacheStaleMs: numberEnv("VIEW_CACHE_STALE_MS", 1800000, 0, 3600000),
  viewCacheMaxEntries: numberEnv("VIEW_CACHE_MAX_ENTRIES", 128, 1, 512),
  viewCacheMaxBodyBytes: numberEnv("VIEW_CACHE_MAX_BODY_BYTES", 3 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
  viewCacheMaxTotalBytes: numberEnv("VIEW_CACHE_MAX_TOTAL_BYTES", 48 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024),
  // Navigation prefetch: the page a visitor is pointing at is rendered into the
  // view cache before the click, so the click lands on a finished response.
  // Off only where the operator has to care about egress.
  prefetchEnabled: boolEnv("PREFETCH_ENABLED", true),
  prefetchMaxUrls: numberEnv("PREFETCH_MAX_URLS", 4, 1, 12),
  prefetchPerWindow: numberEnv("PREFETCH_PER_WINDOW", 12, 1, 120),
  prefetchWindowMs: numberEnv("PREFETCH_WINDOW_MS", 30000, 1000, 600000),
  prefetchTimeoutMs: numberEnv("PREFETCH_TIMEOUT_MS", 20000, 2000, 60000),
  mediaRequestTimeoutMs: numberEnv("MEDIA_REQUEST_TIMEOUT_MS", 20000, 3000, 120000),
  mediaBodyTimeoutMs: numberEnv("MEDIA_BODY_TIMEOUT_MS", 12000, 2000, 120000),
  proxyInlineWarmScanChars: numberEnv("PROXY_INLINE_WARM_SCAN_CHARS", 800000, 10000, 3000000),
  proxyWarmMaxBinaryBytes: numberEnv("PROXY_WARM_MAX_BINARY_BYTES", 768 * 1024, 64 * 1024, 4 * 1024 * 1024),
  sitemapConcurrency: Math.min(numberEnv("SITEMAP_CONCURRENCY", P.sitemapConcurrency, 1, 32), P.sitemapConcurrency),
  initialResourceBudget: numberEnv("INITIAL_RESOURCE_BUDGET", 64, 16, 256),
  mongoUri: process.env.MONGODB_URI || "",
  mongoDb: process.env.MONGODB_DB || "veyra",
  mongoPoolSize: numberEnv("MONGODB_MAX_POOL_SIZE", 2, 1, 4),
  mongoCacheBodyMaxBytes: numberEnv("MONGODB_CACHE_BODY_MAX_BYTES", 768 * 1024, 16 * 1024, 768 * 1024),
  mongoCacheTtlMs: numberEnv("MONGODB_CACHE_TTL_MS", 15 * 60 * 1000, 10 * 1000, 24 * 60 * 60 * 1000),
  mongoSharedCache: boolEnv("MONGODB_SHARED_CACHE", true),
  sessionCacheEnabled: boolEnv("SESSION_CACHE_ENABLED", true),
  globalCacheEnabled: boolEnv("GLOBAL_CACHE_ENABLED", true),
  userAgent: process.env.VEYRA_USER_AGENT || `VeyraBrowseCrawler/${VEYRA_VERSION} (+https://github.com/HomekidChud/VeyraServer)`,
  frontendOrigins: csvEnv("FRONTEND_ORIGIN", ["*"]),
  
  
  
  frontendUrl: process.env.VEYRA_FRONTEND_URL || "https://homekidchud.github.io/VeyraBrowser/",
  // Canonical origin for redirects and rewritten page URLs. Without this the
  // config option was parsed but never reachable from CFG.
  publicApiOrigin: String(process.env.PUBLIC_API_ORIGIN || "").replace(/\/+$/, ""),
  searchProvider: enumEnv("SEARCH_PROVIDER", "local", ["auto", "local", "brave", "bing", "custom", "none"]),
  searchEndpoint: process.env.SEARCH_ENDPOINT || "",
  searchApiKey: process.env.SEARCH_API_KEY || "",
  customSearchAuth: process.env.SEARCH_AUTH_HEADER || "",
  maxIndexDocs: Math.min(numberEnv("MAX_INDEX_DOCS", P.maxIndexDocs, 100, 100000), P.maxIndexDocs),
  maxIndexTextChars: numberEnv("MAX_INDEX_TEXT_CHARS", 12000, 1000, 50000),
  maxSearchQueryTerms: numberEnv("MAX_SEARCH_QUERY_TERMS", 20, 1, 64),
  indexSeeds: csvEnv("INDEX_SEEDS", []),
  indexSeedCrawl: boolEnv("INDEX_SEED_CRAWL", true),
  indexRefreshMs: numberEnv("INDEX_REFRESH_MS", 6 * 60 * 60 * 1000, 0, 30 * 24 * 60 * 60 * 1000),
  indexAiFindings: boolEnv("INDEX_AI_FINDINGS", true),
  indexAiMaxPages: numberEnv("INDEX_AI_MAX_PAGES", 24, 1, 100),
  indexAiMaxDepth: numberEnv("INDEX_AI_MAX_DEPTH", 2, 0, 5),
  indexSnapshotEnabled: boolEnv("INDEX_SNAPSHOT_ENABLED", false),
  indexSnapshotPath: process.env.INDEX_SNAPSHOT_PATH || "/tmp/veyra-search-index.json",
  processBrowserFallback: boolEnv("BROWSER_RENDER_FALLBACK", false),
  logLevel: enumEnv("SERVER_LOG_LEVEL", "info", ["error", "warn", "info", "debug"]),
  sortQueryParams: boolEnv("NORMALIZE_SORT_QUERY_PARAMS", false),
  proxyForwardCompatHeaders: boolEnv("PROXY_FORWARD_COMPAT_HEADERS", true),
  proxyForwardClientHints: boolEnv("PROXY_FORWARD_CLIENT_HINTS", true),
  proxyStreamOversize: boolEnv("PROXY_STREAM_OVERSIZE", true),
  proxyPassthroughBinary: boolEnv("PROXY_PASSTHROUGH_BINARY", true),
  // Undici is HTTP/1.1 only. Cloudflare-fronted sites answer h1.1 from a
  // non-browser client with a managed challenge and the same request over
  // h2 with the real page, so proxied fetches negotiate h2 first and fall
  // back to undici when a host does not support it.
  proxyHttp2: boolEnv("PROXY_HTTP2", true),
  proxyRelativeFallback: boolEnv("PROXY_RELATIVE_FALLBACK", true),
  proxyApiBodyBytes: numberEnv("PROXY_API_BODY_BYTES", 4 * 1024 * 1024, 64 * 1024, 32 * 1024 * 1024),
  proxyJsHeavyThreshold: numberEnv("PROXY_JS_HEAVY_THRESHOLD", 4, 1, 20),
  proxyApiRetries: numberEnv("PROXY_API_RETRIES", 1, 0, 3),
  resourceProfile: RESOURCE_PROFILE,
  memoryLimitMb: MEMORY_LIMIT_MB,
  browserCrawlerConcurrency: P.browserCrawlerConcurrency,
  // Keeping Chromium warm avoids a 20-30s relaunch before every streamed page,
  // and prevents the close/relaunch race that used to fail a fresh session with
  // "browser has been closed". The warm-idle timer still releases it after
  // BROWSER_WARM_IDLE_MS of no sessions.
  browserKeepWarm: boolEnv("BROWSER_KEEP_WARM", true),
  
  
  crawlerPageAccelerator: boolEnv("CRAWLER_PAGE_ACCELERATOR", true),
  crawlerPageWarmMs: numberEnv("CRAWLER_PAGE_WARM_MS", LEAN_MODE ? 3500 : 8000, 1500, 60000),
  crawlerPageHardMs: numberEnv("CRAWLER_PAGE_HARD_MS", LEAN_MODE ? 5000 : 10000, 2000, 60000),
  crawlerPageMaxResources: numberEnv("CRAWLER_PAGE_MAX_RESOURCES", LEAN_MODE ? 48 : 128, 16, 2000),
  crawlerPageMinPerHostConcurrency: numberEnv("CRAWLER_PAGE_MIN_PER_HOST_CONCURRENCY", LEAN_MODE ? 2 : 4, 1, 32),
  vpnEnabled: boolEnv("VPN_ENABLED", false),
  vpnMode: enumEnv("VPN_MODE", "proxy", ["proxy", "auto", "wireguard"]),
  vpnKillSwitch: boolEnv("VPN_KILL_SWITCH", true),
  vpnFailover: boolEnv("VPN_FAILOVER", true),
  vpnAlwaysOn: boolEnv("VPN_ALWAYS_ON", false),
  
  maxActiveJobs: numberEnv("MAX_ACTIVE_JOBS", P.maxActiveJobs, 1, 20),
  crawlQueueMax: numberEnv("CRAWL_QUEUE_MAX", 20, 0, 500),
  crawlAbandonMs: numberEnv("CRAWL_ABANDON_MS", 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000),
  
  parseWorkers: numberEnv("CRAWLER_PARSE_WORKERS", P.parseWorkers, 0, 16),
  parseWorkerMinBytes: numberEnv("PARSE_WORKER_MIN_BYTES", 48 * 1024, 0, 64 * 1024 * 1024),
  parseWorkerTimeoutMs: numberEnv("PARSE_WORKER_TIMEOUT_MS", 20000, 1000, 120000),
  parseWorkerHeapMb: numberEnv("PARSE_WORKER_HEAP_MB", MEMORY_LIMIT_MB && MEMORY_LIMIT_MB <= 2048 ? 160 : 384, 64, 4096),
  
  sessionIdleTtlMs: numberEnv("SESSION_IDLE_TTL_MS", 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
  sessionMaxAgeMs: numberEnv("SESSION_MAX_AGE_MS", 24 * 60 * 60 * 1000, 10 * 60 * 1000, 7 * 24 * 60 * 60 * 1000),
  
  
  
  adminGate: boolEnv("VEYRA_ADMIN_GATE", true),
  // Guest sessions default to a five-minute limit; administrators default to
  // ten minutes. Set SESSION_TIME_LIMIT_MS=0 for live guest sessions, and the
  // admin policy can be set to 0 for live administrator sessions.
  sessionTimeLimitMs: numberEnv("SESSION_TIME_LIMIT_MS", 5 * 60 * 1000, 0, 7 * 24 * 60 * 60 * 1000),
  
  adminSessionTimeLimitMs: 10 * 60 * 1000,
  authSecret: process.env.VEYRA_AUTH_SECRET || "",
  authDataDir: process.env.VEYRA_DATA_DIR || path.join(__dirname, "..", "data"),
  authAllowSignup: boolEnv("VEYRA_ALLOW_SIGNUP", true),
  authSignupKey: process.env.VEYRA_SIGNUP_KEY || "",
  authTokenTtlMs: numberEnv("VEYRA_AUTH_TOKEN_TTL_MS", 7 * 24 * 60 * 60 * 1000, 10 * 60 * 1000, 90 * 24 * 60 * 60 * 1000),
  adminEmails: String(process.env.VEYRA_ADMIN_EMAILS || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean),
  testMode: !process.env.RENDER && ![process.env.VEYRA_ENV, process.env.NODE_ENV].some(x => /^(production|prod)$/i.test(String(x || "").trim())) && boolEnv("VEYRA_TEST_MODE", false),
  workDir: process.env.VEYRA_WORK_DIR || path.join(os.tmpdir(), "veyra-browse-jobs"),
  sessionMaxCookieBytes: numberEnv("SESSION_MAX_COOKIE_BYTES", 128 * 1024, 4 * 1024, 4 * 1024 * 1024),
  serverIdleSleepMs: numberEnv("SERVER_IDLE_SLEEP_MS", 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000),
  browserWarmIdleMs: numberEnv("BROWSER_WARM_IDLE_MS", 15 * 60 * 1000, 0, 24 * 60 * 60 * 1000),
  browserLeaseMs: numberEnv("BROWSER_LEASE_MS", 10 * 60 * 1000, 30 * 1000, 24 * 60 * 60 * 1000),
  devConfigApi: boolEnv("VEYRA_DEV_CONFIG_API", VEYRA_CONFIG.envName === "development"),
  adminToken: process.env.VEYRA_ADMIN_TOKEN || "",
  // A server-held credential for an agent-only relay test session. Unlike the
  // admin token it cannot sign in, edit config, or reach an admin route.
  agentTestToken: process.env.VEYRA_AGENT_TEST_TOKEN || "",
  gateEnabled: boolEnv("GATE_ENABLED", /^(production|prod)$/i.test(String(process.env.VEYRA_ENV || process.env.NODE_ENV || "").trim())),
  gateRotateMs: numberEnv("GATE_ROTATE_MS", 10 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
  gateGraceMs: numberEnv("GATE_GRACE_MS", 20 * 60 * 1000, 60 * 1000, 7 * 24 * 60 * 60 * 1000),
  gateSessionTtlMs: numberEnv("GATE_SESSION_TTL_MS", 30 * 24 * 60 * 60 * 1000, 60 * 1000, 365 * 24 * 60 * 60 * 1000),
  gateWaitlistOpen: boolEnv("GATE_WAITLIST_OPEN", true),
  gateOwnerTokens: process.env.GATE_OWNER_TOKENS || "",
  gateMaxSessions: numberEnv("GATE_MAX_SESSIONS", 20000, 10, 500000),
  gateMaxWaitlist: numberEnv("GATE_MAX_WAITLIST", 100000, 10, 500000),
  plan: VEYRA_CONFIG.plan.key,
  vpnDefaultProfile: process.env.VPN_DEFAULT_PROFILE || "",
  vpnProxyServer: process.env.VPN_PROXY_SERVER || "",
  vpnProxyUsername: process.env.VPN_PROXY_USERNAME || "",
  vpnProxyBypass: process.env.VPN_PROXY_BYPASS || "",
  vpnCrawlerProfile: process.env.VPN_CRAWLER_PROFILE || "",
  filterTemplateUrls: boolEnv("FILTER_TEMPLATE_URLS", true),
  maxDiscoveredUrlLength: numberEnv("MAX_DISCOVERED_URL_LENGTH", 4096, 256, 20000),
  maxCrossOriginResources: Math.min(numberEnv("MAX_CROSS_ORIGIN_RESOURCES", P.maxCrossOriginResources, 0, 10000), P.maxCrossOriginResources),
  skipLowValueThirdParty: boolEnv("SKIP_LOW_VALUE_THIRD_PARTY", true),
// Leave unset when the env var is absent: forcing "0" points Playwright at
  // node_modules/.local-browsers and hides the default ~/.cache/ms-playwright
  // install, which made a perfectly installed Chromium look "not installed".
  playwrightBrowsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH || null
});
try { fs.mkdirSync(CFG.authDataDir, { recursive: true }); } catch {}





function createPublicSocketLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    const opts = typeof options === "function" ? {} : (options || {});
    const cb = typeof options === "function" ? options : callback;
    Promise.resolve().then(() => withTimeout(resolve(hostname, { all: true, verbatim: true }), CFG.dnsTimeoutMs, "DNS lookup timed out.")).then(records => {
      if (!records?.length) throw Object.assign(new Error("Destination could not be resolved."), { code: "ENOTFOUND" });
      if (records.some(record => !assertIpPublic(record.address))) throw Object.assign(new Error("DNS resolved to a private or reserved address."), { code: "SSRF_BLOCKED" });
      const preferred = opts.family ? records.filter(record => record.family === opts.family) : records;
      const addresses = preferred.length ? preferred : records;
      if (opts.all) cb(null, addresses.map(record => ({ address: record.address, family: record.family })));
      else cb(null, addresses[0].address, addresses[0].family);
    }).catch(error => cb(error));
  };
}
const publicSocketLookup = createPublicSocketLookup();
const DIRECT_HTTP_AGENT = new UndiciAgent({
  connect: { timeout: 12000, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250, lookup: publicSocketLookup },
  // Keep upstream sockets warm longer and allow more parallel connections per
  // origin so a page's many subresources (same CDN/host) fetch concurrently
  // instead of queueing behind 24 sockets, and TCP/TLS handshakes are reused.
  keepAliveTimeout: 30000,
  keepAliveMaxTimeout: 60000,
  connections: 64,
  pipelining: 1,
  // undici's default response-header cap is 16KB; big-header sites (YouTube
  // serves Chrome 156 UAs ~19KB of headers) overflowed it and the document
  // fetch died with a generic "fetch failed". See src/network/header-cap.js.
  ...upstreamHeaderCapOptions()
});
const GOOGLE_ACCOUNTS_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16, lookup: createPublicSocketLookup() });

const shield = createShield(process.env, { lean: CFG.leanMode, log: (level, source, message) => setImmediate(() => serverLog(level, source, message)) });
// VPN profile discovery can log while the server module is still initializing.
const serverLogs = [];
let logSeq = 0;
// Trust exactly one proxy hop (Render's edge). "true" trusted every hop, so
// any caller could rotate X-Forwarded-For and reset every per-IP limiter.
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(shield.middleware);
// Veyra Access Gate: initialized below and applied after CORS, so a denied
// request is readable by the browser shell as a policy decision.
let accessGate = null;
let gateMiddleware = null;
// NOTE: the cross-session cookie handoff ("/api/handoff/cookies", the
// "Bring session back" bookmarklet, the paste-import form) was removed.
// Sign-in now happens inside the fast proxy itself: the site's login and
// OAuth pages load through the proxy in the session's own cookie jar, and
// OAuth popups open as proxied Veyra tabs with opener semantics relayed
// by the app. No cookie ever crosses between the user's browser and a
// Veyra session, or between two Veyra sessions.
const allowedOrigins = CFG.frontendOrigins.includes("*") ? true : CFG.frontendOrigins;
const browserCorsOptions = {
  origin: allowedOrigins,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  maxAge: 600,
  // Terminate browser preflights here. If these continue to the API fallback,
  // the browser sees a 404 and reports the request as a generic fetch failure.
  preflightContinue: false,
  exposedHeaders: ["X-Veyra-Request-ID", "X-Veyra-Canonical-URL", "X-Veyra-Challenge", "X-Veyra-Content-Type", "X-Veyra-Session-ID", "X-Veyra-Session-Expires", "Retry-After"]
};
/* Chrome's Private Network Access check: a page on the public web calling a
   server on this machine (the developer platform on GitHub Pages calling
   http://127.0.0.1:10000, for example) sends a preflight asking permission, and
   the request is refused unless the answer opts in. Only the header the browser
   asked for is set, and the origin rules below still decide who may call. */
app.use((req, res, next) => {
  if (req.get("Access-Control-Request-Private-Network")) res.set("Access-Control-Allow-Private-Network", "true");
  next();
});
const browserCors = cors(browserCorsOptions);
const proxyOptionsCors = cors({ ...browserCorsOptions, preflightContinue: true });
app.use((req, res, next) => {
  // A real OPTIONS request to a proxied resource is not a CORS preflight.
  if (req.method === "OPTIONS" && /^\/api\/(?:view|resource)\/?$/i.test(req.path) &&
      !req.get("Access-Control-Request-Method") && !req.get("Access-Control-Request-Headers")) return proxyOptionsCors(req, res, next);
  return browserCors(req, res, next);
});
app.use((req, res, next) => gateMiddleware ? gateMiddleware(req, res, next) : next());
installBrandRoutes(app, { frontendUrl: () => CFG.frontendUrl, version: VEYRA_VERSION, isPreviewBot: ua => shield.isPreviewBot(ua), hasProxiedReferer: req => !!proxiedPageFromReferer(req) });


app.use(["/api/resource", "/api/view"], express.raw({ type: () => true, limit: CFG.maxProxyBodyBytes, inflate: true }));
// ----- Veyra Relay: device egress ------------------------------------------
// A visitor can run relay/veyra-relay.js on their own machine and pair it with
// a code from the browser. Requests a site refused come back through that
// machine, so the site sees a network address it already trusts. The answer
// body can be a whole page, so this route parses its own body ahead of the
// global 256 kB JSON limit.
// Relay is a paid feature. The pairing code is the browsing session's own id,
// so the server can answer "whose relay is this" without trusting the relay:
// the session it belongs to names the account, and the account's plan decides.
// An agent-only test session has relay for review work, but no account and no
// administrator role. Keeping this access object separate means the relay gate
// cannot accidentally inherit the admin plan.
const AGENT_TEST_SESSION_MS = 10 * 60 * 1000;
const AGENT_TEST_ACCESS = Object.freeze({
  plan: "agent-test", label: "Agent test", relay: true, admin: false,
  sessionMinutes: AGENT_TEST_SESSION_MS / 60000, sessionLimitedByOverride: false
});
function secretDigest(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest();
}
// Only a header counts. A query parameter, user-agent string, or other
// client-supplied label is not proof, because any caller can invent those.
function agentTestTokenMatches(req) {
  const want = String(CFG.agentTestToken || "");
  if (want.length < 32) return false;
  const got = String(req?.get?.("x-veyra-agent-test") || "").trim();
  if (!got) return false;
  return crypto.timingSafeEqual(secretDigest(got), secretDigest(want));
}

// An administrator is never gated. A code with no live session cannot serve
// anything anyway, so it is refused rather than queued.
async function relayAccessFor(rawCode, req) {
  // Never answer "that relay is gone" while the durable record is still loading.
  await relayIdentities.ready;
  const code = normalizeRelayCode(rawCode);
  if (!code) return { ok: false, status: 400, error: 'Missing relay code.', code: 'RELAY_CODE_REQUIRED' };
  // The pairing code is minted per session and is not the session id. A
  // session id is a browsing capability and leaks in URLs; if it also served
  // as the relay code, anyone holding it could run (or hijack) that session's
  // relay and receive its Cookie header. The secret is issued once, with the
  // code, and never appears in a URL.
  let sid = '';
  let session = null;
  for (const [id, rec] of sessionManager.sessions) {
    if (rec.relayCode && rec.relayCode === code) { sid = id; session = rec; break; }
  }
  const secret = String(req?.get('x-veyra-relay-secret') || req?.query?.secret || '');
  if (!session) {
    // No live session behind the code. That is no longer the end of the relay:
    // identities minted for an account are durable, so a relay that was started
    // from an earlier session keeps answering until it is stopped or revoked.
    const identity = relayIdentities.verify(code, secret);
    if (!identity) {
      // A known code with the wrong secret is an auth failure, not a dead
      // relay: the visitor is told to copy the whole command, not to start over.
      if (relayIdentities.get(code)) {
        return { ok: false, status: 401, code: 'RELAY_SECRET_REQUIRED', error: 'This relay needs the secret that was issued with its pairing code. Copy the whole command from Veyra again.' };
      }
      return {
        ok: false, status: 410, code: 'RELAY_SESSION_GONE',
        error: 'This relay code is not live. Start the relay again from Veyra, or copy a fresh command from Settings → Veyra VPN → Veyra Relay.'
      };
    }
    const owner = identity.userId ? authStore.userById(identity.userId) : null;
    const ownerRole = owner && authStore.roleFor(owner.email) === 'admin' ? 'admin' : (identity.role === 'admin' ? 'admin' : 'user');
    const ownerAccess = subscriptions.describe({ userId: identity.userId || '', role: ownerRole });
    if (!ownerAccess.relay) {
      return {
        ok: false, status: 402, code: 'RELAY_PAYWALL', access: ownerAccess,
        error: 'Veyra Relay is part of a paid plan. Upgrade this account, then start the relay again with a fresh code.'
      };
    }
    return { ok: true, code, sid: '', session: null, user: owner, role: ownerRole, access: ownerAccess, identity, permanent: true };
  }
  // A durable identity and the session that issued it share one code, so accept
  // either secret: the session's (the command currently on screen) or the
  // account's durable one (the command the visitor already started).
  const expected = String(session.relaySecret || '');
  const sessionOk = !!expected && secret.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(expected));
  const identity = sessionOk ? null : relayIdentities.verify(code, secret);
  if (!sessionOk && !identity) {
    return { ok: false, status: 401, code: 'RELAY_SECRET_REQUIRED', error: 'This relay needs the secret that was issued with its pairing code. Copy the whole command from Veyra again.' };
  }
  const user = session.userId ? authStore.userById(session.userId) : null;
  const role = session.role === 'admin' || (user && authStore.roleFor(user.email) === 'admin') ? 'admin' : 'user';
  const agentTest = session.agentTest === true;
  const access = agentTest ? AGENT_TEST_ACCESS : subscriptions.describe({ userId: session.userId || '', role });
  if (!access.relay) {
    return {
      ok: false, status: 402, code: 'RELAY_PAYWALL', access,
      error: 'Veyra Relay is part of a paid plan. Upgrade this account, then start the relay again with a fresh code.'
    };
  }
  return { ok: true, code, sid, session, user, role: agentTest ? 'user' : role, access, identity: identity || null, permanent: !!identity };
}
function refuseRelay(res, verdict) {
  res.setHeader('cache-control', 'no-store');
  return respondError(res, verdict.status, verdict.error, verdict.code, verdict.access ? { plan: verdict.access.plan } : {});
}

// Every authenticated relay call proves the program is still running: keep the
// session it answers for alive, keep the durable identity warm, and make sure a
// live session is pointed at the relay the visitor actually started (which may
// have been minted for an earlier session).
function noteRelayLiveness(verdict) {
  if (!verdict?.ok) return;
  if (verdict.sid) {
    sessionManager.markRelay(verdict.sid);
    if (verdict.identity) deviceEgress.pairSession(verdict.sid, verdict.code);
  }
  // A relay answering on a durable identity carries whichever session is open
  // for its code, not only the one that started it. Hold every one of those so
  // ending a browsing session never looks like the relay going away.
  for (const sid of deviceEgress.sessionsForCode(verdict.code)) sessionManager.markRelay(sid);
  if (verdict.identity || verdict.permanent) relayIdentities.touch(verdict.code);
}

// A relayed answer can be a game engine: 25 MB of wasm cannot travel as one
// WebSocket frame of base64 JSON without either being refused or blocking
// every job behind it. Past a few megabytes the relay posts the body here as
// raw bytes with a small JSON envelope in a header, and only a small answer
// still goes through the tunnel. The limit is generous because base64 of a
// 64 MiB body is ~86 MiB; the raw form is half that.
app.post('/api/relay/result', express.raw({ type: '*/*', limit: '128mb' }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  const code = verdict.code;
  noteRelayLiveness(verdict);
  // The relay's uplink is the slow hop, so a relay that can compress its answer
  // does: gzip turns a 300 kB document into ~60 kB on the way up. Both forms are
  // accepted because a relay started before this shipped sends plain JSON.
  let raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''), 'utf8');
  if (raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try { raw = zlib.gunzipSync(raw, { maxOutputLength: 64 * 1024 * 1024 }); } catch { raw = Buffer.alloc(0); }
  }
  // Raw-bytes form: the envelope ({id,status,headers,...}) travels in a header
  // so the body is not inflated by a third on the way up the visitor's line.
  const envelope = String(req.get('x-veyra-relay-answer') || '');
  if (envelope) {
    let meta = null;
    try { meta = JSON.parse(envelope); } catch { meta = null; }
    if (!meta || !meta.id) return res.status(400).json({ error: 'Malformed relay answer.' });
    const payload = { ...meta, bodyB64: raw.toString('base64') };
    const accepted = deviceEgress.complete(code, payload.id, payload);
    return res.json({ ok: accepted });
  }
  let payload = null;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { payload = null; }
  if (!payload || !payload.id) return res.status(400).json({ error: 'Malformed relay answer.' });
  const accepted = deviceEgress.complete(code, payload.id, payload);
  res.json({ ok: accepted });
});

app.get('/api/relay/poll', async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  const code = verdict.code;
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  // The relay tells us what its program can do on every poll: `render` means it
  // can load a page in the visitor's own browser, which is how a relay-only
  // session shows a site that needs one instead of falling back to Veyra.
  // A polling relay names itself too, so a machine that never holds the tunnel
  // is still a machine this code has seen.
  if (req.query.inst || req.query.host) {
    deviceEgress.noteInstance(code, {
      id: req.query.inst || req.query.host,
      platform: req.query.os || "",
      browser: req.query.browser || "",
      connect: !!req.query.connect
    });
  }
  const job = await deviceEgress.poll(code, req.query.wait, req.query.caps, req.query.script);
  if (!job) return res.status(204).end();
  res.json({ job });
});

// The live view behind veyra://relay-overview/<secret>/<code>: what the relay
// is doing right now, request by request. Authenticated exactly like the relay
// itself (code + secret), so only the person holding the pairing command can
// watch their own machine's traffic. Nothing here is a browsing capability:
// paths are host-and-path only, and no header, cookie or body is ever returned.
app.get('/api/relay/overview', async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  const view = deviceEgress.overview(verdict.code);
  res.json({
    ok: true,
    relay: true,
    code: verdict.code,
    plan: verdict.access.plan,
    permanent: !!verdict.permanent,
    mode: RELAY_MODE,
    only: RELAY_MODE !== "fallback" && deviceEgress.connected(verdict.code),
    engine: RELAY_MODE === "required" ? "relay-required" : RELAY_MODE === "fallback" ? "relay-on-demand" : "relay-preferred",
    now: Date.now(),
    server: { version: VEYRA_VERSION, revision: /^[a-f0-9]{40}$/i.test(process.env.RENDER_GIT_COMMIT || "") ? process.env.RENDER_GIT_COMMIT : "" },
    ...view
  });
});

app.get('/api/relay/status', async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  const relayState = deviceEgress.status(verdict.code);
  // `script` is the build running on the visitor's machine, `scriptVersion` the
  // one this server is serving: when they differ the relay is between updates
  // (it re-checks every minute), and when `script` is empty the program predates
  // self-updating and needs one last manual start.
  const currentScript = readRelayScript().version;
  res.json({
    ...relayState,
    plan: verdict.access.plan, relay: true, permanent: !!verdict.permanent, mode: RELAY_MODE,
    only: RELAY_MODE !== "fallback" && deviceEgress.connected(verdict.code),
    scriptVersion: currentScript,
    upToDate: !!relayState.script && relayState.script === currentScript
  });
});

// Work Veyra hands to the computer.
//
// The relay stopped being only a way around a blocked page. A file the visitor
// downloads in Veyra lands in a folder on their own machine, and an app they
// ask to open opens there and reports back — the browser, the disk and the
// programs all live on the computer, and Veyra drives them through the relay
// instead of keeping a second copy of everything in the cloud.
app.post('/api/relay/task', express.json({ limit: '16kb' }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code || req.body?.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  const kind = String(req.body?.kind || '').toLowerCase();
  try {
    if (kind === 'download') {
      const url = String(req.body?.url || '');
      if (!url) return respondError(res, 400, 'A download needs an address.', 'DOWNLOAD_URL_REQUIRED');
      await assertPublicUrl(url);
      // The name is a name, not a path: anything that could climb out of the
      // folder is stripped before it is sent, so a download can never overwrite
      // a file the relay was not asked to touch.
      const raw = String(req.body?.name || '').split(/[\\/]/).pop() || '';
      const name = raw.replace(/[^\w.\- ()]/g, '').replace(/^\.+/, '').slice(0, 120);
      const result = await deviceEgress.task(verdict.code, { kind: 'download', url, name, sessionId: verdict.sid || '' });
      return res.json({ ok: true, ...result });
    }
    if (kind === 'open') {
      const target = String(req.body?.path || '');
      if (!target) return respondError(res, 400, 'Say which file to open.', 'OPEN_PATH_REQUIRED');
      const result = await deviceEgress.task(verdict.code, { kind: 'open', path: target, sessionId: verdict.sid || '' });
      return res.json({ ok: true, ...result });
    }
    // The return leg: a file that already landed on the computer is uploaded to
    // the handoff store, and Veyra answers with the link it can open. The bytes
    // never pass through this response, so a large file is a slow upload rather
    // than a 30 MB JSON body.
    if (kind === 'share') {
      const target = String(req.body?.path || '');
      if (!target) return respondError(res, 400, 'Say which file to send back.', 'SHARE_PATH_REQUIRED');
      const result = await deviceEgress.task(verdict.code, { kind: 'share', path: target, sessionId: verdict.sid || '', timeoutMs: 600000 });
      return res.json({ ok: true, ...result });
    }
    return respondError(res, 400, 'That is not something the relay can run.', 'RELAY_TASK_UNKNOWN');
  } catch (error) {
    return respondError(res, error.status || 502, error.message || 'The relay could not finish that.', error.code || 'RELAY_TASK_FAILED');
  }
});

// Which Veyra session this pairing code is holding.
//
// A pairing code belongs to a person's Veyra session, not to a machine: the
// relay app asks this once it is paired and makes that session's own folder on
// the computer — its downloads, its browser profile, its history. Nothing is
// shared between two people using the same relay, and nobody has to invent a
// folder name. Only the holder of the pairing secret gets an answer.
app.get('/api/relay/session', async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  const sessions = deviceEgress.sessionsForCode(verdict.code).map(sid => {
    const rec = sessionManager.peek(sid);
    // Who owns this session, not just which tab it is. The relay app keeps one
    // folder per person on the computer, so it needs the account behind the
    // session: every session the same person opens has to land in the folder
    // they already have, instead of a new one per tab.
    const user = rec?.userId ? authStore.userById(rec.userId) : null;
    const owner = user ? String(user.name || String(user.email || "").split("@")[0] || "").trim() : "";
    return {
      id: sid,
      createdAt: Number(rec?.createdAt) || 0,
      lastUsed: Number(rec?.lastUsed) || 0,
      requests: Number(rec?.requests) || 0,
      owner: owner.slice(0, 48),
      ownerId: user ? String(user.id) : "",
      live: !!rec
    };
  }).filter(item => item.live);
  sessions.sort((a, b) => b.lastUsed - a.lastUsed);
  res.json({ ok: true, code: verdict.code, sessions, now: Date.now() });
});

// A machine saying whether its browser can actually render. The relay learns
// this the hard way — the first page that needs a browser — and until now that
// knowledge lived only on the machine. With two computers paired to one code it
// matters where it lives: the computer holding the tunnel answers for both, so
// "every page fails instantly" is either this machine's browser or the other
// one's. The app posts what its own test found, and the status page can then
// name the computer that cannot render.
app.post('/api/relay/browser-test', express.json({ limit: "8kb" }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const record = deviceEgress.browserTestReport(verdict.code, body.id || body.host, {
    ok: body.ok,
    ms: body.ms,
    error: body.error,
    browser: body.browser
  });
  if (!record) return res.status(400).json({ ok: false, error: 'a machine name is required' });
  console.log(`[relay] ${record.host} reported its browser ${body.ok ? 'works' : 'cannot render'}`);
  res.json({ ok: true, machine: { id: record.id, canRender: record.canRender, browserTest: record.browserTest } });
});

// The relay script itself, served by the deployment it talks to. A running relay
// asks for this file, compares its hash with the copy it is running, and swaps
// itself over when they differ — so a relay started once keeps picking up fixes
// without the visitor restarting it by hand. Raw GitHub used to be the only
// source, and its CDN cache made "push, wait for the edge" part of the workflow.
const RELAY_SCRIPT_PATH = path.join(__dirname, "..", "relay", "veyra-relay.js");
let relayScriptCache = { at: 0, mtimeMs: -1, text: "", version: "" };
function readRelayScript() {
  try {
    const stat = fs.statSync(RELAY_SCRIPT_PATH);
    if (stat.mtimeMs !== relayScriptCache.mtimeMs) {
      const text = fs.readFileSync(RELAY_SCRIPT_PATH, "utf8");
      relayScriptCache = {
        at: Date.now(), mtimeMs: stat.mtimeMs, text,
        version: crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)
      };
    }
    return relayScriptCache;
  } catch { return { at: Date.now(), mtimeMs: -1, text: "", version: "" }; }
}
// A relay asks this one small question on a timer; the full script only comes
// down when the answer says it changed.
app.get("/api/relay/version", (req, res) => {
  const script = readRelayScript();
  res.setHeader("cache-control", "no-store");
  res.json({ ok: true, version: script.version, url: `${req.protocol}://${req.get("host")}/relay/veyra-relay.js` });
});
app.get(["/relay/veyra-relay.js", "/relay/veyra-relay"], (req, res) => {
  const script = readRelayScript();
  if (!script.text) return respondError(res, 404, "This server has no relay script to hand out.", "RELAY_SCRIPT_MISSING");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", "application/javascript; charset=utf-8");
  res.setHeader("x-veyra-relay-version", script.version);
  res.send(script.text);
});
// The relay prints this link once it is running so a second computer can join
// the same session without typing the code. The code travels in the fragment,
// which never reaches the server, so the page hands it to the app in the
// browser: the app opens with the pairing already attached and browses through
// the relay that is already running.
// ── handing a file back to Veyra ───────────────────────────────────────────
// The relay app downloads a file onto a computer that can reach it; Veyra runs
// somewhere else and cannot. So the app posts the bytes here with its pairing
// secret and gets back a link any Veyra window can open. Shares live in memory
// with a short life: this is a handoff, not storage.
const relayShares = new Map();
const SHARE_TTL_MS = 12 * 60 * 60 * 1000;
const SHARE_MAX_BYTES = 512 * 1024 * 1024;
const SHARE_MAX_TOTAL_BYTES = 1536 * 1024 * 1024;
const SHARE_MAX_COUNT = 48;
const SHARE_TYPES = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8", json: "application/json", js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", csv: "text/csv; charset=utf-8", log: "text/plain; charset=utf-8",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac",
  pdf: "application/pdf", zip: "application/zip", "7z": "application/x-7z-compressed",
  exe: "application/vnd.microsoft.portable-executable", msi: "application/x-msi"
};
function shareTypeFor(name) {
  const ext = String(name).split(".").pop().toLowerCase();
  return SHARE_TYPES[ext] || "application/octet-stream";
}
function shareFileName(raw) {
  // Anything a browser will accept as one path segment, and nothing that can
  // climb out of it: no separators, no control characters, no leading dots.
  const cleaned = Array.from(String(raw || "file"))
    .map(char => (/[\w.\- ()\[\]]/.test(char) ? char : "-"))
    .join("")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || "file";
}
function pruneShares() {
  const now = Date.now();
  for (const [id, share] of relayShares) if (share.expiresAt <= now) relayShares.delete(id);
  if (relayShares.size <= SHARE_MAX_COUNT) {
    let total = 0;
    for (const share of relayShares.values()) total += share.size;
    if (total <= SHARE_MAX_TOTAL_BYTES) return;
  }
  const oldest = [...relayShares.entries()].sort((a, b) => a[1].at - b[1].at);
  while (oldest.length > SHARE_MAX_COUNT) {
    const [id] = oldest.shift();
    relayShares.delete(id);
  }
  let total = 0;
  for (const share of relayShares.values()) total += share.size;
  while (total > SHARE_MAX_TOTAL_BYTES && oldest.length) {
    const [id, share] = oldest.shift();
    relayShares.delete(id);
    total -= share.size;
  }
}
app.post("/api/relay/share", express.raw({ type: "*/*", limit: "512mb" }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader("cache-control", "no-store");
  let envelope = {};
  try { envelope = JSON.parse(String(req.get("x-veyra-relay-file") || "{}")); } catch {}
  const body = req.body;
  if (!Buffer.isBuffer(body) || !body.length) return respondError(res, 400, "The upload arrived empty.", "RELAY_SHARE_EMPTY");
  if (body.length > SHARE_MAX_BYTES) return respondError(res, 413, "That file is larger than the 512 MB handoff limit.", "RELAY_SHARE_TOO_BIG");
  const name = shareFileName(envelope.name || "file");
  pruneShares();
  const id = crypto.randomBytes(9).toString("base64url");
  const expiresAt = Date.now() + SHARE_TTL_MS;
  relayShares.set(id, {
    id, name, size: body.length, at: Date.now(), expiresAt,
    type: shareTypeFor(name), data: body,
    by: verdict.session?.host || verdict.identity?.label || "a relay"
  });
  const url = `${req.protocol}://${req.get("host")}/r/${id}/${encodeURIComponent(name)}`;
  console.log(`[relay] stored ${name} (${(body.length / 1048576).toFixed(1)} MB) for handoff`);
  res.json({ ok: true, id, url, name, size: body.length, expiresAt });
});
app.get("/r/:id/:name", (req, res) => {
  const share = relayShares.get(String(req.params.id || ""));
  if (!share || share.expiresAt <= Date.now()) {
    if (share) relayShares.delete(share.id);
    return respondError(res, 404, "That handoff has expired. Send the file again from the relay app.", "RELAY_SHARE_GONE");
  }
  res.setHeader("cache-control", "private, max-age=3600");
  res.setHeader("content-type", share.type);
  res.setHeader("content-length", String(share.size));
  res.setHeader("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(share.name)}`);
  res.setHeader("x-content-type-options", "nosniff");
  res.end(share.data);
});

app.get(["/relay", "/relay/"], (req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("referrer-policy", "no-referrer");
  res.type("html").send(relayJoinPage({ appUrl: relayAppUrl() }));
});
function relayAppUrl() {
  // VEYRA_FRONTEND_URL may already point at the app directory, so joining a
  // second /web/ produced /web/web/ and led nowhere.
  const base = String(CFG.frontendUrl || "").replace(/\/+$/, "");
  const appRoot = !base
    ? "https://homekidchud.github.io/VeyraBrowser/web"
    : (/\/web$/i.test(base) ? base : `${base}/web`);
  // A pairing link has to open the browser, not the app's landing page. The
  // router serves "/" as marketing copy, so a #relay fragment there is read
  // and then dropped when the visitor never enters the browser — the link
  // looked like it did nothing and the session kept its own unused relay code.
  return `${appRoot}/browse`;
}
// A browser session may carry unpacked Chrome extensions (up to 16 MB each,
// 24 MB in total per request), which is far past the 256 kB JSON limit used
// everywhere else.
// Parsing this one route first keeps every other endpoint on the small budget;
// the global parser below then sees the body already read and skips it.
const browserSessionJson = express.json({ limit: "34mb", verify: (req, res, buf) => {
  if (buf && buf.length) req.rawBody = buf;
} });
app.use((req, res, next) => (
  req.method === "POST" && /^\/api\/browser\/session\/?$/.test(req.path)
    ? browserSessionJson(req, res, next)
    : next()
));
app.use(express.json({ limit: "256kb", verify: (req, res, buf) => {
  // Keep the exact bytes for versioned request signatures (v3). Bounded by the
  // same 256 kB parser limit, so this is not an unbounded body copy.
  if (buf && buf.length) req.rawBody = buf;
} }));
app.use(express.urlencoded({ extended: false, limit: CFG.maxFormBodyBytes }));

// ---------- Versioned API surface ----------
// /api/v1 is the public platform API (API keys). The browsing API is versioned
// separately: v2 proves the caller holds the session secret, v3 signs each
// request, and v4 uses a short-lived scoped capability token. Every version
// resolves to the same handlers, but the credential check happens before the
// route can read a session.
const VERSIONED_API = Object.freeze({
  2: { status: "stable", auth: "session-secret" },
  3: { status: "stable", auth: "signed-request" },
  4: { status: "beta", auth: "capability-token" }
});
// Browser-facing pages for each version root and its documentation. Kept out
// of the JSON middleware below because they are HTML, not API responses.
const API_PAGE_PROFILES = Object.freeze({
  1: { status: "legacy", auth: "session-secret" },
  ...VERSIONED_API
});
const apiVersionPages = require("./api-version-pages");
function sendApiPage(res, html) {
  res.set("Cache-Control", "public, max-age=300");
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  return res.type("html").send(html);
}
for (const [versionKey, profile] of Object.entries(API_PAGE_PROFILES)) {
  const version = Number(versionKey);
  app.get([`/api/v${version}`, `/api/v${version}/`], (req, res) =>
    sendApiPage(res, apiVersionPages.versionLandingPage(version, profile)));
  app.get([`/api/v${version}/doc`, `/api/v${version}/doc/`], (req, res) =>
    sendApiPage(res, apiVersionPages.versionDocPage(version, profile,
      Object.entries(API_PAGE_PROFILES).map(([v, p]) => ({ version: Number(v), ...p })))));
}
app.use((req, res, next) => {
  // Only the browsing surfaces are versioned here. /api/v1 is the public
  // platform API, and /api/v2/venues is the search API, so neither is touched.
  const match = req.path.match(/^\/api\/v(\d+)(\/(?:session|vpn|cast|browser)(?:\/.*)?)$/);
  if (!match || match[1] === "1") return next();
  const version = Number(match[1]);
  if (!VERSIONED_API[version]) return respondError(res, 404, "That Veyra API version does not exist.", "API_VERSION_UNSUPPORTED");
  const suffix = match[2] || "/";
  const query = req.url.slice(req.path.length);
  req.apiVersion = version;
  req.apiOriginalPath = req.path;
  res.set("Veyra-API-Version", String(version));
  res.set("Veyra-API-Auth", VERSIONED_API[version].auth);
  res.set("Cache-Control", "no-store");
  req.url = "/api" + suffix + query;
  return enforceVersionAuth(req, res, next);
});
// A pairing link carries the code and secret of a relay that is already
// running. The app hands them back here, so its own session uses that relay
// instead of the visitor repeating the code by hand. Holding both values is the
// same access the link already grants; the plan is checked against the session
// that owns the code, not the caller.
// This route must be registered after the version router above: Express
// continues from the next layer after a rewrite, so a handler declared before
// it can never match /api/v2/session/:sid/relay/pair. That is the endpoint the
// app calls (it upgrades every session route once it holds the secret), and
// registering the handler earlier made pairing answer "Unknown Veyra API
// route" and left the session on its own unused relay code.
app.post('/api/session/:sid/relay/pair', async (req, res) => {
  const sid = normalizeSessionId(req.params.sid);
  if (!sid || !sessionManager.peek(sid)) {
    return respondError(res, 404, "Veyra session not found. Start a new session.", "SESSION_NOT_FOUND");
  }
  const verdict = await relayAccessFor(req.body?.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  // Pairing is the visitor choosing a relay again, so an earlier Disconnect no
  // longer keeps this session away from it. The session record is what Settings
  // reads back, so it must change with the live tunnel: updating only the
  // device-egress binding left the old code on screen and let later lookups
  // resurrect it after the visitor had connected a different relay.
  const bound = sessionManager.peek(sid);
  const pairingSecret = String(req.get('x-veyra-relay-secret') || req.query?.secret || '');
  if (bound) {
    bound.relayCode = verdict.code;
    bound.relaySecret = pairingSecret;
    bound.relayPermanent = !!verdict.permanent;
    // An explicit pairing is not the legacy "upgrade this session to the
    // account identity" case handled below. Without this flag a signed-in
    // session that deliberately paired another relay would have its choice
    // overwritten on the next Settings read.
    bound.relayExplicit = true;
    bound.relayOff = false;
  }
  deviceEgress.pairSession(sid, verdict.code);
  // The relay is now this session's exit, so any hosted Chromium tab it was
  // already driving is closed: a page rendered in Veyra's browser would defeat
  // the relay just as surely as a direct fetch.
  const paired = sessionManager.peek(sid);
  for (const browserSid of [...(paired?.browserSessions || [])]) {
    try { await browserEngine.stop(browserSid); } catch {}
  }
  res.setHeader('cache-control', 'no-store');
  res.json({ ok: true, code: verdict.code, paired: true, status: deviceEgress.status(verdict.code) });
});
// Letting go of a relay is the visitor's decision, and it is not the same as
// revoking it: the program on their computer may still be running for their
// account, and re-connecting should not need a new command. Disconnecting only
// ends this session's binding, so the next request goes wherever the session's
// own settings say, and the identity stays alive for a later pairing.
app.post('/api/session/:sid/relay/unpair', async (req, res) => {
  const sid = normalizeSessionId(req.params.sid);
  const rec = sid ? sessionManager.peek(sid) : null;
  if (!sid || !rec) return respondError(res, 404, "Veyra session not found. Start a new session.", "SESSION_NOT_FOUND");
  // This route sits above the legacy session-secret gate (it has to, so the
  // versioned router can rewrite to it), so it checks the secret itself rather
  // than letting a session id alone unpair a relay.
  if (!sessionSecretMatches(req, rec)) {
    return respondError(res, 403, "This Veyra session needs its session secret. Reload Veyra to start a fresh session.", "SESSION_SECRET_REQUIRED");
  }
  deviceEgress.unpairSession(sid);
  rec.relayCode = '';
  rec.relaySecret = '';
  rec.relayPermanent = false;
  rec.relayExplicit = false;
  // Remember that this was a decision, not a lost relay: without the flag the
  // next Settings visit would silently attach the account identity again and
  // the visitor's Disconnect would never hold.
  rec.relayOff = true;
  res.setHeader('cache-control', 'no-store');
  res.json({ ok: true, unpaired: true });
});
// Legacy (unversioned) session routes still work, but only with the session
// secret. A session id alone must never read a cookie jar or drive a session.
app.use((req, res, next) => {
  if (req.apiVersion) return next();
  const sid = requestSessionSid(req);
  if (!sid) return next();
  const rec = sessionManager.peek(sid);
  if (!rec) return next();
  if (sessionSecretMatches(req, rec)) return next();
  return respondError(res, 403, "This Veyra session needs its session secret. Reload Veyra to start a fresh session.", "SESSION_SECRET_REQUIRED");
});
app.get("/api/versions", (req, res) => {
  res.set("Cache-Control", "no-store").json({
    ok: true,
    current: 2,
    versions: [
      {
        version: 1,
        status: "legacy",
        auth: "session-secret",
        note: "Unprefixed routes. Session routes require the session secret.",
        landing: "/api/v1/",
        docs: "/api/v1/doc"
      },
      ...Object.entries(VERSIONED_API).map(([version, profile]) => ({
        version: Number(version),
        ...profile,
        landing: `/api/v${version}/`,
        docs: `/api/v${version}/doc`
      }))
    ]
  });
});

app.use(["/api/session", "/api/browser/session", "/api/search"], (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.query.private === "1" || (req.baseUrl === "/api/search" && !authStore.userFromRequest(req))) req.veyraPrivateTraffic = true;
  next();
});


app.use((req, res, next) => {
  if (req.path.startsWith("/api/")) sessionManager.activity();
  const m = req.path.match(/^\/api\/crawl\/([^/]+)/);
  if (m) { const j = jobs.get(m[1]); if (j) j.lastPolledAt = Date.now(); }
  next();
});

const jobs = new Map();
const activeByRoot = new Map();
const proxyCache = new Map();
const fetchInflight = new Map();
const revalidateInflight = new Map();
const searchCache = new Map();
const sessionPolicyFile = new SessionPolicyFile({
  dataDir: CFG.authDataDir,
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
// An administrator who set a session duration expects it to outlive the
// process, not just the tab. The saved policy is read once at boot and applied
// over the defaults; anything unreadable keeps the configured value.
const savedSessionPolicy = sessionPolicyFile.load();
const runtimeSessionPolicy = {
  guestTimeLimitMs: CFG.sessionTimeLimitMs,
  adminTimeLimitMs: CFG.adminSessionTimeLimitMs,
  idleTtlMs: CFG.sessionIdleTtlMs,
  maxAgeMs: CFG.sessionMaxAgeMs,
  maxSessions: CFG.maxProxySessions
};
if (savedSessionPolicy) {
  for (const key of Object.keys(runtimeSessionPolicy)) {
    const value = Number(savedSessionPolicy[key]);
    if (Number.isFinite(value) && value >= 0) runtimeSessionPolicy[key] = value;
  }
}
const sessionManager = new SessionManager({
  maxSessions: runtimeSessionPolicy.maxSessions, idleTtlMs: runtimeSessionPolicy.idleTtlMs, hardTtlMs: runtimeSessionPolicy.maxAgeMs, timeLimitMs: runtimeSessionPolicy.guestTimeLimitMs,
  maxCookieBytes: CFG.sessionMaxCookieBytes, serverIdleMs: CFG.serverIdleSleepMs,
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
const proxySessions = sessionManager.sessions;
const mongoStore = new MongoStore({ uri: CFG.mongoUri, dbName: CFG.mongoDb, maxPoolSize: CFG.mongoPoolSize, cacheBodyMaxBytes: CFG.mongoCacheBodyMaxBytes, cacheTtlMs: CFG.mongoCacheTtlMs });
// A permanent relay has to survive a deploy, and a container's filesystem does
// not. Mirror identities into MongoDB and hydrate them back on boot.
relayIdentities.attachPersistence(mongoStore);
const neuralModel = new NeuralCrawlerModel({
  savePath: process.env.NEURAL_MODEL_PATH || path.join(CFG.authDataDir, "neural-model.json"),
  saveIntervalMs: numberEnv("NEURAL_MODEL_SAVE_INTERVAL_MS", 60000, 5000, 86400000)
});
neuralModel.load();
const neuralTrainer = new NeuralLearningWorker({
  model: neuralModel, persistence: mongoStore, modelId: "relevance-v1",
  intervalMs: numberEnv("NEURAL_TRAIN_INTERVAL_MS", 5000, 250, 300000),
  batchSize: numberEnv("NEURAL_TRAIN_BATCH_SIZE", 32, 1, 256),
  maxQueue: numberEnv("NEURAL_TRAIN_QUEUE_MAX", 5000, 100, 100000),
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
const learnFromPublicCrawls = boolEnv("NEURAL_PUBLIC_CRAWL_TRAINING", false);
const observePublicCrawl = learnFromPublicCrawls ? createPublicCrawlTrainer({
  model: neuralModel,
  enqueue: example => neuralTrainer.enqueuePersistent(example)
}) : null;
const authStore = new AuthStore({
  dataDir: CFG.authDataDir, secret: CFG.authSecret, tokenTtlMs: CFG.authTokenTtlMs,
  adminEmails: CFG.adminEmails, allowSignup: CFG.authAllowSignup, signupKey: CFG.authSignupKey, persistence: mongoStore, testMode: CFG.testMode,
  
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
const subscriptions = new SubscriptionStore({
  dataDir: CFG.authDataDir, persistence: mongoStore,
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
const publisherMedia = createPublisherMedia({
  log: (level, message) => setImmediate(() => serverLog(level, "PUBLISHER_MEDIA", message))
});

// Access gate — invite-only front door for the whole service.
const accessPolicy = new AccessPolicy({ dataDir: CFG.authDataDir, enabled: CFG.gateEnabled, waitlistOpen: CFG.gateWaitlistOpen, persistence: mongoStore });
accessGate = new AccessGate({
  enabled: CFG.gateEnabled, dataDir: CFG.authDataDir,
  rotateMs: CFG.gateRotateMs, graceMs: CFG.gateGraceMs, sessionTtlMs: CFG.gateSessionTtlMs,
  waitlistOpen: CFG.gateWaitlistOpen, ownerTokens: CFG.gateOwnerTokens,
  adminToken: CFG.adminToken, maxSessions: CFG.gateMaxSessions, maxWaitlist: CFG.gateMaxWaitlist,
  frontendUrl: CFG.frontendUrl,
  persistence: mongoStore, policy: accessPolicy, staffRequest: isGateStaffRequest,
  log: (level, source, message) => setImmediate(() => serverLog(level, source, message))
});
gateMiddleware = accessGate.middleware();
void accessPolicy.ready().then(() => serverLog("info", "GATE", `Browser access: ${accessPolicy.state.mode}; waitlist ${accessPolicy.state.waitlistOpen ? "open" : "closed"}.`))
  .catch(e => serverLog("warn", "GATE", e.message));
void accessGate.hydrateFromPersistence();

class Semaphore {
  constructor(limit) { this.limit = Math.max(1, limit); this.active = 0; this.waiters = []; }
  get available() { return Math.max(0, this.limit - this.active); }
  get queued() { return this.waiters.length; }
  async acquire(signal) {
    if (signal?.aborted) throw new Error("Operation cancelled.");
    if (this.active < this.limit) { this.active += 1; return () => this.release(); }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error("Operation cancelled."));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }
  release() {
    this.active = Math.max(0, this.active - 1);
    while (this.waiters.length && this.active < this.limit) {
      const waiter = this.waiters.shift();
      if (waiter.signal?.aborted) { waiter.reject(new Error("Operation cancelled.")); continue; }
      this.active += 1;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(() => this.release());
      break;
    }
  }
}
const fetchSemaphore = new Semaphore(CFG.maxActiveFetches);
const proxyWarmSemaphore = new Semaphore(CFG.proxyWarmConcurrency);
const runtimeGuard = { pressure: false, critical: false, lastNotice: 0 };

// --- Rendered-page cache ---------------------------------------------------
// Keyed by session + requested URL + a per-session generation counter that any
// state-changing proxy request bumps, so a login POST or form submit can never
// be answered with HTML from before the change.
const viewCache = new Map();
const viewCacheGen = new Map();
let viewCacheBytes = 0;
function viewCacheKey(sid, url, variant = "") {
  return `${sid}|${viewCacheGen.get(sid) || 0}|${variant}|${url}`;
}
function bumpViewCacheGeneration(sid) {
  if (!sid) return;
  viewCacheGen.set(sid, (viewCacheGen.get(sid) || 0) + 1);
  if (viewCacheGen.size > 5000) viewCacheGen.clear();
  const prefix = `${sid}|`;
  for (const key of viewCache.keys()) if (key.startsWith(prefix)) {
    const entry = viewCache.get(key);
    viewCacheBytes -= entry?.size || 0;
    viewCache.delete(key);
  }
}
function viewCacheGet(key, { allowStale = false } = {}) {
  const entry = viewCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age > CFG.viewCacheTtlMs + CFG.viewCacheStaleMs) {
    viewCache.delete(key);
    viewCacheBytes -= entry.size;
    return null;
  }
  const stale = age > CFG.viewCacheTtlMs;
  if (stale && !allowStale) return null;
  // Refresh LRU position without extending the freshness window.
  viewCache.delete(key);
  viewCache.set(key, entry);
  entry.stale = stale;
  return entry;
}
// Background refresh of a stale entry: replay the same request against this
// process on loopback, which runs the normal rewrite path and replaces the
// cached copy. Coalesced per key and rate-limited so a burst of stale hits
// costs one upstream fetch.
const viewRevalidating = new Map();
function scheduleViewRevalidate(req, key) {
  if (!CFG.viewCacheEnabled || viewRevalidating.has(key)) return;
  // Each revalidation costs a full fetch and rewrite. On a small instance two
  // at once starve the event loop and every other page waits, so a refresh
  // waits for the one already running.
  if (viewRevalidating.size >= 1) return;
  const now = Date.now();
  const last = viewRevalidating.get(key) || 0;
  if (last && now - last < 10000) return;
  viewRevalidating.set(key, now);
  const headers = {
    "x-veyra-revalidate": "1",
    accept: String(req.get("accept") || "text/html,*/*;q=0.8"),
    "accept-language": String(req.get("accept-language") || "en-GB,en;q=0.9"),
    "user-agent": String(req.get("user-agent") || ""),
    "sec-fetch-dest": String(req.get("sec-fetch-dest") || "document"),
    "sec-fetch-mode": String(req.get("sec-fetch-mode") || "navigate")
  };
  if (req.get("cookie")) headers.cookie = String(req.get("cookie"));
  const target = `http://127.0.0.1:${PORT}${req.originalUrl}`;
  fetch(target, { headers, redirect: "manual", signal: AbortSignal.timeout(25000) })
    .then(r => r.arrayBuffer())
    .catch(() => {})
    .finally(() => { setTimeout(() => viewRevalidating.delete(key), 10000).unref?.(); });
}
function viewCachePut(key, entry) {
  if (!CFG.viewCacheEnabled) return;
  const size = entry.size || 0;
  if (size <= 0 || size > CFG.viewCacheMaxBodyBytes) return;
  const existing = viewCache.get(key);
  if (existing) { viewCacheBytes -= existing.size; viewCache.delete(key); }
  entry.at = Date.now();
  viewCache.set(key, entry);
  viewCacheBytes += size;
  while (viewCache.size > CFG.viewCacheMaxEntries || viewCacheBytes > CFG.viewCacheMaxTotalBytes) {
    const oldest = viewCache.keys().next();
    if (oldest.done) break;
    const victim = viewCache.get(oldest.value);
    viewCacheBytes -= victim?.size || 0;
    viewCache.delete(oldest.value);
  }
  if (viewCacheBytes < 0) viewCacheBytes = 0;
}
// --- Shared guest page cache -----------------------------------------------
// A rewritten page is mostly the same for every guest visitor; only the session
// id embedded in it differs. The first guest to open a page pays for the fetch
// and rewrite (seconds on a small instance), later guests get the cached copy
// with their own session id swapped in. Only pages fetched with no cookies for
// the site qualify, so nothing personalised is ever shared. Cookies the page
// set for that first guest are replayed into the new session's jar so the
// page's own resources behave the same.
const sharedViewCache = new Map();
let sharedViewCacheBytes = 0;
// Guest sessions are private by design (no caching of their traffic), so the
// shared tier serves signed-in sessions unless the operator opts guests out (VIEW_SHARED_GUESTS=false).
const SHARED_VIEW_GUESTS = boolEnv("VIEW_SHARED_GUESTS", true);
const SHARED_VIEW_TTL_MS = 300000;
const SHARED_VIEW_MAX_ENTRIES = 24;
const SHARED_VIEW_MAX_BYTES = 24 * 1024 * 1024;
function sharedViewKey(req, canonical, variant) {
  return [canonical, variant, String(req.get("User-Agent") || "").slice(0, 160), String(req.get("Accept-Language") || "").slice(0, 40)].join("|");
}
function sharedViewGet(key) {
  const entry = sharedViewCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > SHARED_VIEW_TTL_MS) { sharedViewCache.delete(key); sharedViewCacheBytes -= entry.size; return null; }
  sharedViewCache.delete(key); sharedViewCache.set(key, entry);
  return entry;
}
function sharedViewPut(key, entry) {
  if (!CFG.viewCacheEnabled || !entry.size || entry.size > CFG.viewCacheMaxBodyBytes) return;
  const old = sharedViewCache.get(key);
  if (old) { sharedViewCacheBytes -= old.size; sharedViewCache.delete(key); }
  entry.at = Date.now();
  sharedViewCache.set(key, entry);
  sharedViewCacheBytes += entry.size;
  while (sharedViewCache.size > SHARED_VIEW_MAX_ENTRIES || sharedViewCacheBytes > SHARED_VIEW_MAX_BYTES) {
    const oldest = sharedViewCache.keys().next();
    if (oldest.done) break;
    sharedViewCacheBytes -= sharedViewCache.get(oldest.value)?.size || 0;
    sharedViewCache.delete(oldest.value);
  }
  if (sharedViewCacheBytes < 0) sharedViewCacheBytes = 0;
}
function mutationTouchesView(req, method) {
  if (method !== "POST") return true; // PUT/PATCH/DELETE are real writes
  const dest = String(req.get("Sec-Fetch-Dest") || "").toLowerCase();
  if (dest === "document" || dest === "iframe" || dest === "frame") return true;
  const type = String(req.get("Content-Type") || "").toLowerCase();
  if (/application\/(?:x-www-form-urlencoded|multipart\/form-data|csp-report)/.test(type)) return true;
  if (/application\/json/.test(type) && /(?:login|log-in|signin|sign-in|signup|register|logout|password|session|auth|token|cart|checkout|basket|order|payment|subscribe|vote|comment|post|message|save|upload)/i.test(String(req.query?.url || ""))) return true;
  return false;
}
const VIEW_CACHE_SKIP_HEADERS = new Set([
  "x-veyra-request-id", "x-veyra-session-expires", "x-veyra-cache",
  "etag", "last-modified", "content-length", "date", "connection", "keep-alive"
]);
function effectiveCrawlerConcurrency(job = null) {
  let limit = CFG.maxActiveFetches;
  
  if (job) { const running = activeCrawlCount(); if (running > 1) limit = Math.max(2, Math.ceil(limit / running)); }
  
  
  if (!job?.pageAccelerator && browserEngine && browserEngine.status().sessions > 0) limit = Math.min(limit, CFG.browserCrawlerConcurrency);
  if (job?.pageAccelerator && CFG.leanMode && browserEngine && browserEngine.status().sessions > 0) limit = Math.min(limit, 1);
  if (runtimeGuard.pressure) limit = Math.min(limit, Math.max(1, Math.floor(limit / 2)));
  if (runtimeGuard.critical) limit = 1;
  return Math.max(1, limit);
}
function clearHotCachesForPressure() {
  const clearSome = (map, maxKeep = 10) => { while (map.size > maxKeep) map.delete(map.keys().next().value); };
  clearSome(proxyCache, Math.min(10, CFG.maxCacheEntries));
  clearSome(searchCache, 10);
  while (dnsPublicCache && dnsPublicCache.size > 500) dnsPublicCache.delete(dnsPublicCache.keys().next().value);
}

const vpnManager = IS_THREAD_WORKER
  ? { dispatcherForSession() { return undefined; }, dispatcherForCrawler() { return undefined; }, status() { return {}; } }
  : new VpnManager((level, source, message) => serverLog(level, source, message));

const browserEngine = new BrowserEngine(
  CFG,
  assertPublicUrl,
  (level, source, message) => serverLog(level, source, message),
  (session, row) => {
    try {
      if (!session?.jobId || !row?.url) return;
      const job = jobs.get(session.jobId);
      if (!job || job.done || job.stopRequested) return;
      const u = normalizeUrl(row.url);
      if (!u) return;
      job.browserDiscoveredCount = Number(job.browserDiscoveredCount || 0);
      job.browserDiscoveredHosts ||= new Set();
      const h = hostOf(u);
      if (job.browserDiscoveredCount >= CFG.maxBrowserDiscovered) return;
      if (!job.browserDiscoveredHosts.has(h) && job.browserDiscoveredHosts.size >= CFG.maxBrowserDiscoveredHosts) return;
      job.browserDiscoveredHosts.add(h);
      job.browserDiscoveredCount += 1;
      const hint = row.resourceType === 'document' ? 'html' : row.resourceType === 'stylesheet' ? 'css' : row.resourceType === 'script' ? 'js' : row.resourceType === 'image' ? 'image' : row.resourceType === 'font' ? 'font' : row.resourceType === 'media' ? 'media' : typeFor(u);
      addLink(job, u, hint, session.canonicalUrl || job.root, row.resourceType === 'document' ? 'browser-navigation' : 'browser-network');
    } catch {}
  },
  vpnManager
);

const workerPool = (!IS_THREAD_WORKER && CFG.parseWorkers > 0 && (require.main === module || process.env.VEYRA_POOL_IN_TESTS === "1"))
  ? new WorkerPool({ size: CFG.parseWorkers, taskTimeoutMs: CFG.parseWorkerTimeoutMs, heapMb: CFG.parseWorkerHeapMb, log: (level, source, message) => serverLog(level, source, message) })
  : null;


const failoverController = IS_THREAD_WORKER ? null : new FailoverController({
  failureThreshold: numberEnv("FAILOVER_FAILURE_THRESHOLD", 3, 1, 10),
  cooldownMs: numberEnv("FAILOVER_COOLDOWN_MS", 60000, 5000, 300000),
  memoryThreshold: floatEnv("FAILOVER_MEMORY_THRESHOLD", 0.80, 0.50, 0.99),
  memoryCritical: floatEnv("FAILOVER_MEMORY_CRITICAL", 0.90, 0.60, 0.99),
  log: (level, source, message) => serverLog(level, source, message)
});



const snapshotStore = IS_THREAD_WORKER ? null : new SnapshotStore({
  log: (level, source, message) => serverLog(level, source, message)
});


if (!IS_THREAD_WORKER) {
  browserEngine.setFailoverCallbacks({
    onCrash: (session, reason) => {
      if (session?.proxySessionId) {
        failoverController.recordBrowserResult(session.proxySessionId, false, reason);
      }
    },
    onStorageState: (proxySessionId, storageState, chromiumUserAgent = "") => {
      
      if (storageState?.cookies && sessionManager.has(proxySessionId) && !sessionManager.checkLimit(proxySessionId)) {
        sessionManager.importPlaywrightCookies(proxySessionId, storageState.cookies, chromiumUserAgent);
      }
    },
    onVerification: (session, challenge) => {
      
      if (session?.proxySessionId) {
        sessionManager.pauseForVerification(session.proxySessionId, challenge?.type || 'challenge');
      }
    }
  });
}


sessionManager.on("expire", (sid, rec, reason) => {
  const suffix = ` | sid=${sid}`;
  for (const map of [proxyCache, fetchInflight, revalidateInflight]) {
    for (const key of map.keys()) if (key.endsWith(suffix)) map.delete(key);
  }
  for (const [key, context] of clientLastResolvedPage) if (context.sid === sid) clientLastResolvedPage.delete(key);
  try { vpnManager.disconnect?.(sid); } catch {}
  
  try { renewingManager?.clearSession(sid); } catch {}
  
  try { for (const j of jobs.values()) if (j.sessionId === sid && !j.done && !j.stopRequested) { if (!j.started) dequeueCrawl(j); j.stopRequested = true; j.stopReason = `session-${reason}`; } } catch {}
  if (reason === "limit") serverLog("info", "SESSION", `Session ${sid.slice(0, 8)}… reached its ${Math.round((rec.timeLimitMs ?? CFG.sessionTimeLimitMs) / 1000)}s time limit and was deleted.`);
  try { scriptDirsBySession.delete(sid); } catch {}
  
  if (failoverController) failoverController.breakers.delete(sid);
  if (snapshotStore) snapshotStore.clearSession(sid);
  
  // Delete legacy rows, if present. Live cookies and snapshots are RAM-only.
  if (mongoStore.enabled) {
    void mongoStore.deleteSessionCookies(sid).catch(() => {});
    void mongoStore.deleteSessionSnapshots(sid).catch(() => {});
  }
  return browserEngine.stopForProxySession?.(sid);
});
sessionManager.on("sleep", async () => {
  await browserEngine.shedIdle(0).catch(() => {});
  if (browserEngine.browser && !browserEngine.sessions.size) {
    await browserEngine.browser.close().catch(() => {});
    browserEngine.browser = null; browserEngine.playwright = null;
  }
  proxyCache.clear(); searchCache.clear(); dnsPublicCache.clear();
  for (const j of jobs.values()) if (j.seed && !j.done) j.backgroundPaused = true;
});
sessionManager.on("wake", () => { for (const j of jobs.values()) if (j.seed && !j.done && !runtimeGuard.critical) j.backgroundPaused = false; });
if (!IS_THREAD_WORKER) sessionManager.start();




const browserEngineTimer = IS_THREAD_WORKER ? null : setInterval(() => {
  browserEngine.expireIdle().catch(() => {});
  
  if (failoverController) {
    const activeIds = new Set([...sessionManager.sessions.keys()]);
    failoverController.cleanup(activeIds);
  }
  if (snapshotStore) {
    const activeIds = new Set([...sessionManager.sessions.keys()]);
    snapshotStore.cleanup(activeIds);
  }
}, 30000);
browserEngineTimer?.unref?.();
// Small, bounded history for the admin graph. Values are aggregates only: no
// URLs, cookies, tokens, request bodies, or user identifiers are retained.
const metricsHistory = [];
let metricsLast = { requests: 0, errors: 0, at: Date.now() };
function metricsSample() {
  const mem = process.memoryUsage();
  const browser = browserEngine.status();
  const requests = requestLog.length ? requestLog[requestLog.length - 1].id || requestLog.length : 0;
  const errors = serverLogs.reduce((n, x) => n + (x.level === 'error' ? 1 : 0), 0);
  const at = Date.now();
  const seconds = Math.max(1, (at - metricsLast.at) / 1000);
  const row = {
    at: new Date(at).toISOString(), uptimeSec: Math.round(process.uptime()),
    rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576), heapTotalMb: Math.round(mem.heapTotal / 1048576), externalMb: Math.round(mem.external / 1048576),
    proxySessions: sessionManager.sessions.size, browserSessions: browser.sessions, browserCreating: browser.creating,
    browserMaxSessions: browser.maxSessions, browserPages: browser.pages, browserMaxPages: browser.maxPages,
    browserLeaseMs: browser.leaseMs, browserLeaseExpiring: browser.sessionList.filter(x => x.leaseExpiresAt && x.leaseExpiresAt - at < browser.leaseMs * 0.25).length,
    requestsPerSec: Math.max(0, Math.round(((requests - metricsLast.requests) / seconds) * 10) / 10), errorsPerSec: Math.max(0, Math.round(((errors - metricsLast.errors) / seconds) * 10) / 10),
    activeCrawls: activeCrawlCount(), queueDepth: crawlQueue.length, vpnConnections: vpnManager.status().connections || 0,
    runtimePressure: !!runtimeGuard.pressure, runtimeCritical: !!runtimeGuard.critical,
    browserMetrics: { ...browser.metrics }
  };
  metricsLast = { requests, errors, at };
  metricsHistory.push(row);
  while (metricsHistory.length > 720) metricsHistory.shift();
  return row;
}
const metricsTimer = IS_THREAD_WORKER ? null : setInterval(metricsSample, 10000);
metricsTimer?.unref?.();
const runtimeMemoryLimitBytes = MEMORY_LIMIT_MB ? MEMORY_LIMIT_MB * 1024 * 1024 : 0;
const memoryGuardTimer = IS_THREAD_WORKER ? null : setInterval(() => {
  try {
    const rss = process.memoryUsage().rss;
    if (!runtimeMemoryLimitBytes) return;
    const ratio = rss / runtimeMemoryLimitBytes;
    const prev = runtimeGuard.pressure;
    runtimeGuard.pressure = ratio >= 0.78;
    runtimeGuard.critical = ratio >= 0.90;
    
    if (failoverController) failoverController.updateMemory(ratio);
    if (runtimeGuard.pressure) { clearHotCachesForPressure(); sessionManager.shed(runtimeGuard.critical ? "critical" : "pressure"); }
    if (runtimeGuard.critical) {
      browserEngine.shedIdle(20000).catch(() => {});
      for (const job of jobs.values()) if (!job.done) job.backgroundPaused = true;
    } else if (ratio < 0.70) {
      for (const job of jobs.values()) if (!job.done) job.backgroundPaused = !!(job.seed && sessionManager.sleeping);
    }
    if ((runtimeGuard.pressure !== prev || runtimeGuard.critical) && Date.now() - runtimeGuard.lastNotice > 10000) {
      runtimeGuard.lastNotice = Date.now();
      serverLog(runtimeGuard.critical ? "warn" : "info", "SYSTEM", `Memory governor: RSS ${Math.round(rss/1024/1024)}MB / ${MEMORY_LIMIT_MB}MB; crawler concurrency now ${effectiveCrawlerConcurrency()}.`);
    }
  } catch {}
}, 2000);
memoryGuardTimer?.unref?.();




class BrowserTaskScheduler {
  constructor(limit = 24, perHost = 8, maxQueue = 2000) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.perHost = Math.max(1, Number(perHost) || 1);
    this.maxQueue = Math.max(32, Number(maxQueue) || 2000);
    this.active = 0;
    this.queue = [];
    this.inFlight = new Map();
    this.hostActive = new Map();
    this.seq = 0;
    this.running = false;
    this.stats = {
      queued: 0,
      started: 0,
      completed: 0,
      failed: 0,
      deduped: 0,
      rejected: 0
    };
  }

  _hostCount(host) {
    return this.hostActive.get(host) || 0;
  }

  _incHost(host) {
    this.hostActive.set(host, this._hostCount(host) + 1);
  }

  _decHost(host) {
    const next = Math.max(0, this._hostCount(host) - 1);
    if (next) this.hostActive.set(host, next);
    else this.hostActive.delete(host);
  }

  _pickNext() {
    let bestIndex = -1;
    let best = null;
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i];
      if (this._hostCount(item.host) >= this.perHost) continue;
      if (!best || item.priority > best.priority || (item.priority === best.priority && item.seq < best.seq)) {
        best = item;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) return null;
    this.queue.splice(bestIndex, 1);
    best.detachAbort?.();
    return best;
  }

  _pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.active < this.limit && this.queue.length) {
        const item = this._pickNext();
        if (!item) break;
        this.active += 1;
        this._incHost(item.host);
        this.stats.started += 1;
        Promise.resolve()
          .then(() => item.task())
          .then(result => {
            this.stats.completed += 1;
            item.resolve(result);
          }, error => {
            this.stats.failed += 1;
            item.reject(error);
          })
          .finally(() => {
            this.active = Math.max(0, this.active - 1);
            this._decHost(item.host);
            if (this.inFlight.get(item.key) === item.promise) this.inFlight.delete(item.key);
            this._pump();
          });
      }
    } finally {
      this.running = false;
    }
  }

  request(key, task, meta = {}) {
    const cancelled = () => Object.assign(new Error("Session deleted."), { code: "SESSION_EXPIRED" });
    if (meta.signal?.aborted) return Promise.reject(cancelled());
    const k = String(key || `anon-${++this.seq}`);
    const existing = this.inFlight.get(k);
    if (existing) {
      this.stats.deduped += 1;
      return existing;
    }

    if (this.queue.length >= this.maxQueue) {
      this.stats.rejected += 1;
      return Promise.reject(new Error("Browser request queue is full."));
    }

    const host = String(meta.host || hostOf(meta.url || "") || "").toLowerCase() || "unknown";
    const priority = Number.isFinite(Number(meta.priority)) ? Number(meta.priority) : 0;
    let resolvePromise, rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const item = {
      key: k,
      host,
      priority,
      seq: ++this.seq,
      task: typeof task === "function" ? task : async () => task,
      resolve: resolvePromise,
      reject: rejectPromise,
      promise
    };
    this.inFlight.set(k, promise);
    this.queue.push(item);
    if (meta.signal) {
      const abort = () => {
        const index = this.queue.indexOf(item);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.inFlight.delete(k);
        item.reject(cancelled());
      };
      item.detachAbort = () => meta.signal.removeEventListener("abort", abort);
      meta.signal.addEventListener("abort", abort, { once: true });
    }
    this.stats.queued = Math.max(this.stats.queued, this.queue.length);
    this._pump();
    return promise;
  }

  status() {
    return {
      active: this.active,
      queued: this.queue.length,
      inFlight: this.inFlight.size,
      limit: this.limit,
      perHost: this.perHost,
      deduped: this.stats.deduped,
      started: this.stats.started,
      completed: this.stats.completed,
      failed: this.stats.failed,
      rejected: this.stats.rejected,
      hostsActive: this.hostActive.size
    };
  }
}
const browserScheduler = new BrowserTaskScheduler(CFG.browserMaxActiveFetches, CFG.browserPerHostConcurrency, 2000);
const dnsPublicCache = new Map();
const searchIndex = new Map();
const invertedIndex = new Map();
const termCounts = new Map();
const clientLogs = [];
const requestLog = [];
let requestLogSeq = 0;
const serverStartedAt = Date.now();
const rewriteFailures = [];
function recordRewriteFailure(url, mode, err) {
  rewriteFailures.push({ time: new Date().toISOString(), url, mode, message: err?.message || String(err) });
  if (rewriteFailures.length > 100) rewriteFailures.splice(0, rewriteFailures.length - 100);
  serverLog("error", "PROXY", `HTML/CSS/JS rewrite failed for ${url} (${mode}): ${err?.message || err} — served the page unrewritten instead of failing the request.`);
}
const ROOT = CFG.workDir;
fs.mkdirSync(ROOT, { recursive: true });

const sourceStore = {
  async write(job, resourceId, text) {
    if (job.sourceFiles + job.pendingSourceFiles >= CFG.maxSourceFiles) return null;
    const remaining = Math.min(CFG.maxTextBytesPerResource, CFG.maxScanBytes - job.textBytesStored - job.pendingSourceBytes);
    if (remaining <= 0) return null;
    const binary = Buffer.from(text);
    let end = Math.min(binary.length, remaining);
    while (end < binary.length && (binary[end] & 0xc0) === 0x80) end--;
    const safe = binary.subarray(0, end);
    const file = path.join(job.sourceDir, `${resourceId}.txt`);
    job.pendingSourceFiles++;
    job.pendingSourceBytes += safe.length;
    try {
      await fsp.writeFile(file, safe);
      job.sourceFiles++;
      job.textBytesStored += safe.length;
      return file;
    } finally {
      job.pendingSourceFiles--;
      job.pendingSourceBytes -= safe.length;
    }
  },
  async read(job, resource) {
    if (resource?.sourcePending) await resource.sourcePending;
    if (!resource?.sourceFile) return resource?.inlinePreview || "";
    try { return await fsp.readFile(resource.sourceFile, "utf8"); }
    catch { return resource.inlinePreview || ""; }
  },
  async delete(job) {
    try { await fsp.rm(job.sourceDir, { recursive: true, force: true }); } catch {}
  }
};

function now() { return new Date().toISOString(); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function bytesLabel(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function severityRank(level) { return ({ error: 0, warn: 1, info: 2, debug: 3 })[level] ?? 2; }
function shouldLog(level) { return severityRank(level) <= severityRank(CFG.logLevel); }
function sanitizeLogUrl(value) {
  try {
    const u = new URL(value);
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) {
      if (/token|key|auth|session|cookie|code|sig|signature|secret/i.test(key)) u.searchParams.set(key, "[redacted]");
    }
    return u.href.slice(0, 500);
  } catch { return String(value || "").slice(0, 500); }
}
function serverLog(level, component, message, meta = {}) {
  if (!shouldLog(level)) return;
  const entry = { id: ++logSeq, time: now(), level, component, message: String(message).slice(0, 2000), ...meta };
  serverLogs.push(entry);
  if (serverLogs.length > CFG.maxServerLog) serverLogs.splice(0, serverLogs.length - CFG.maxServerLog);
  if (level === "error") console.error(`[${entry.time}] [${level}] [${component}] ${entry.message}`);
  else if (level === "warn") console.warn(`[${entry.time}] [${level}] [${component}] ${entry.message}`);
  else if (level === "info") console.log(`[${entry.time}] [${level}] [${component}] ${entry.message}`);
}
function jobLog(job, level, message, meta = {}) {
  const entry = { id: ++job.logSeq, time: now(), level, message: String(message).slice(0, 2000), ...meta };
  job.logs.push(entry);
  if (job.logs.length > 250) job.logs.splice(0, job.logs.length - 250);
  serverLog(level, "CRAWLER", message, { jobId: job.id, ...meta });
}
const canCacheSession = rec => !!rec?.userId && !rec.incognito;
function requestLogAdd(entry) {
  requestLog.push({ id: ++requestLogSeq, ...entry });
  if (requestLog.length > CFG.maxRequestLog) requestLog.splice(0, requestLog.length - CFG.maxRequestLog);
}
function clientLogAdd(entry) {
  clientLogs.push(entry);
  if (clientLogs.length > CFG.maxClientLog) clientLogs.splice(0, clientLogs.length - CFG.maxClientLog);
}

app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  const requestId = String(req.get("X-Veyra-Request-ID") || crypto.randomUUID()).slice(0, 80);
  req.veyraRequestId = requestId;
  // A prefetch is a page the visitor has only pointed at: it is not a request
  // they made, so it does not belong in the traffic list and its subresources
  // are not warmed (see the warm call in proxyRequest).
  req.veyraPrefetch = String(req.get("x-veyra-prefetch") || "") === "1";
  res.setHeader("X-Veyra-Request-ID", requestId);
  res.on("finish", () => {
    if (req.veyraPrefetch) return;
    if (req.veyraPrivateTraffic || (req.query?.sid && !canCacheSession(sessionManager.peek(req.query.sid)))) return;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const target = req.query?.url ? sanitizeLogUrl(req.query.url) : "";
    requestLogAdd({
      requestId,
      time: now(),
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Math.round(ms * 10) / 10,
      
      targetHost: target ? (() => { try { return new URL(target).hostname; } catch { return ""; } })() : ""
    });
  });
  next();
});

function respondError(res, status, message, code, extra = {}) {
  res.status(status).json({ error: String(message), code: String(code), ...extra });
}

// A frame navigation that fails must never leave an empty document behind: the
// browser shows a coded page instead of a blank tab, and the client (when it is
// Veyra) learns the code and can render its own error screen.
const NETWORK_FAILURE_TITLES = {
  DNS_FAILURE: "This site's address could not be found",
  TLS_FAILURE: "This site's certificate could not be verified",
  TIMEOUT: "This site took too long to answer",
  SITE_UNREACHABLE: "This site could not be reached",
  TOO_MANY_REDIRECTS: "This site redirected too many times",
  SITE_ERROR: "This site could not be loaded"
};
function networkFailureClass(code) {
  const c = String(code || "").toUpperCase();
  if (/ENOTFOUND|EAI_AGAIN|DNS/.test(c)) return "DNS_FAILURE";
  if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(c)) return "TLS_FAILURE";
  if (/TIMEOUT|ETIMEDOUT|TIMEDOUT/.test(c)) return "TIMEOUT";
  if (/REDIRECT/.test(c)) return "TOO_MANY_REDIRECTS";
  if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EPIPE|SOCKET/.test(c)) return "SITE_UNREACHABLE";
  return "SITE_ERROR";
}
function wantsHtmlDocument(req) {
  if (req.method !== "GET") return false;
  if (String(req.get("sec-fetch-dest") || "").toLowerCase() === "iframe") return true;
  if (String(req.get("sec-fetch-mode") || "").toLowerCase() === "navigate") return true;
  return /text\/html/.test(String(req.get("Accept") || ""));
}
function sendViewFailurePage(req, res, { status, message, publicCode, upstreamCode, requestId }) {
  const kind = networkFailureClass(upstreamCode);
  const title = NETWORK_FAILURE_TITLES[kind] || NETWORK_FAILURE_TITLES.SITE_ERROR;
  const target = String(req.query?.url || "");
  const payload = { type: "veyra:proxy-status", kind: "network", status, code: publicCode, upstreamCode, networkCode: kind, requestId, message, pageUrl: target };
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Veyra-Request-ID", String(requestId || ""));
  res.setHeader("X-Veyra-Error-Code", String(kind));
  if (upstreamCode) res.setHeader("X-Veyra-Upstream-Code", String(upstreamCode));
  res.status(status).type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:dark light;font:1rem/1.5 system-ui,sans-serif;color:CanvasText;background:Canvas}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center}main{width:min(100%,36rem);padding:clamp(1rem,6vw,2rem);overflow-wrap:anywhere}h1{font-size:clamp(1.35rem,5vw,1.75rem);line-height:1.2;margin:0 0 .75rem}p{margin:.5rem 0}.code{display:inline-flex;align-items:center;gap:.4rem;margin:0 0 .6rem;padding:.2rem .55rem;border:1px solid color-mix(in srgb,CanvasText 30%,Canvas);border-radius:.35rem;font:600 .8125rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.02em}small{font:.8125rem/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;opacity:.75}</style>
</head><body><main><h1>${escapeHtml(title)}</h1><p class="code" data-veyra-code="${escapeHtml(kind)}">${escapeHtml(kind)}</p><p>${escapeHtml(message)}</p>${target ? `<small>${escapeHtml(target)}</small>` : ""}</main>
<script>(function(){var m=${JSON.stringify(payload).replace(/</g, "\\u003c")};try{parent.postMessage(m,"*")}catch(e){}try{window.top.postMessage(m,"*")}catch(e){}})();<\/script></body></html>`);
}

const TRACKER_HOSTS = new Set(("doubleclick.net googlesyndication.com googleadservices.com google-analytics.com googletagservices.com adservice.google.com " +
  "pagead2.googlesyndication.com analytics.google.com stats.g.doubleclick.net adnxs.com adsrvr.org amazon-adsystem.com criteo.com criteo.net " +
  "taboola.com outbrain.com scorecardresearch.com quantserve.com hotjar.com hotjar.io mouseflow.com fullstory.com clarity.ms " +
  "moatads.com rubiconproject.com pubmatic.com openx.net casalemedia.com smartadserver.com yieldmo.com media.net sharethrough.com " +
  "adform.net bidswitch.net 3lift.com teads.tv zedo.com revcontent.com mgid.com popads.net propellerads.com exoclick.com " +
  "facebook.net connect.facebook.net ads-twitter.com analytics.twitter.com ads.linkedin.com px.ads.linkedin.com bat.bing.com " +
  "branch.io appsflyer.com adjust.com segment.io segment.com mixpanel.com amplitude.com newrelic.com nr-data.net " +
  "chartbeat.com chartbeat.net parsely.com krxd.net bluekai.com demdex.net omtrdc.net everesttech.net tapad.com").split(/\s+/));
function isTrackerHost(host) {
  let h = String(host || "").toLowerCase();
  while (h.includes(".")) { if (TRACKER_HOSTS.has(h)) return true; h = h.slice(h.indexOf(".") + 1); }
  return false;
}
// A tab whose session is gone must never show JSON. The document that lands in
// the frame is a page the visitor can read, and the message it posts is what
// tells the client to drop the dead session and go back to a new tab.
function sendSessionExpired(req, res, mode, sid, reason = "expired") {
  res.setHeader("Cache-Control", "no-store");
  const gone = reason === "gone";
  if (mode !== "view" || !wantsHtmlDocument(req)) {
    if (gone) return respondError(res, 404, "This Veyra session has ended. Start a new session.", "SESSION_NOT_FOUND", { sessionId: sid });
    return respondError(res, 410, "This Veyra session reached its time limit and was deleted.", "SESSION_EXPIRED", { sessionId: sid });
  }
  const limit = Math.round(CFG.sessionTimeLimitMs / 1000);
  const policyText = limit > 0
    ? `Veyra sessions last ${limit >= 60 ? `${Math.round(limit / 60)} minute${limit >= 120 ? "s" : ""}` : `${limit} seconds`}.`
    : "This Veyra session was deleted after reaching an inactivity or maximum-age safety limit.";
  const detail = gone
    ? "This session has ended, and it took its cookies and history with it."
    : `${policyText} This one has been deleted along with its cookies and history.`;
  const id = JSON.stringify(String(sid || ""));
  res.status(gone ? 404 : 410).type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Session ended</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e1014;color:#e8eaee;font:15px/1.5 system-ui,sans-serif}main{max-width:420px;padding:32px;text-align:center}h1{font-size:20px;margin:0 0 8px}p{color:#9aa1ad;margin:0 0 18px}button{font:inherit;padding:9px 16px;border-radius:8px;border:1px solid #33383f;background:#1b1f26;color:#e8eaee;cursor:pointer}button:hover{background:#242a33}</style></head>
<body><main><h1>This session ended</h1><p>${escapeHtml(detail)}</p><button type="button" id="veyra-new-session">Start a new session</button></main>
<script>(function(){var sid=${id};function tell(){try{top.postMessage({type:"veyra:session-expired",sessionId:sid},"*")}catch(e){}}document.getElementById("veyra-new-session").addEventListener("click",tell);setTimeout(tell,60);})();<\/script></body></html>`);
}
function safeMethod(method) { return ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"].includes(String(method || "").toUpperCase()); }


function normalizedSearch(url) {
  const u = new URL(url);
  const tracking = /^(utm_[^=]+|fbclid|gclid|mc_cid|mc_eid|msclkid|yclid|dclid)$/i;
  for (const k of [...u.searchParams.keys()]) if (tracking.test(k)) u.searchParams.delete(k);
  if (CFG.sortQueryParams) {
    const pairs = [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = "";
    for (const [k, v] of pairs) u.searchParams.append(k, v);
  }
  if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) u.port = "";
  u.hash = "";
  return u.href;
}
function queryStringValue(value) {
  if (Array.isArray(value)) return value.map(x => String(x || "").trim()).find(Boolean) || "";
  return String(value || "").trim();
}
function firstValidUrl(values, base, options) {
  const list = Array.isArray(values) ? values : [values];
  for (const value of list) {
    const candidate = queryStringValue(value);
    if (!candidate) continue;
    const normalized = normalizeUrl(candidate, base, options);
    if (normalized) return normalized;
  }
  return null;
}
function unwrapProxyTarget(value, base) {
  let raw = queryStringValue(value);
  if (!raw) return "";
  for (let i = 0; i < 3; i++) {
    try {
      const probe = new URL(raw, base || undefined);
      const isProxy = probe.pathname === "/api/view" || probe.pathname === "/api/resource" || probe.pathname === "/api/download";
      if (isProxy) {
        const embedded = probe.searchParams.get("url") || probe.searchParams.get("target") || probe.searchParams.get("u");
        if (embedded) { raw = embedded; continue; }
        return "";
      }
    } catch {}
    // Decode an encoded URL wrapper, never the escapes inside a URL that's
    // already unwrapped. A second decode can change signed paths and queries.
    if (!/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(raw)) {
      try {
        const decoded = decodeURIComponent(raw);
        if (decoded !== raw && /^https?:\/\//i.test(decoded)) { raw = decoded; continue; }
      } catch {}
    }
    break;
  }
  return raw;
}
function normalizeUrl(value, base, { preserveQuery = false } = {}) {
  try {
    const raw = unwrapProxyTarget(value, base);
    if (!raw) return null;
    const u = new URL(raw, base);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (u.username || u.password) return null;
    canonicalizeGeoFsHost(u);
    if (preserveQuery) { u.hash = ""; return u.href; }
    return normalizedSearch(u.href);
  } catch { return null; }
}
function canonicalizeGeoFsHost(url) {
  // GeoFS publishes the playable site at www.geo-fs.com. The commonly typed
  // geofs.com alias has an invalid certificate at the edge, so following it
  // from the proxy fails before HTTP redirect handling can run.
  const host = String(url?.hostname || "").toLowerCase();
  if (host === "geofs.com" || host === "www.geofs.com") url.hostname = "www.geo-fs.com";
  return url;
}
function resolveNavigation(value, documentUrl) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw || /^(?:data|blob|mailto|javascript|tel|about):/i.test(raw)) return null;
  try {
    const u = new URL(raw, documentUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    if (u.username || u.password) return null;
    canonicalizeGeoFsHost(u);
    return u.href;
  } catch { return null; }
}
function resolveResource(value, documentUrl) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.startsWith("#") || /^(?:data|blob|mailto|javascript|tel|about):/i.test(raw)) return null;
  return resolveNavigation(raw, documentUrl);
}
function makeViewUrl(url, sid = "") {
  const q = `/api/view?url=${encodeURIComponent(url)}`;
  return sid ? `${q}&sid=${encodeURIComponent(sid)}` : q;
}
// A document navigation (top-level page or iframe), as opposed to an
// API/script fetch of /api/view. Iframe loads of the proxied page always
// accept text/html; direct script fetches do not.
function documentNavigation(req) {
  const dest = String(req.get("Sec-Fetch-Dest") || "").toLowerCase();
  if (dest === "document" || dest === "iframe" || dest === "frame") return true;
  if (dest) return false;
  return /text\/html/i.test(String(req.get("Accept") || ""));
}
// A subframe navigation — the fast-proxy iframe — as opposed to a top-level
// one. Only the browser sends Sec-Fetch-Dest, so a request without it is
// treated as top-level, which is what the proxy's own redirects have always
// assumed for native tabs and API callers.
function framedNavigation(req) {
  const dest = String(req.get("Sec-Fetch-Dest") || "").toLowerCase();
  return dest === "iframe" || dest === "frame";
}
// The escaped (path-based) form is only safe for site paths that cannot be
// confused with Veyra's own origin routes: not a reserved asset/brand path,
// not /api/*, and not a bare static asset (those are loaded as resources,
// not navigated to as documents). The site ROOT is escapable too: the
// escaped form carries __veyra_url/__veyra_sid params, and the brand root
// route passes through when they are present. Without this, root pages
// lived at /api/view, so location.pathname was "/api/view" — apps that
// route on their own pathname (Roblox's SDUI landing app matches "/" to
// pick its page config and otherwise renders nothing) broke.
function escapedPathFor(target) {
  try {
    const u = new URL(target);
    const p = u.pathname;
    if (!p || (p !== "/" && p.length < 2)) return null;
    if (p === "/") return u;
    if (/^\/api\//i.test(p)) return null;
    if (isReservedOriginPath(p)) return null;
    if (/^\/(?:console|view_source|status|health)(?:\/|$)/i.test(p)) return null;
    if (/\.(?:m?js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp4|webm|mp3|ogg|wasm|json|map|pdf|zip)(?:\/|$)/i.test(p)) return null;
    return u;
  } catch { return null; }
}
function markEscapedNavigation(req, res, url, sid) {
  const sep = url.search ? "&" : "?";
  const popup = req.query?.veyra_popup === "1" ? "&veyra_popup=1" : "";
  const player = req.query?.__veyra_youtube_inline === "1" && watchVideo(url.href) ? "&__veyra_youtube_inline=1" : "";
  const loc = requestOrigin(req) + url.pathname + url.search
    + `${sep}__veyra_url=${encodeURIComponent(url.href)}&__veyra_sid=${encodeURIComponent(sid)}${popup}${player}` + url.hash;
  res.setHeader("location", loc);
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-veyra-escaped-path", "1");
  return res.status(302).end();
}
// ---------- In-proxy sign-in (fast proxy, no Chromium) ----------
// Sign-in happens inside the fast proxy: the site's login/OAuth pages load
// through the proxy in the session's own cookie jar, and OAuth popups open
// as proxied Veyra tabs with opener semantics relayed by the app. The old
// direct-login handoff (open the real site in the user's own browser, then
// import its cookies back into the Veyra session) was removed — no cookie
// ever crosses sessions.
// (This block intentionally left without endpoints; see the runtime's
// sign-in interception below and the popup relay further down.)
function requestOrigin(req) {
  // Never build a redirect target from an unvalidated Host header: a proxy that
  // forwards a hostile Host would turn /api/view into an open redirect.
  //
  // The redirect must stay on the API this server actually serves. Falling back
  // to CFG.frontendUrl sent escaped-path navigations (any site that keeps its own
  // paths) to the browser app's origin, where /view_video.php 404s and the tab
  // lands on Veyra's landing page instead of the proxied site.
  const rawProto = String(req.get("X-Forwarded-Proto") || req.protocol || "https").split(",")[0].trim().toLowerCase();
  // Only http/https may reach Location: a value like "https://evil.example"
  // would otherwise build a redirect we do not control.
  const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
  const host = String(req.get("host") || "").slice(0, 200).toLowerCase();
  const aliases = [];
  for (const raw of [CFG.publicApiOrigin, process.env.RENDER_EXTERNAL_URL, ...(Array.isArray(CFG.n) ? CFG.n : [])]) {
    try {
      const candidate = new URL(String(raw || ""));
      if (!/^https?:$/.test(candidate.protocol) || !candidate.hostname) continue;
      const candidateHost = candidate.host.toLowerCase();
      if (!aliases.some(alias => alias.host === candidateHost)) aliases.push({ host: candidateHost, origin: candidate.origin });
    } catch {}
  }
  if (!host) return aliases[0]?.origin || "";
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host)) return `${proto}://${host}`;
  const alias = aliases.find(candidate => candidate.host === host);
  if (alias) return alias.origin;
  // Unknown Host (including the frontend app's own host): answer from the
  // canonical API origin. Reflecting an unvalidated Host into Location would be
  // an open redirect, so the header is never used as a redirect target.
  return aliases[0]?.origin || `${proto}://${host}`;
}
// (Removed) the direct-login handoff: HANDOFF_LOGIN_PAGES,
// AUTH_PAGE_PATH and handoffLoginRedirect computed where the user's own
// browser should land to sign in on the real site. Sign-in now happens
// inside the fast proxy, so there is no such destination to compute.
function makeResourceUrl(url, referrer = "", sid = "") {
  // Cesium replaces {z}/{x}/{y} after receiving a URL template. Keep those
  // tokens literal in the proxy query; encoding them as %7B...%7D makes the
  // replacement pass miss them and requests the literal placeholder path.
  const encodedTarget = encodeURIComponent(url)
    .replace(/%257B/g, "{").replace(/%257D/g, "}")
    .replace(/%7B/g, "{").replace(/%7D/g, "}");
  const q = `/api/resource?url=${encodedTarget}`;
  const parts = [];
  try { const r = new URL(referrer); parts.push(`from=${encodeURIComponent(r.href)}`); } catch {}
  if (sid) parts.push(`sid=${encodeURIComponent(sid)}`);
  return parts.length ? `${q}&${parts.join("&")}` : q;
}
function typeFor(url, hint = "") {
  const p = String(url).toLowerCase().split("?")[0];
  const h = String(hint || "").toLowerCase();
  if (h === "css" || /\.css$/i.test(p)) return "css";
  if (h === "js" || /\.(?:js|mjs|cjs)$/i.test(p)) return "js";
  if (h === "image" || /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|apng|heic|heif)$/i.test(p)) return "image";
  if (h === "media" || /\.(?:mp3|wav|ogg|m4a|aac|flac|mp4|webm|mov|m3u8|ts|m4v)$/i.test(p)) return "media";
  if (h === "font" || /\.(?:woff2?|ttf|otf|eot)$/i.test(p)) return "font";
  if (h === "data" || /(?:^|\/)(?:api|graphql)(?:\/|$)/i.test(p) || /\.(?:json|xml|rss|atom|txt)$/i.test(p)) return "data";
  if (h === "asset" || h === "manifest") return "asset";
  if (h === "html" || /\.(?:html?|xhtml|php|asp|aspx|jsp)$/i.test(p) || !/\.[a-z0-9]{1,8}$/i.test(p)) return "html";
  return "asset";
}
function sameOrigin(a, b) {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}
function sameRedirectHost(a, b) {
  try {
    const ah = new URL(a).hostname.toLowerCase().replace(/^www\./, "");
    const bh = new URL(b).hostname.toLowerCase().replace(/^www\./, "");
    return ah === bh;
  } catch { return false; }
}
function crawlOriginAllowed(job, url) {
  try { return job.crawlOrigins?.has(new URL(url).origin) || false; } catch { return false; }
}
function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } }
function isChatGPTFlowHost(value) {
  const raw = String(value || "");
  const host = hostOf(raw.includes("://") ? raw : `https://${raw}`);
  return /(^|\.)(?:chatgpt\.com|chat\.openai\.com|auth\.openai\.com|chatgpt\.site)$/i.test(host);
}
function pathOf(url) { try { const u = new URL(url); return `${u.pathname || "/"}${u.search || ""}`; } catch { return String(url || ""); } }
function linkKey(type, url) { return `${type}|${url}`; }


function ipv4Private(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
}
function ipv6Private(ip) {
  const x = ip.toLowerCase();
  return x === "::" || x === "::1" || x.startsWith("fc") || x.startsWith("fd") || /^fe[89ab]/.test(x) || x.startsWith("::ffff:");
}
function assertIpPublic(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return !ipv4Private(ip);
  if (kind === 6) return !ipv6Private(ip);
  return true;
}
async function withTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
    ]);
  } finally { clearTimeout(timer); }
}
async function assertPublicUrl(url, cache = dnsPublicCache) {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error("Only HTTP(S) URLs are allowed.");
  const host = u.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "metadata.google.internal") {
    throw new Error("Private/local destinations are blocked.");
  }
  if (net.isIP(host) && !assertIpPublic(host)) throw new Error("Private/local destinations are blocked.");
  const cached = cache?.get(host);
  if (cached && Date.now() - cached.time <= CFG.dnsCacheTtlMs) {
    if (cached.records.some(x => !assertIpPublic(x.address))) throw new Error("Private/local destinations are blocked.");
    return cached.records;
  }
  const records = await withTimeout(dns.lookup(host, { all: true, verbatim: true }), CFG.dnsTimeoutMs, "DNS lookup timed out.");
  if (!records.length) throw new Error("Destination could not be resolved.");
  if (records.some(x => !assertIpPublic(x.address))) throw new Error("Private/local destinations are blocked.");
  cache?.set(host, { time: Date.now(), records: records.map(x => ({ address: x.address, family: x.family })) });
  while (cache && cache.size > 5000) cache.delete(cache.keys().next().value);
  return records;
}

function normalizeSessionId(value) {
  const sid = String(value || "").trim();
  // Invalid input stays invalid. Substituting a fresh random id here turned a
  // client bug (or a forged id) into a brand new session, which the cap could
  // then use to evict real ones.
  return /^[A-Za-z0-9_-]{16,80}$/.test(sid) ? sid : "";
}
function sessionRecord(sid) {
  
  return sessionManager.touch(sid);
}
function cookieDomainMatches(host, domain) {
  const h = String(host || "").toLowerCase();
  const d = String(domain || "").toLowerCase().replace(/^\./, "");
  return h === d || h.endsWith(`.${d}`);
}
function cookiePathMatches(pathname, cookiePath) {
  const p = pathname || "/", c = cookiePath || "/";
  return p === c || p.startsWith(c.endsWith("/") ? c : `${c}/`);
}
async function storeSetCookies(sessionId, url, response) {
  if (!sessionId || !response?.headers) return;
  let values = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  // Some Node/undici Headers implementations do not expose getSetCookie().
  // Preserve the common single-cookie response instead of silently dropping
  // consent or login state on those runtimes.
  if (!values?.length) {
    const combined = response.headers.get("set-cookie");
    if (combined) values = [combined];
  }
  if (!values?.length) return;
  if (sessionManager.checkLimit(sessionId)) return;
  const session = sessionManager.peek(sessionId);
  if (!session) return;
  const u = new URL(url);
  for (const raw of values.slice(0, 50)) {
    const parts = String(raw).split(";").map(x => x.trim());
    const pair = parts.shift();
    const eq = pair?.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
    if (!name || name.length > 128) continue;
    const cookie = { name, value, domain: u.hostname.toLowerCase(), path: "/", secure: false, expiresAt: 0, hostOnly: true };
    for (const attr of parts) {
      const i = attr.indexOf("=");
      const k = (i >= 0 ? attr.slice(0, i) : attr).trim().toLowerCase();
      const v = i >= 0 ? attr.slice(i + 1).trim() : "";
      if (k === "domain" && v) { cookie.domain = v.toLowerCase(); cookie.hostOnly = false; }
      else if (k === "path" && v.startsWith("/")) cookie.path = v.slice(0, 256);
      else if (k === "secure") cookie.secure = true;
      else if (k === "max-age") { const n = Number(v); if (Number.isFinite(n)) cookie.expiresAt = Date.now() + Math.max(0, n) * 1000; }
      else if (k === "expires") { const t = Date.parse(v); if (Number.isFinite(t)) cookie.expiresAt = t; }
    }
    const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
    if (cookie.expiresAt && cookie.expiresAt <= Date.now()) session.cookies.delete(key);
    else session.cookies.set(key, cookie);
  }
  while (session.cookies.size > CFG.maxSessionCookies) {
    const oldest = session.cookies.keys().next().value;
    if (!oldest) break;
    session.cookies.delete(oldest);
  }
  sessionManager.trimCookies(session);
  if (session.userId && mongoStore.enabled) await mongoStore.putUserSessionCookies(session.userId, sessionManager.exportPlaywrightCookies(sessionId));
}
function cookieHeader(sessionId, url) {
  if (!sessionId) return "";
  const session = sessionManager.peek(sessionId);
  if (!session) return "";
  const u = new URL(url), pairs = [];
  for (const [key, cookie] of [...session.cookies.entries()]) {
    if (cookie.expiresAt && cookie.expiresAt <= Date.now()) { session.cookies.delete(key); continue; }
    if (cookie.secure && u.protocol !== "https:") continue;
    if (cookie.hostOnly ? cookie.domain !== u.hostname.toLowerCase() : !cookieDomainMatches(u.hostname, cookie.domain)) continue;
    if (!cookiePathMatches(u.pathname, cookie.path)) continue;
    pairs.push(`${cookie.name}=${cookie.value}`);
  }
  return pairs.join("; ");
}


function retryableStatus(status) { return status === 408 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504; }
function retryAfterMs(headers) {
  const raw = headers.get("retry-after");
  if (!raw) return 0;
  const n = Number(raw);
  if (Number.isFinite(n)) return Math.max(0, Math.min(30000, n * 1000));
  const t = Date.parse(raw);
  return Number.isFinite(t) ? Math.max(0, Math.min(30000, t - Date.now())) : 0;
}
function proxyRetryAfter(result) {
  if (result.status !== 429 && result.status !== 503) return "";
  return result.retryAfter || (result.retryAfterMs > 0 ? String(Math.ceil(result.retryAfterMs / 1000)) : "");
}
function backoffMs(attempt, retryAfter = 0) {
  if (retryAfter) return retryAfter;
  return Math.min(10000, CFG.retryBaseMs * 2 ** attempt + Math.random() * CFG.retryBaseMs);
}
function networkErrorCode(err) {
  return String(err?.code || err?.cause?.code || err?.cause?.cause?.code || '').trim().toUpperCase();
}
function networkErrorMessage(err) {
  const code = networkErrorCode(err);
  const raw = String(err?.message || err || 'Network request failed').trim();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Upstream DNS lookup failed (${code}).`;
  if (code === 'ECONNREFUSED') return 'The destination refused the upstream connection.';
  if (code === 'ECONNRESET') return 'The destination reset the upstream connection.';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'The upstream connection timed out.';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'The Veyra server could not reach the destination network.';
  if (/CERT_|ERR_TLS|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED/i.test(code)) return `The destination TLS certificate could not be verified (${code || 'TLS_ERROR'}).`;
  if (/fetch failed/i.test(raw)) return code ? `The upstream connection failed (${code}).` : 'The upstream connection failed before Veyra received an HTTP response.';
  return raw.slice(0, 500);
}
function isRetryableNetworkError(err) {
  const code = networkErrorCode(err);
  return /^(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT)$/i.test(code) || /fetch failed/i.test(String(err?.message || ''));
}
async function proxyViewGet(req, res) {
  try {
    return await proxyRequest(req, res, "view");
  } catch (error) {
    // Both URL shapes are the same GET navigation. The path-shaped lane
    // used to skip this last retry after following /api/view's redirect.
    const retryable = error?.code !== "VPN_KILL_SWITCH" && (error?.code === "UPSTREAM_NETWORK_ERROR"
      ? isRetryableNetworkError({ code: error.upstreamCode }) : isRetryableNetworkError(error));
    if (req.veyraChatGptFlow || !retryable || req.aborted || res.destroyed || res.headersSent) throw error;
    await new Promise(resolve => setTimeout(resolve, 350));
    if (req.aborted || res.destroyed || res.headersSent) throw error;
    return proxyRequest(req, res, "view");
  }
}
function decorateUpstreamError(err, url) {
  const e = err instanceof Error ? err : new Error(String(err));
  e.upstreamCode = networkErrorCode(err) || 'UPSTREAM_NETWORK_ERROR';
  e.upstreamPhase = /timed out|timeout|headers_timeout|Response body timed out/i.test(String(err?.message || '')) ? 'timeout' : 'connect';
  e.upstreamMessage = networkErrorMessage(err);
  e.upstreamHost = hostOf(url);
  e.code = /^VPN_/.test(String(e.code || '')) ? e.code : 'UPSTREAM_NETWORK_ERROR';
  return e;
}
function oversizeStream(response, head, reader) {
  
  
  let taken = false;
  return {
    take() {
      if (taken) return null; taken = true;
      const r = reader || response.body?.getReader();
      return { head, reader: r };
    },
    cancel() { if (taken) return; taken = true; try { (reader ? reader.cancel() : response.body?.cancel())?.catch?.(() => {}); } catch {} }
  };
}
function discardUpstreamBody(response) {
  try { void response.body?.cancel().catch(() => {}); } catch {}
}
async function readBodyLimited(response, limit, keepStream = false, bodyTimeoutMs = CFG.bodyTimeoutMs, signal = null, passthrough = false) {
  // Fast-proxy passthrough: binary bodies (media, archives, wasm, ...) are
  // piped to the client byte-for-byte without buffering the whole resource
  // in memory first — every packet flows through as it arrives.
  if (passthrough && response.body) {
    try {
      return { body: Buffer.alloc(0), bytes: 0, truncated: false, tooLarge: false, stream: oversizeStream(response, [], response.body.getReader()), passthrough: true };
    } catch {}
  }
  const len = Number(response.headers.get("content-length"));
  if (Number.isFinite(len) && len > limit) {
    if (keepStream && response.body) return { body: Buffer.alloc(0), bytes: len, truncated: true, tooLarge: true, stream: oversizeStream(response, [], null) };
    try { await response.body?.cancel(); } catch {}
    return { body: Buffer.alloc(0), bytes: len, truncated: true, tooLarge: true };
  }
  const reader = response.body?.getReader();
  if (!reader) {
    if (signal?.aborted) throw Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" });
    const buf = Buffer.from(await withTimeout(response.arrayBuffer(), bodyTimeoutMs, "Response body timed out."));
    return { body: buf.subarray(0, limit), bytes: buf.length, truncated: buf.length > limit, tooLarge: buf.length > limit };
  }
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    if (signal?.aborted) { try { await reader.cancel(); } catch {} throw Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" }); }
    const { done, value } = await withTimeout(reader.read(), bodyTimeoutMs, "Response body timed out.");
    if (done) break;
    const chunk = Buffer.from(value);
    const keep = Math.max(0, Math.min(chunk.length, limit - total));
    if (keep) chunks.push(chunk.subarray(0, keep));
    total += chunk.length;
    if (total > limit) {
      if (keepStream) {
        
        
        const head = keep ? [...chunks.slice(0, -1), chunk] : [...chunks, chunk];
        return { body: Buffer.alloc(0), bytes: total, truncated: true, tooLarge: true, stream: oversizeStream(response, head, reader) };
      }
      truncated = true; try { await reader.cancel(); } catch {} break;
    }
  }
  return { body: Buffer.concat(chunks), bytes: total, truncated, tooLarge: truncated };
}
async function fetchBuffer(url, opts = {}) {
  let current = normalizeUrl(url, undefined, opts);
  if (!current) throw new Error("Invalid HTTP(S) URL.");
  const maxRedirects = opts.maxRedirects ?? CFG.maxRedirects;
  const limit = opts.limit ?? CFG.maxTextBytesPerResource;
  let method = String(opts.method || "GET").toUpperCase();
  // A failed write may have already reached the upstream; never replay it
  // automatically. Redirects still follow the HTTP method rules below.
  const retriesAllowed = ["GET", "HEAD", "OPTIONS"].includes(method) ? (opts.retries ?? CFG.maxRetries) : 0;
  const headers = new Headers(opts.headers || {});
  headers.set("user-agent", opts.userAgent || CFG.userAgent);
  if (!headers.has("accept")) headers.set("accept", opts.accept || "text/html,application/xhtml+xml,application/xml,text/css,application/javascript,text/javascript,image/avif,image/webp,image/apng,image/svg+xml,font/*,video/*,audio/*,*/*;q=0.05");
  if (opts.range && !headers.has("range")) headers.set("range", String(opts.range).slice(0, 200));
  if (headers.has("range") && !headers.has("accept-encoding")) headers.set("accept-encoding", "identity");
  const sessionId = String(opts.sessionId || "");
  const redirectChain = [];
  const upstreamSignal = opts.signal;
  const canceled = () => Object.assign(new Error("Operation cancelled."), { code: "OPERATION_CANCELLED" });
  const retryWait = ms => wait(ms, undefined, { signal: upstreamSignal }).catch(error => {
    if (upstreamSignal?.aborted) throw canceled();
    throw error;
  });
  let cached = opts.cached || null;
  for (let redirect = 0; redirect <= maxRedirects; redirect++) {
    if (upstreamSignal?.aborted) throw canceled();
    await assertPublicUrl(current, opts.dnsCache || dnsPublicCache);
    if (redirect > 0) await opts.beforeRedirect?.(current);
    let lastError = null;
    let retriesUsed = 0;
    for (let attempt = 0; attempt <= retriesAllowed; attempt++) {
      if (upstreamSignal?.aborted) throw canceled();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeout ?? CFG.requestTimeoutMs);
      const onAbort = () => controller.abort();
      upstreamSignal?.addEventListener("abort", onAbort, { once: true });
      try {
        const reqHeaders = new Headers(headers);
        if (sessionId) {
          reqHeaders.delete("cookie");
          const jarCookie = cookieHeader(sessionId, current);
          if (jarCookie) reqHeaders.set("cookie", jarCookie);
        }
        if (cached?.etag) reqHeaders.set("if-none-match", cached.etag);
        if (cached?.lastModified) reqHeaders.set("if-modified-since", cached.lastModified);
        // Device egress is the visitor's own relay: a VPN dispatcher or a
        // custom agent would move the request off their computer and defeat
        // the relay, so neither applies, and the VPN kill switch must not
        // block a request that is already leaving from home.
        const viaDevice = !!opts.deviceEgress;
        const vpnEnabledForRequest = viaDevice ? false : (sessionId
          ? vpnManager.requiresVpnForSession?.(sessionId) ?? false
          : vpnManager.requiresVpnForCrawler?.() ?? false);
        const suppliedDispatcher = viaDevice ? null : (opts.dispatcher || (sessionId ? vpnManager.dispatcherForSession(sessionId) : vpnManager.dispatcherForCrawler()));
        if (vpnEnabledForRequest && !suppliedDispatcher && vpnManager.killSwitch) {
          const e = Object.assign(new Error('Veyra VPN is unavailable and the kill switch blocked a direct upstream connection.'), { code: 'VPN_KILL_SWITCH' });
          throw e;
        }
        const directMode = !suppliedDispatcher && !vpnEnabledForRequest;
        const dispatcher = suppliedDispatcher || (directMode ? DIRECT_HTTP_AGENT : undefined);
        // The same public Google Accounts URL is rejected by Undici but returns its normal redirect via Node HTTPS; scope this fallback to direct traffic so VPN/custom dispatchers are never bypassed.
        const requestBody = opts.body && method !== "GET" && method !== "HEAD" ? opts.body : undefined;
        // Test seam: fetchBuffer is the retry/redirect core of the fast proxy,
        // and tests inject a stub upstream here instead of hitting the network.
        const upstreamFetch = opts.upstreamFetch || undiciFetch;
        // h2 first for plain direct HTTPS traffic. VPN/custom dispatchers keep
        // their own transport, and the Google Accounts endpoint needs the
        // Node HTTPS agent for its redirect quirk.
        const h2Eligible = CFG.proxyHttp2 && directMode && !suppliedDispatcher
          && !isGoogleAccountsUrl(current) && /^https:\/\//i.test(current) && !opts.upstreamFetch;
        let response;
        if (h2Eligible) {
          try {
            response = await h2Fetch(current, { method, headers: reqHeaders, body: requestBody, signal: controller.signal, lookup: publicSocketLookup });
          } catch (h2Error) {
            // Only retry over undici when nothing was sent: unsupported ALPN or
            // a failed connection. A stream-level failure is a real upstream
            // error and gets the normal retry/error path.
            // A stalled h2 stream (headers never arrive) is retried once over
            // HTTP/1.1 for safe methods: some origins accept the stream and
            // then answer only h1.1 clients, and the tab must not sit on a
            // skeleton waiting for an answer that never comes.
            const h2Fallback = h2Error?.code === H2_UNSUPPORTED || h2Error?.phase === "connect"
              || (h2Error?.code === "H2_STALL" && (method === "GET" || method === "HEAD"));
            if (!h2Fallback) throw h2Error;
            response = await upstreamFetch(current, { method, headers: reqHeaders, redirect: "manual", signal: controller.signal, body: requestBody, ...(dispatcher ? { dispatcher } : {}), ...(opts.render ? { render: true, settleMs: opts.settleMs } : {}) });
          }
        } else if (directMode && isGoogleAccountsUrl(current)) {
          response = await requestGoogleAccounts(current, { method, headers: reqHeaders, body: requestBody, agent: GOOGLE_ACCOUNTS_HTTPS_AGENT, signal: controller.signal });
        } else {
          response = await upstreamFetch(current, {
            method, headers: reqHeaders, redirect: "manual", signal: controller.signal, body: requestBody,
            ...(dispatcher ? { dispatcher } : {}),
            // Only the relay understands these: it loads the page in the
            // visitor's own browser instead of fetching bytes.
            ...(opts.render ? { render: true, settleMs: opts.settleMs } : {})
          });
        }
        if (sessionId) await storeSetCookies(sessionId, current, response);
        clearTimeout(timer);
        if (response.status === 304) {
          if (cached) return { ...cached.response, status: cached.response.status || 200, revalidated: true, redirectChain };
          
          
          
          
        } else if ([301, 302, 303, 307, 308].includes(response.status)) {
          const loc = response.headers.get("location");
          discardUpstreamBody(response);
          if (!loc) throw new Error(`HTTP ${response.status} redirect without Location`);
          const next = resolveNavigation(loc, current);
          if (!next) throw new Error("Invalid redirect destination.");
          // Match native browser redirects: form POSTs commonly land on a
          // GET page after login. Never resubmit credentials on those hops.
          if (([301, 302].includes(response.status) && method === "POST")
            || (response.status === 303 && method !== "GET" && method !== "HEAD")) {
            method = "GET";
            for (const name of ["content-encoding", "content-language", "content-location", "content-type", "content-length", "origin"]) headers.delete(name);
          }
          // The destination gets its own session-jar cookies; never forward
          // explicit credentials supplied for a different origin.
          if (new URL(next).origin !== new URL(current).origin) {
            for (const name of [...headers.keys()]) if (isCredentialRequestHeader(name)) headers.delete(name);
          }
          redirectChain.push({ url: current, status: response.status });
          current = next;
          cached = null;
          // The redirect itself succeeded, so an error from an earlier retried
          // attempt is stale. Without this, "fail once, then redirect" pages
          // throw the old error instead of following the redirect.
          lastError = null;
          break;
        }
        if (retryableStatus(response.status) && attempt < retriesAllowed) {
          lastError = Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
          retriesUsed += 1;
          discardUpstreamBody(response);
          await retryWait(backoffMs(attempt, retryAfterMs(response.headers)));
          continue;
        }
        const contentType = response.headers.get("content-type") || "";
        const bodyLimit = typeof opts.limitForContentType === "function" ? opts.limitForContentType(contentType, response.headers) : limit;
        // Playlists are text, even when served with an audio/* MIME type.
        // Buffer them for URI rewriting instead of streaming them unchanged.
        const passthrough = (opts.passthroughEventStream && isProxyEventStream(contentType))
          || (!!opts.passthroughBinary && !isHlsPlaylistType(contentType)
          && /^(?:video\/|audio\/|font\/|application\/(?:pdf|zip|x-7z-compressed|octet-stream|wasm|dash\+xml))/i.test(contentType));
        const body = method === "HEAD" || response.status === 304
          ? { body: Buffer.alloc(0), bytes: 0, truncated: false, tooLarge: false }
          : await readBodyLimited(response, bodyLimit, !!opts.streamOversize || passthrough, opts.bodyTimeoutMs ?? CFG.bodyTimeoutMs, upstreamSignal, passthrough);
        const upstreamEncoding = response.headers.get("content-encoding") || "";
        const headerLength = response.headers.get("content-length") || "";
        
        
        
        
        
        
        
        
        const contentLength = body.body && !body.truncated && body.body.length
          ? String(body.body.length)
          : (upstreamEncoding ? "" : (method === "HEAD" || !body.truncated ? headerLength : ""));
        return {
          ok: response.ok,
          status: response.status,
          finalUrl: current,
          contentType,
          cacheControl: response.headers.get("cache-control") || "",
          vary: response.headers.get("vary") || "",
          etag: response.headers.get("etag") || "",
          lastModified: response.headers.get("last-modified") || "",
          expires: response.headers.get("expires") || "",
          contentRange: response.headers.get("content-range") || "",
          acceptRanges: response.headers.get("accept-ranges") || "",
          allow: response.headers.get("allow") || "",
          linkHeader: response.headers.get("link") || "",
          robotsTag: response.headers.get("x-robots-tag") || "",
          contentDisposition: response.headers.get("content-disposition") || "",
          allow: response.headers.get("allow") || "",
          setCookieHeader: response.headers.get("set-cookie") || "",
          retryAfter: response.headers.get("retry-after") || "",
          retryAfterMs: retryAfterMs(response.headers),
          contentEncoding: upstreamEncoding,
          contentLength,
          serverHeader: response.headers.get("server") || "",
          cfMitigated: response.headers.get("cf-mitigated") || "",
          cfRay: response.headers.get("cf-ray") || "",
          // Mirror the upstream's own nosniff decision: some CDNs (e.g.
          // download.gameanalytics.com on S3) serve scripts as
          // binary/octet-stream WITHOUT x-content-type-options, and browsers
          // execute those scripts fine — until the proxy adds nosniff, which
          // makes Chrome refuse them ("Refused to execute script ... MIME
          // type ... not executable") and breaks game SDK bootstraps.
          xContentTypeOptions: response.headers.get("x-content-type-options") || "",
          xFrameOptions: response.headers.get("x-frame-options") || "",
          contentSecurityPolicy: response.headers.get("content-security-policy") || "",
          bytes: body.bytes,
          truncated: body.truncated,
          tooLarge: body.tooLarge,
          stream: body.stream || null,
          passthrough: !!body.passthrough,
          body: body.body,
          redirectChain,
          retries: retriesUsed,
          sessionId: sessionId || ""
        };
      } catch (e) {
        clearTimeout(timer);
        controller.abort();
        
        
        if (e?.code === "OPERATION_CANCELLED" || upstreamSignal?.aborted) throw canceled();
        
        const vpnCause = e?.cause?.code && String(e.cause.code).startsWith("VPN_") ? e.cause : (String(e?.code || "").startsWith("VPN_") ? e : null);
        if (vpnCause) throw Object.assign(new Error(vpnCause.message), { code: vpnCause.code, status: vpnCause.code === "VPN_KILL_SWITCH" ? 503 : 502, upstreamCode: vpnCause.code, upstreamPhase: 'vpn', upstreamMessage: vpnCause.message });
        lastError = decorateUpstreamError(e, current);
        const retryableError = isRetryableNetworkError(e) && attempt < retriesAllowed;
        if (!retryableError) break;
        retriesUsed += 1;
        await retryWait(backoffMs(attempt));
      } finally {
        clearTimeout(timer);
        upstreamSignal?.removeEventListener("abort", onAbort);
      }
    }
    if (lastError) throw lastError;
    if (redirect === maxRedirects) break;
  }
  throw new Error("Too many redirects.");
}


const webSearch = createWebSearch({
  fetchText: async (url, opts = {}) => {
    const r = await fetchBuffer(url, {
      headers: opts.headers || {}, accept: opts.accept || "application/json", timeout: opts.timeoutMs || 12000,
      signal: opts.signal, retries: 0, limit: 2 * 1024 * 1024, maxRedirects: opts.maxRedirects, userAgent: opts.userAgent
    });
    return { ok: r.ok && !r.truncated, status: r.status, text: r.body.toString("utf8"), finalUrl: r.finalUrl, retryAfterMs: r.retryAfterMs };
  },
  env: process.env,
  log: (level, source, message) => serverLog(level, source, message)
});
const merchantRobotsCache = new Map();
const merchantUserAgent = `VeyraSearch/${VEYRA_VERSION} (+https://github.com/HomekidChud/VeyraServer)`;
async function fetchIndiaCatalog(url, { signal, kind }) {
  const u = new URL(url);
  if (kind === "catalog" ? u.pathname !== "/search/suggest.json" || !merchantProductUrl("/products/placeholder", u.hostname) || u.origin !== `https://${u.hostname}`
    : merchantProductUrl(url) !== url) throw new Error("Unrecognized storefront URL");
  const deadline = AbortSignal.timeout(kind === "catalog" ? 3600 : 2200);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  let policy = merchantRobotsCache.get(u.origin);
  if (!policy || policy.expiresAt <= Date.now()) {
    const r = await fetchBuffer(`${u.origin}/robots.txt`, {
      timeout: 1250, bodyTimeoutMs: 1000, signal: requestSignal, limit: 512 * 1024, maxRedirects: 0,
      accept: "text/plain,*/*;q=0.1", retries: 0, userAgent: merchantUserAgent
    });
    const text = r.body.toString("utf8");
    if ((!r.ok && r.status !== 404 && r.status !== 410) || r.truncated || r.tooLarge ||
        (r.ok && detectChallenge(text, r.contentType, r.status, { server: r.serverHeader, "cf-mitigated": r.cfMitigated }))) throw new Error("Storefront crawl policy unavailable");
    policy = { group: r.ok ? robotsMatchGroup(parseRobots(text), merchantUserAgent) : null, expiresAt: Date.now() + 60 * 60_000 };
    merchantRobotsCache.set(u.origin, policy);
  }
  if (!robotsAllowed(url, policy) || policy.group?.crawlDelayMs) throw new Error("Storefront requests not permitted at search speed");
  requestSignal.throwIfAborted();
  const r = await fetchBuffer(url, { timeout: kind === "catalog" ? 2250 : 1450, bodyTimeoutMs: 1250, signal: requestSignal, retries: 0,
    limit: kind === "catalog" ? 512 * 1024 : PRODUCT_BYTES, maxRedirects: 0, preserveQuery: true,
    accept: kind === "catalog" ? "application/json" : "text/html", userAgent: merchantUserAgent });
  requestSignal.throwIfAborted();
  if (!r.ok || (kind === "catalog" && r.truncated)) throw new Error("Storefront request failed");
  return r.body.toString("utf8");
}

const sourceSearchEnabled = boolEnv("VEYRA_SOURCE_SEARCH", true);
const searchRobots = new Map();
async function readSearchSource(url, { signal, allowUrl }) {
  const agent = merchantUserAgent;
  const fetchSource = app.locals.veyraSourceSearchFetch || fetchBuffer;
  const canRead = async target => {
    signal.throwIfAborted();
    if (sourcePageUrl(target) !== target || normalizeUrl(target, undefined, { preserveQuery: true }) !== target ||
        !allowUrl(target) || !sameRedirectHost(url, target) ||
        (url.startsWith("https:") && !target.startsWith("https:"))) throw new Error("Source outside crawl scope");
    const origin = new URL(target).origin;
    let policy = searchRobots.get(origin);
    if (!policy || policy.expiresAt <= Date.now()) {
      const r = await fetchSource(`${origin}/robots.txt`, { timeout: 850, bodyTimeoutMs: 850, signal,
        limit: 256 * 1024, maxRedirects: 0, retries: 0, userAgent: agent, accept: "text/plain,*/*;q=0.1" });
      const text = r.body.toString("utf8");
      if (r.truncated || (r.ok && (!/^text\/plain\b/i.test(r.contentType) || r.cfMitigated ||
          detectChallenge(text, r.contentType, r.status))) || (!r.ok && ![404, 410].includes(r.status))) {
        throw new Error("Source crawl policy unavailable");
      }
      policy = { group: r.ok ? robotsMatchGroup(parseRobots(text), agent) : null, expiresAt: Date.now() + 10 * 60_000 };
      searchRobots.set(origin, policy);
      if (searchRobots.size > 512) searchRobots.delete(searchRobots.keys().next().value);
    }
    // Leave publishers requesting slower pacing to the scheduled crawler.
    if (!robotsAllowed(target, policy) || policy.group?.crawlDelayMs) throw new Error("Source disallows live crawling");
  };
  await canRead(url);
  const r = await fetchSource(url, { timeout: 1200, bodyTimeoutMs: 1000, signal, limit: 768 * 1024, maxRedirects: 2,
    retries: 0, userAgent: agent, accept: "text/html,application/xhtml+xml", beforeRedirect: canRead });
  const body = r.body.toString("utf8");
  if (!r.ok || r.truncated || r.cfMitigated || !/^(?:text\/html|application\/xhtml\+xml)\b/i.test(r.contentType) ||
      /\b(?:private|no-store)\b/i.test(r.cacheControl) || /(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(r.vary) ||
      detectChallenge(body, r.contentType, r.status)) return null;
  return { body, finalUrl: r.finalUrl, robotsTag: r.robotsTag };
}
const sourceSearch = createSourceSearch({ readPage: readSearchSource });

const verticalSearch = createVerticalSearch({
  webSearch: (query, opts) => (app.locals.veyraWebSearch || webSearch).search(query, opts),
  fetchIndiaCatalog,
  indexedImages: localImageSearch,
  indexedVideos: localVideoSearch,
  indexedProducts: (q, offset, limit, region) => localSearch(q, offset, limit, { region, topical: true, requireTerms: true, onlyIndianProducts: true }),
  fetchText: async (url, opts) => {
    const r = await fetchBuffer(url, {
      method: opts.method, body: opts.body, headers: opts.headers, accept: opts.accept || "application/json",
      timeout: opts.timeoutMs, signal: opts.signal, retries: 0, maxRedirects: 0, limit: 1024 * 1024,
      userAgent: `VeyraSearch/${VEYRA_VERSION} (+https://github.com/HomekidChud/VeyraServer)`
    });
    return { ok: r.ok && !r.truncated, status: r.status, text: r.body.toString("utf8"), retryAfterMs: r.retryAfterMs };
  }
});

// Search through the visitor's own relay.
//
// A connected relay is this session's exit for pages, so a query typed in relay
// mode must not reach Google or Bing from Veyra's address. A search request
// names its proxy session (sid) and proves ownership with the session secret,
// which is the only way a request may send work down someone's relay. Each
// relay gets its own provider instances: caches, cooldowns and provider health
// stay separate from the ones Veyra's own address uses.
const relaySearchLanes = new Map();
const RELAY_SEARCH_LANE_LIMIT = 6;
function relaySearchLaneFor(code) {
  const key = normalizeRelayCode(code);
  if (!key || !deviceEgress.connected(key)) return null;
  const existing = relaySearchLanes.get(key);
  if (existing) { existing.at = Date.now(); return existing; }
  const upstreamFetch = deviceEgress.fetchFor(key);
  const lane = { at: Date.now() };
  // The same computer that carries plain requests also has a browser. Google
  // (and any engine that hides its results behind JavaScript) only answers a
  // rendered document, so this lane can hand the search module a renderer and
  // let it read the page the visitor's own Chrome actually built. Nothing in
  // this path touches Veyra's address.
  const renderText = async (url, opts = {}) => {
    try {
      const r = await fetchBuffer(url, {
        headers: opts.headers || {}, accept: opts.accept || "text/html",
        timeout: opts.timeoutMs || 20000, signal: opts.signal, retries: 0,
        limit: 4 * 1024 * 1024, maxRedirects: 3,
        upstreamFetch, deviceEgress: true, noCache: true,
        render: true, settleMs: Math.max(250, Math.min(Number(opts.settleMs) || 900, 4000))
      });
      return { ok: r.ok && !r.truncated, status: r.status, text: r.body.toString("utf8"), finalUrl: r.finalUrl, retryAfterMs: r.retryAfterMs };
    } catch (error) {
      const reason = `${error?.code ? `${error.code}: ` : ""}${error?.message || "render failed"}`;
      log("warn", "SEARCH", `relay render failed for ${url} (${reason})`);
      return { ok: false, status: 0, text: "", error: reason, retryAfterMs: error?.retryAfterMs };
    }
  };
  lane.web = createWebSearch({
    renderText,
    fetchText: async (url, opts = {}) => {
      const r = await fetchBuffer(url, {
        headers: opts.headers || {}, accept: opts.accept || "application/json",
        timeout: opts.timeoutMs || 12000, signal: opts.signal, retries: 0,
        limit: 2 * 1024 * 1024, maxRedirects: opts.maxRedirects, userAgent: opts.userAgent,
        upstreamFetch, deviceEgress: true, noCache: true
      });
      return { ok: r.ok && !r.truncated, status: r.status, text: r.body.toString("utf8"), finalUrl: r.finalUrl, retryAfterMs: r.retryAfterMs };
    },
    // A relay carries each search over a home connection, so the lane gets a
    // longer per-engine budget and asks fewer engines at once: ten parallel
    // requests down one uplink queue behind each other and every one of them
    // times out together.
    env: {
      ...process.env,
      WEB_SEARCH_RELAY_TRANSPORT: "1",
      WEB_SEARCH_PROVIDER_TIMEOUT_MS: process.env.WEB_SEARCH_RELAY_PROVIDER_TIMEOUT_MS || "14000",
      WEB_SEARCH_DEADLINE_MS: process.env.WEB_SEARCH_RELAY_DEADLINE_MS || "16000",
      WEB_SEARCH_MAX_PROVIDERS: process.env.WEB_SEARCH_RELAY_MAX_PROVIDERS || "4",
      // The visitor's own computer is the one place Google answers without a
      // key or a captcha, so the relay lane asks it first: by the time the
      // other engines have answered, the early-cancel has already stopped
      // waiting and Google would be skipped.
      WEB_SEARCH_ORDER: process.env.WEB_SEARCH_RELAY_ORDER || "google,wikipedia,bing,duckduckgo,startpage,mojeek,ecosia,yahoo",
      WEB_SEARCH_STICKY_ORDER: "1",
      // Only the first engine here is the fast one; cancelling the rest early
      // threw Google away whenever Wikipedia answered first with rows the
      // topical filter then dropped.
      WEB_SEARCH_EARLY_CANCEL_WINDOW_MS: process.env.WEB_SEARCH_RELAY_EARLY_CANCEL_MS || "0",
      WEB_SEARCH_CONCURRENCY: process.env.WEB_SEARCH_RELAY_CONCURRENCY || "3"
    },
    log: (level, source, message) => serverLog(level, source, message)
  });
  lane.vertical = createVerticalSearch({
    webSearch: (query, opts) => lane.web.search(query, opts),
    fetchIndiaCatalog,
    indexedImages: localImageSearch,
    indexedVideos: localVideoSearch,
    indexedProducts: (q, offset, limit, region) => localSearch(q, offset, limit, { region, topical: true, requireTerms: true, onlyIndianProducts: true }),
    fetchText: async (url, opts) => {
      const r = await fetchBuffer(url, {
        method: opts.method, body: opts.body, headers: opts.headers, accept: opts.accept || "application/json",
        timeout: opts.timeoutMs, signal: opts.signal, retries: 0, maxRedirects: 0, limit: 1024 * 1024,
        userAgent: `VeyraSearch/${VEYRA_VERSION} (+https://github.com/HomekidChud/VeyraServer)`,
        upstreamFetch, deviceEgress: true, noCache: true
      });
      return { ok: r.ok && !r.truncated, status: r.status, text: r.body.toString("utf8"), retryAfterMs: r.retryAfterMs };
    }
  });
  relaySearchLanes.set(key, lane);
  while (relaySearchLanes.size > RELAY_SEARCH_LANE_LIMIT) {
    const oldest = [...relaySearchLanes.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (!oldest || oldest[0] === key) break;
    relaySearchLanes.delete(oldest[0]);
  }
  return lane;
}
// Which relay, if any, should carry this search. Empty means Veyra's own
// address. relay=0 lets the client opt out while keeping the relay for pages.
function relaySearchCodeFor(req) {
  if (RELAY_MODE === "fallback") return "";
  if (String(req.query.relay || "") === "0") return "";
  const sid = normalizeSessionId(req.query.sid || req.query.sessionId || req.get("x-veyra-proxy-session") || "");
  if (!sid) return "";
  const rec = sessionManager.peek(sid);
  if (!rec || !sessionSecretMatches(req, rec)) return "";
  if (rec.prefs?.relayOnly === false) return "";
  const code = relayCodeFor(sid, rec);
  return code && deviceEgress.connected(code) ? code : "";
}
function searchLaneFor(req, base) {
  const code = relaySearchCodeFor(req);
  if (!code) return { service: base, viaRelay: false };
  const lane = relaySearchLaneFor(code);
  return lane ? { service: lane, viaRelay: true } : { service: base, viaRelay: false };
}

// Press a page in the visitor's own relay browser.
//
// A relay renders a document for Veyra to display, but a consent wall or a
// sign-up form is not part of that document: its buttons act on the browser
// that opened it. Rather than posting the click from Veyra's address (or
// leaving a button that does nothing), the app asks the relay to press the same
// point in the tab it already has, fills it with what the visitor typed, and
// re-fetches the page. The click, the consent cookie and the form post then all
// belong to the visitor's computer. Only the owner of the session can ask:
// a relay code and a session secret are both required.
function relayActCodeFor(req, sid) {
  if (RELAY_MODE === "fallback") return "";
  if (!sid) return "";
  const rec = sessionManager.peek(sid);
  if (!rec || !sessionSecretMatches(req, rec)) return "";
  const code = relayCodeFor(sid, rec);
  return code && deviceEgress.connected(code) ? code : "";
}
app.post("/api/relay/act", async (req, res) => {
  const sid = normalizeSessionId(req.body?.sid || req.query.sid || req.get("x-veyra-proxy-session") || "");
  const code = relayActCodeFor(req, sid);
  if (!code) {
    return res.status(403).json({
      ok: false, code: "RELAY_NOT_AVAILABLE",
      error: "This page can only be pressed on your computer while your relay is connected to this session."
    });
  }
  if (!deviceEgress.actCapable(code)) {
    return res.status(503).json({
      ok: false, code: "RELAY_CANNOT_ACT",
      error: "Your relay is running, but without a browser it cannot press a page. Start it again with the browser enabled."
    });
  }
  let target = "";
  try {
    target = normalizeUrl(String(req.body?.url || ""));
    if (!target) return res.status(400).json({ ok: false, code: "INVALID_URL", error: "A valid public HTTP(S) URL is required." });
    await assertPublicUrl(target);
    const record = await deviceEgress.act(code, {
      url: target,
      actions: req.body?.actions,
      fields: req.body?.fields,
      viewport: req.body?.viewport,
      settleMs: req.body?.settleMs,
      sessionId: sid
    });
    const pressed = Array.isArray(record.acted) ? record.acted : [];
    serverLog("info", "relay", `pressed ${pressed.map(hit => hit.label || `${hit.x},${hit.y}`).join(", ") || "a page"} on ${(() => { try { return new URL(target).host; } catch { return target; } })()}`);
    res.json({
      ok: true,
      status: record.status || 200,
      finalUrl: record.finalUrl || target,
      acted: pressed,
      bytes: record.buffer ? record.buffer.length : 0
    });
  } catch (error) {
    const known = String(error?.code || "");
    const status = known === "DEVICE_RELAY_ACT_EMPTY" || known === "INVALID_URL" ? 400
      : known === "DEVICE_TARGET_REFUSED" || /^SSRF|PRIVATE_ADDRESS/.test(known) ? 403
      : known === "DEVICE_RELAY_OFFLINE" || known === "DEVICE_RELAY_NO_ACT" ? 503
      : known === "DEVICE_RELAY_TIMEOUT" || known === "DEVICE_RELAY_ACT_TIMEOUT" ? 504
      : 502;
    res.status(status).json({
      ok: false,
      code: /^[A-Z0-9_]{3,40}$/.test(known) ? known : "RELAY_ACT_FAILED",
      error: String(error?.message || "Your computer could not press that.").slice(0, 300)
    });
  }
});

const acquisitionManager = new AcquisitionManager({
  assertPublicUrl,
  userAgent: CFG.userAgent,
  timeoutMs: CFG.requestTimeoutMs,
  maxBytes: CFG.maxProxyTextBytes,
  maxRedirects: CFG.maxRedirects,
  maxRetries: CFG.maxRetries,
  searchFirstDeadlineMs: Number(process.env.SEARCH_FIRST_DEADLINE_MS) || 20000,
  perHostConcurrency: CFG.perHostConcurrency,
  globalConcurrency: CFG.maxActiveFetches,
  cacheTtlMs: CFG.mongoCacheTtlMs,
  cacheMax: CFG.maxProxyCacheEntries,
  persistence: mongoStore,
});
app.get("/api/acquisition/status", (req, res) => res.json({ ok: true, ...acquisitionManager.report(), chromiumEnabled: CFG.browserEnabled }));

const MAX_VIEW_SOURCE_BYTES = 1024 * 1024;
function viewSourceUrlHasSecrets(value) {
  try { return [...new URL(value).searchParams.keys()].some(name => /(?:token|secret|password|session|signature|credential|authorization|accesskey|api[_-]?key|(?:^|[_-])key(?:$|[_-])|(?:^|[_-])sig(?:$|[_-])|^(?:auth|code|jwt)$)/i.test(name)); }
  catch { return true; }
}
function sourceViewerFrameAncestors() {
  const allowed = new Set(["'self'"]);
  for (const candidate of Array.isArray(CFG.frontendOrigins) ? CFG.frontendOrigins : []) {
    try {
      const origin = new URL(String(candidate)).origin;
      if (/^https?:$/.test(new URL(origin).protocol)) allowed.add(origin);
    } catch {}
  }
  return [...allowed].join(" ");
}
app.post("/api/view-source", async (req, res) => {
  try {
    const target = normalizeUrl(String(req.body?.url || ""));
    if (!target) return res.status(400).json({ ok: false, error: "A valid public HTTP(S) URL is required.", code: "INVALID_URL" });
    if (target.length > 2048) return res.status(400).json({ ok: false, error: "Source URLs are limited to 2,048 characters.", code: "SOURCE_URL_TOO_LONG" });
    if (viewSourceUrlHasSecrets(target)) return res.status(400).json({ ok: false, error: "URLs containing credential or signature parameters cannot be stored in a source link.", code: "SENSITIVE_URL" });
    const assertPublicSourceUrl = app.locals.veyraSourceAssertPublic || acquisitionManager.assertPublicUrl;
    await assertPublicSourceUrl(target);
    const fetchSource = app.locals.veyraSourceFetch || ((url, options) => acquisitionManager.fetch(url, options));
    const response = await fetchSource(target, {
      engine: "view-source", timeoutMs: Math.min(CFG.requestTimeoutMs, 15000), maxBytes: MAX_VIEW_SOURCE_BYTES,
      retries: 0, noCache: true, accept: "text/html,application/xhtml+xml,text/plain,text/css,application/json,application/xml,text/xml,application/javascript"
    });
    const finalUrl = normalizeUrl(response?.finalUrl || target);
    if (!finalUrl || viewSourceUrlHasSecrets(finalUrl)) return res.status(400).json({ ok: false, error: "The final source URL is not eligible for a shareable Veyra source link.", code: "SENSITIVE_URL" });
    if (finalUrl.length > 2048) return res.status(400).json({ ok: false, error: "The final source URL is too long for a Veyra link.", code: "SOURCE_URL_TOO_LONG" });
    await assertPublicSourceUrl(finalUrl);
    const contentType = String(response?.contentType || "application/octet-stream").toLowerCase();
    if (!response?.ok) return res.status(502).json({ ok: false, error: "Source response was unavailable.", code: "SOURCE_FETCH_FAILED" });
    if (!/(?:text\/(?:html|plain|css|xml|javascript)|application\/(?:xhtml\+xml|json|xml|javascript))\b/i.test(contentType)) {
      return res.status(415).json({ ok: false, error: "Only text-based web documents can be viewed as source.", code: "SOURCE_CONTENT_TYPE_UNSUPPORTED" });
    }
    const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.body || ""), "utf8");
    if (body.length > MAX_VIEW_SOURCE_BYTES) return res.status(413).json({ ok: false, error: "Source exceeds the 1 MiB limit.", code: "SOURCE_TOO_LARGE" });
    const link = sourceViewerStore.create({ url: finalUrl, text: body.toString("utf8"), contentType, status: response.status || 200 });
    res.set("Cache-Control", "no-store").json({ ok: true, ...link, bytes: body.length });
  } catch (error) {
    const status = Number(error?.status) >= 400 && Number(error?.status) < 500 ? Number(error.status) : 502;
    res.status(status).json({ ok: false, error: String(error?.message || "Source capture failed.").slice(0, 300), code: /^[A-Z0-9_:-]{1,64}$/i.test(String(error?.code || "")) ? String(error.code) : "SOURCE_FETCH_FAILED" });
  }
});
app.get("/view_source/:sourceId/:link", (req, res) => {
  const entry = sourceViewerStore.get(req.params.sourceId, req.params.link);
  if (!entry) return res.status(404).type("text").send("Source view not found or expired.");
  res.set({
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; img-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${sourceViewerFrameAncestors()}`
  }).type("html").send(sourcePage(entry));
});

const MAX_HTTP_READER_BYTES = Math.min(CFG.maxProxyTextBytes || 4 * 1024 * 1024, 4 * 1024 * 1024);
function httpReaderError(error) {
  const code = String(error?.code || "HTTP_READER_FAILED").toUpperCase();
  const upstreamStatus = Number(error?.status) || 0;
  const known = {
    INVALID_URL: [400, "A valid public HTTP(S) URL is required."],
    URL_TOO_LONG: [400, "Reader URLs are limited to 2,048 characters."],
    SENSITIVE_URL: [400, "URLs containing credentials or sensitive query parameters cannot be scraped."],
    ROBOTS_DISALLOWED: [403, "The site's robots.txt disallows crawler extraction of this URL."],
    SSRF_BLOCKED: [403, "The target did not pass public-address safety checks."],
    PRIVATE_ADDRESS: [403, "The target did not pass public-address safety checks."],
    CONTENT_TYPE_UNSUPPORTED: [415, "Only public text and HTML documents can be extracted."],
    RESPONSE_TOO_LARGE: [413, "The page exceeds the HTTP reader's bounded response size."],
    UPSTREAM_HTTP_ERROR: [502, "The site did not return a successful page response."],
    FETCH_TIMEOUT: [504, "The site did not respond before the reader timeout."],
    YOUTUBE_UNAVAILABLE: [502, "YouTube's public metadata endpoint is temporarily unavailable."],
  };
  const [status, message] = known[code] || [502, "The page could not be extracted over HTTP."];
  if (known[code] || !upstreamStatus) return { status, code, message };
  // The site answered, just not with a page: an upstream 4xx is the site's own
  // verdict, not a reader fault. Reporting it as a bare 502 made a missing page
  // indistinguishable from a broken reader, which is what a crawl needs to tell
  // apart before it spends the next request on the same dead URL.
  if (upstreamStatus >= 400 && upstreamStatus < 500) {
    const upstream = {
      401: [403, "The site requires sign-in before it will serve that page."],
      403: [403, "The site refused to serve that page to Veyra."],
      404: [404, "The page does not exist (the site returned HTTP 404)."],
      410: [410, "The page has been removed (the site returned HTTP 410)."],
      429: [429, "The site is rate limiting Veyra. Try again shortly."],
    };
    const [mappedStatus, mappedMessage] = upstream[upstreamStatus] || [502, `The site refused the request (HTTP ${upstreamStatus}).`];
    return { status: mappedStatus, code: `UPSTREAM_HTTP_${upstreamStatus}`, message: mappedMessage, upstreamStatus };
  }
  return { status, code, message, upstreamStatus };
}
function statusDetail(failure) {
  return failure?.upstreamStatus ? { upstreamStatus: failure.upstreamStatus } : {};
}
function httpReaderRequestOrigin(req) {
  for (const raw of [CFG.publicApiOrigin, process.env.RENDER_EXTERNAL_URL]) {
    try {
      const candidate = new URL(String(raw || ""));
      if (/^https?:$/.test(candidate.protocol) && candidate.hostname) return candidate.origin;
    } catch {}
  }
  try {
    const candidate = new URL(`${req.protocol}://${req.get("host")}`);
    if (["localhost", "127.0.0.1", "::1"].includes(candidate.hostname)) return candidate.origin;
  } catch {}
  return "";
}
async function acquireHttpReaderPayload(target, req) {
  const assertPublic = app.locals.veyraReaderAssertPublic || acquisitionManager.assertPublicUrl;
  await assertPublic(target);
  const parsedVideo = youtubeCompat.parseYoutubeUrl(target);
  if (parsedVideo) {
    const check = await youtubeCompat.checkEmbeddable(parsedVideo.videoId, app.locals.veyraYoutubeFetch || fetchOfficialJson);
    const message = check.ok ? "" : check.code === "YOUTUBE_EMBED_DISABLED"
      ? "This video is not publicly embeddable; Veyra will not proxy or bypass the official player restriction."
      : "YouTube's public metadata endpoint is unavailable right now.";
    const embedUrl = check.ok ? youtubeCompat.buildEmbedUrl(parsedVideo, httpReaderRequestOrigin(req)) : "";
    return httpReader.scrapePayload({
      requestedUrl: target, finalUrl: target,
      page: { title: check.title || "YouTube video", text: "", links: [], headings: [], extractionStatus: check.ok ? "official-embed" : check.code },
      response: { status: 200, contentType: "application/json" },
      youtubeVideo: check.ok ? check : null, embedUrl, message,
    });
  }

  const fetchReader = app.locals.veyraReaderFetch || ((url, options) => acquisitionManager.fetch(url, options));
  const response = await fetchReader(target, {
    engine: "http-reader", timeoutMs: Math.min(CFG.requestTimeoutMs || 12000, 12000),
    maxBytes: MAX_HTTP_READER_BYTES, retries: 0,
    accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml,text/xml",
  });
  if (!response || Number(response.status) >= 400) throw Object.assign(new Error("Upstream HTTP request failed."), { code: "UPSTREAM_HTTP_ERROR" });
  const finalUrl = normalizeUrl(response.finalUrl || target);
  if (!finalUrl || finalUrl.length > 2048) throw Object.assign(new Error("Invalid final URL."), { code: "URL_TOO_LONG" });
  if (viewSourceUrlHasSecrets(finalUrl)) throw Object.assign(new Error("Sensitive final URL."), { code: "SENSITIVE_URL" });
  await assertPublic(finalUrl);
  const contentType = String(response.contentType || "text/html; charset=utf-8").toLowerCase();
  if (!/(?:text\/(?:html|plain|xml)|application\/(?:xhtml\+xml|json|xml))(?:\s*;|$)/i.test(contentType)) {
    throw Object.assign(new Error("Unsupported content type."), { code: "CONTENT_TYPE_UNSUPPORTED" });
  }
  const body = Buffer.isBuffer(response.body) ? response.body : Buffer.from(String(response.body || ""), "utf8");
  if (body.length > MAX_HTTP_READER_BYTES) throw Object.assign(new Error("Response exceeds reader limit."), { code: "RESPONSE_TOO_LARGE" });
  const htmlDocument = /(?:text\/html|application\/xhtml\+xml)/i.test(contentType);
  const page = htmlDocument
    ? acquisitionManager.parseDocument(body, finalUrl)
    : { url: finalUrl, canonical: finalUrl, title: finalUrl, description: "", author: null, publishedAt: null, language: null, headings: [], text: body.toString("utf8").slice(0, httpReader.MAX_READER_TEXT_CHARS), links: [], feedLinks: [], extractionStatus: body.length ? "extracted" : "empty" };
  const youtubeVideos = youtubeCompat.isYoutubeUrl(finalUrl) && htmlDocument && !["challenge", "consent"].includes(page.extractionStatus)
    ? httpReader.youtubeItemsFromHtml(body.toString("utf8")) : [];
  let message = "";
  if (page.extractionStatus === "consent") message = "The site returned a consent page. Veyra will not bypass it.";
  else if (page.extractionStatus === "challenge") message = "The site returned a security or anti-bot challenge. Veyra will not bypass it.";
  else if (youtubeCompat.isYoutubeUrl(finalUrl) && !youtubeVideos.length && !page.text) message = "YouTube did not expose a static feed in this response. Its interactive home/search experience needs JavaScript; use the official site or a public video link.";
  return httpReader.scrapePayload({ requestedUrl: target, finalUrl, page, response, youtubeVideos, message });
}
function renderHttpReaderError(target, error) {
  const failure = httpReaderError(error);
  return httpReader.scrapePayload({
    requestedUrl: target, finalUrl: target,
    page: { title: "HTTP reader unavailable", text: "", links: [], headings: [], extractionStatus: failure.code },
    response: { status: failure.status, contentType: "text/html" }, message: failure.message,
  });
}
function setHttpReaderHeaders(res, nonce) {
  res.set({
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src https://i.ytimg.com https://yt3.ggpht.com data:; frame-src https://www.youtube-nocookie.com; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${sourceViewerFrameAncestors()}`,
  });
}
app.get("/api/scrape", async (req, res) => {
  const target = normalizeUrl(String(req.query.url || ""));
  if (!target) return res.status(400).json({ ok: false, code: "INVALID_URL", error: "A valid public HTTP(S) URL is required." });
  if (target.length > 2048) return res.status(400).json({ ok: false, code: "URL_TOO_LONG", error: "Reader URLs are limited to 2,048 characters." });
  if (viewSourceUrlHasSecrets(target)) return res.status(400).json({ ok: false, code: "SENSITIVE_URL", error: "URLs containing credentials or sensitive query parameters cannot be scraped." });
  try {
    const payload = await acquireHttpReaderPayload(target, req);
    return res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow" }).json(payload);
  } catch (error) {
    const failure = httpReaderError(error);
    return res.status(failure.status).json({ ok: false, code: failure.code, error: failure.message });
  }
});
app.get("/api/reader", async (req, res) => {
  const target = normalizeUrl(String(req.query.url || ""));
  if (!target || target.length > 2048 || viewSourceUrlHasSecrets(target)) {
    const error = Object.assign(new Error("Invalid or sensitive URL."), { code: !target ? "INVALID_URL" : target.length > 2048 ? "URL_TOO_LONG" : "SENSITIVE_URL" });
    const nonce = crypto.randomBytes(18).toString("base64");
    const rendered = httpReader.renderReaderHtml(renderHttpReaderError("", error), { nonce });
    setHttpReaderHeaders(res, nonce);
    return res.status(200).type("html").send(rendered.html);
  }
  let payload;
  try { payload = await acquireHttpReaderPayload(target, req); }
  catch (error) { payload = renderHttpReaderError(target, error); }
  const nonce = crypto.randomBytes(18).toString("base64");
  const rendered = httpReader.renderReaderHtml(payload, { sessionId: normalizeSessionId(req.query.sid) || "", nonce });
  setHttpReaderHeaders(res, nonce);
  return res.status(200).type("html").send(rendered.html);
});

function cacheGet(map, key, ttl) {
  const item = map.get(key);
  if (!item) return null;
  if (ttl >= 0 && Date.now() - item.time > ttl) { map.delete(key); return null; }
  return item;
}
function cacheSet(map, key, value, maxEntries) {
  map.set(key, { time: Date.now(), ...value });
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}
function cacheSafeUrl(raw) {
  try {
    const url = new URL(String(raw || ""));
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    return ![...url.searchParams.keys()].some(name => /(?:token|secret|password|session|signature|credential|authorization|accesskey|api[_-]?key|(?:^|[_-])key(?:$|[_-])|(?:^|[_-])sig(?:$|[_-])|^(?:auth|code|jwt)$)/i.test(name));
  } catch { return false; }
}
function cacheSafeResponse(result, url) {
  if (!result || typeof result !== "object" || !cacheSafeUrl(url) || result.ok === false || result.truncated || result.tooLarge) return false;
  if (result.status != null && (Number(result.status) < 200 || Number(result.status) >= 300 || Number(result.status) === 206)) return false;
  const header = name => { try { return result.headers?.get?.(name) || result.headers?.[name] || ""; } catch { return ""; } };
  const cacheControl = String(result.cacheControl || header("cache-control"));
  const vary = String(result.vary || header("vary")).trim();
  const setCookie = String(result.setCookieHeader || header("set-cookie"));
  if (/(?:^|,)\s*(?:no-store|no-cache|private)\b/i.test(cacheControl) || vary || setCookie) return false;
  return true;
}
// How long the browser may keep a static asset, taken from the site's own
// cache headers instead of a flat ten minutes. Sites that version their build
// output mark it immutable and ask for a year; honouring that (capped) means a
// second visit comes straight from the browser's cache instead of crossing the
// proxy and, for a relay-only session, the visitor's own uplink again.
// Anything the site did not ask to keep stays at the old default.
function staticAssetMaxAge(cacheControl) {
  const text = String(cacheControl || "").toLowerCase();
  const match = /(?:^|[,\s])max-age\s*=\s*(\d+)/.exec(text);
  const maxAge = match ? Number(match[1]) : 0;
  if (!Number.isFinite(maxAge) || maxAge <= 0) return 0;
  if (/\bimmutable\b/.test(text)) return Math.min(maxAge, 86400);
  return Math.min(maxAge, 3600);
}
function isCredentialRequestHeader(name) {
  return /^(?:authorization|cookie2?|proxy-authorization|api[-_]key|x-(?:(?:[\w-]+-)?(?:api[-_]key|auth[-_]token|access[-_]token|authorization)|csrf[-_]token|xsrf[-_]token))$/i.test(name);
}
function hasCredentialRequestHeaders(headers) {
  const names = [];
  if (headers && typeof headers.forEach === "function") headers.forEach((_value, name) => names.push(name));
  else names.push(...Object.keys(headers || {}));
  return names.some(isCredentialRequestHeader);
}
async function validateCacheEntry(entry, key, url) {
  if (!entry || cacheSafeResponse(entry.response, url)) return entry;
  proxyCache.delete(key);
  if (mongoStore.enabled) { try { await mongoStore.deleteProxyCache(key); } catch {} }
  return null;
}
async function fetchCached(url, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  const normalized = normalizeUrl(url, undefined, opts);
  const referrerKey = String(opts.referrer || "");
  const sid = String(opts.sessionId || "");
  
  
  
  const userAgentKey = opts.userAgent ? crypto.createHash("sha1").update(String(opts.userAgent)).digest("hex").slice(0, 16) : "default";
  const baseKey = `proxy-cache:v3 ${method} ${normalized} | ref=${referrerKey} | ua=${userAgentKey}`;
  const key = `${baseKey} | sid=${sid}`;
  const sharedKey = `proxy-cache:v3 ${method} ${normalized} | ua=${userAgentKey} | sid=*`;
  const rec = sid ? sessionManager.peek(sid) : null;
  const live = () => !sid || (!!rec && sessionManager.peek(sid) === rec && !sessionManager.checkLimit(sid));
  const checkLive = () => {
    if (sid && (rec?.abort.signal.aborted || (rec && !live()) || sessionManager.isTerminated(sid))) {
      throw Object.assign(new Error("This Veyra session was deleted."), { code: "SESSION_EXPIRED", status: 410 });
    }
  };
  checkLive();
  const headers = new Headers(opts.headers || {});
  // While a relay is connected it carries everything, so nothing this request
  // produces may be written to a cache another request (or another visitor)
  // could read: the copy would be content that left from Veyra's address.
  const relayOnly = relayOnlyFor(sid, rec);
  // More than one live session on the same relay means people share that
  // machine, and then nothing fetched through it may be kept: no copy of one
  // visitor's response may ever be handed to another. Stale bindings are pruned
  // first so a session that ended does not count as a second person.
  const relayCode = relayOnly ? relayCodeFor(sid) : "";
  if (relayCode) deviceEgress.pruneSessions(id => !!sessionManager.peek(id));
  const relayShared = !!relayCode && deviceEgress.codeShared(relayCode);
  // Relay-first hosts are never cached: their pages carry sign-in state, and a
  // shared copy could show one visitor another visitor's login screen.
  const safeRequest = method === "GET" && !opts.noCache
    && !relayOnly && !opts.beforeRedirect && !relayFirstPolicy.matches(hostOf(normalized))
    && !opts.private && cacheSafeUrl(normalized) && !hasCredentialRequestHeaders(headers)
    && !headers.has("range") && !(sid && (cookieHeader(sid, normalized) || vpnManager.requiresVpnForSession(sid)));
  // A relay-only session may keep its own copy of what it fetched. The entry is
  // session-scoped (never shared, so another visitor can never read it) and
  // nothing else can produce that response for this session while the relay is
  // the only exit, so a reload costs nothing instead of another trip through the
  // visitor's uplink. Cookies do not disqualify it here: the jar belongs to the
  // same session that would read the entry back.
  const relaySafeRequest = relayOnly && !relayShared && method === "GET" && !opts.noCache
    && !opts.beforeRedirect && !opts.private && cacheSafeUrl(normalized)
    && !hasCredentialRequestHeaders(headers) && !headers.has("range");
  const sessionCache = (safeRequest || relaySafeRequest) && CFG.sessionCacheEnabled && canCacheSession(rec);
  const sharedCache = safeRequest && CFG.globalCacheEnabled && (!sid || canCacheSession(rec));
  // Streaming callers may share buffered cache entries, never a live reader.
  const canCoalesce = (sessionCache || sharedCache) && !opts.streamOversize && !opts.passthroughBinary;
  if (canCoalesce) { const existing = fetchInflight.get(key); if (existing) return existing; }
  const work = (async () => {
    let cachedEntry = sessionCache ? await validateCacheEntry(proxyCache.get(key) || null, key, normalized) : null;
    if (!cachedEntry && sharedCache) cachedEntry = await validateCacheEntry(proxyCache.get(sharedKey) || null, sharedKey, normalized);
    if (!cachedEntry && sharedCache && CFG.mongoSharedCache && mongoStore.enabled) {
      const persisted = await mongoStore.getProxyCache(sharedKey);
      checkLive();
      if (persisted) cachedEntry = await validateCacheEntry(persisted, sharedKey, normalized);
    }
    checkLive();
    const cacheAge = cachedEntry ? Date.now() - cachedEntry.time : Infinity;
    if (cachedEntry && cacheAge <= CFG.proxyCacheMs && !opts.revalidate) return { ...cachedEntry.response, cacheHit: true, cacheAgeMs: cacheAge };
    if (cachedEntry && !opts.revalidate && CFG.proxyStaleWhileRevalidateMs > 0 && cacheAge <= CFG.proxyCacheMs + CFG.proxyStaleWhileRevalidateMs) {
      if (!revalidateInflight.has(key)) {
        const refresh = fetchCached(url, { ...opts, revalidate: true }).catch(() => null).finally(() => revalidateInflight.delete(key));
        revalidateInflight.set(key, refresh);
      }
      return { ...cachedEntry.response, cacheHit: true, stale: true, cacheAgeMs: cacheAge };
    }
    // Local injection point for tests: mock the upstream fetch without touching network.
    const upstreamFetchBuffer = app.locals.veyraProxyFetchBuffer || null;
    const signal = rec ? (opts.signal ? AbortSignal.any([rec.abort.signal, opts.signal]) : rec.abort.signal) : opts.signal;
    // Device egress: a connected relay is the session's only exit. While it is
    // polling, every request — document, asset, XHR, form POST, media — is
    // fetched by the program on the visitor's own computer, exactly as if the
    // site were opened there. Nothing falls back to a direct fetch, a VPN
    // dispatcher or the hosted Chromium lane, because all three would leave
    // from Veyra's address again and defeat the point of running a relay.
    // The relay code is minted with the session and is distinct from the
    // session id, so a leaked sid cannot be used to join or displace a relay.
    const relayCode = relayCodeFor(sid, rec);
    const relayReady = !!relayCode && deviceEgress.connected(relayCode);
    if (relayRequiredButOffline(sid, rec)) {
      throw Object.assign(new Error("This session only browses through your Veyra Relay, and the relay is not running right now."), {
        code: "DEVICE_RELAY_REQUIRED", status: 503
      });
    }
    const only = relayOnly && relayReady;
    const hostNow = hostOf(normalized);
    const relayFirst = relayReady && !only && relayFirstPolicy.matches(hostNow);
    // Relay-first hosts send the important first request (including a login
    // POST) through the visitor's connection; in fallback mode everything else
    // waits to be refused once before switching.
    const deviceFirst = only || (relayReady && !!sid &&
      ((relayFirst && (method === "GET" || method === "POST")) || deviceEgress.hostMarked(sid, hostNow)));
    // Rendering in the visitor's own browser is only for a plain document on a
    // relay that says it can do it, and only when the relay is the session's
    // exit. Everything else stays a plain relayed fetch.
    const renderInBrowser = only && !!relayCode && opts.render === true
      && deviceEgress.renderCapable(relayCode) ? relayCode : "";
    // One attempt, with the relay's own budget: a challenge solved in the
    // visitor's browser outlives the plain HTTP timeout, and retrying a page
    // that is mid-challenge only queues the same work twice.
    // A subresource gets its own, wider budget: an 8.5 MB data archive has to
    // come down to the relay and then back up the visitor's line, and the 55 s
    // document budget expired while it was still moving. The outer timer here
    // must outlast the relay's own deadline, or the relay's error never arrives
    // and the visitor sees a silent cancellation instead.
    const assetHeaders = Object.fromEntries(headers);
    // Sec-Fetch-Dest is only forwarded upstream when client hints are on, but
    // it is the one reliable signal that a request is a subresource and not a
    // page, so the proxy passes it along for its own timing decision.
    if (opts.secFetchDest) assetHeaders["sec-fetch-dest"] = String(opts.secFetchDest);
    const assetThroughRelay = deviceFirst && isLargeAssetRequest(normalized, assetHeaders, { render: !!renderInBrowser });
    const relayBudget = assetThroughRelay
      ? Math.max(CFG.relayAssetTimeoutMs, CFG.relayTimeoutMs) + 15_000
      : Math.max(CFG.relayTimeoutMs, renderInBrowser ? CFG.relayRenderTimeoutMs + 10_000 : 0);
    const deviceOpts = {
      upstreamFetch: deviceEgress.fetchFor(relayCode), deviceEgress: true, noCache: true,
      // A document this session asked to have rendered in the visitor's own
      // browser: the relay runs its Chrome and hands back the finished page.
      render: renderInBrowser || undefined,
      to: relayBudget,
      timeout: relayBudget, retries: 0
    };
    let result;
    try {
      result = await (upstreamFetchBuffer || fetchBuffer)(url, {
        ...opts, signal, cached: cachedEntry,
        ...(deviceFirst ? deviceOpts : {})
      });
    } catch (error) {
      // The relay is the only exit, so its transport failing is the whole
      // session failing: a dropped poll connection would otherwise show the
      // visitor "this site could not be loaded" for a page that reloads fine.
      // Nothing else is tried — a direct fetch is what the relay exists to
      // avoid — so this is one retry through the same relay, then the error.
      // The error may arrive wrapped by the fetch layer, so the decision is
      // made on the lane rather than on the code: when the relay is the only
      // exit, one retry through that same relay is always the right next step.
      const retryable = only && method !== "POST" && method !== "PUT" && method !== "PATCH" && method !== "DELETE";
      if (!retryable) throw error;
      // Relay Chromium + Relay Proxy: a render that failed is not tried a
      // second time in the same browser. The view handler falls back to the
      // plain relayed fetch, which is the whole point of that engine.
      if (renderInBrowser && relayPageEngineFor(sid, rec) === "relay-both") throw error;
      result = await (upstreamFetchBuffer || fetchBuffer)(url, {
        ...opts, signal, cached: null, ...deviceOpts
      });
    }
    if (deviceFirst) result.viaDevice = true;
    // First refusal for this host: retry that one request through the relay.
    // Everything downstream (rewriting, cookies, error codes, cache) is the
    // same pipeline, because only the upstream transport changed.
    if (relayReady && !deviceFirst && method === "GET" && sid && deviceRefused(result)) {
      try {
        const relayed = await fetchBuffer(url, {
          ...opts, signal, cached: null, noCache: true,
          upstreamFetch: deviceEgress.fetchFor(relayCode)
        });
        relayed.viaDevice = true;
        relayed.relayCode = relayCode;
        if (![403, 429, 451].includes(Number(relayed.status || 0)) && !detectChallenge(relayed.body, relayed.contentType, relayed.status, { server: relayed.serverHeader })) {
          deviceEgress.markHost(sid, hostOf(normalized));
        }
        return relayed;
      } catch {
        // The relay could not do better either; keep the original refusal so
        // the visitor still sees the real answer from that host.
      }
    }
    if (rec && !live()) {
      result.stream?.cancel();
      checkLive();
    }
    if (sessionCache || sharedCache) {
      const bodyBytes = Buffer.byteLength(result.body || Buffer.alloc(0));
      // Relayed responses used to bypass the cache entirely, which meant every
      // reload paid the full round trip through the visitor's uplink again. The
      // cache here is the session's own (never shared) and, while the relay is
      // the only exit, nothing else could have produced this response for this
      // session — so keeping it is safe and makes a reload nearly instant.
      const responseCacheable = (!result.viaDevice || (only && !relayShared)) && cacheSafeResponse(result, normalized) && cacheSafeUrl(result.finalUrl || normalized)
        && !result.redirectChain?.length && !result.stream && bodyBytes <= CFG.maxCacheBodyBytes;
      if (sessionCache && responseCacheable) cacheSet(proxyCache, key, { response: result, etag: result.etag, lastModified: result.lastModified }, CFG.maxProxyCacheEntries);
      else if (sessionCache) proxyCache.delete(key);
      const shareableType = /^(?:text\/css|(?:text|application)\/(?:x-)?javascript|font\/|image\/)/i.test(String(result.contentType || ""));
      const explicitlyPublic = /(?:^|,)\s*public(?:\s*,|\s*$)/i.test(String(result.cacheControl || ""));
      if (sharedCache && responseCacheable && shareableType && explicitlyPublic) {
        const sharedResult = { ...result, sessionId: "" };
        cacheSet(proxyCache, sharedKey, { response: sharedResult, etag: result.etag, lastModified: result.lastModified }, CFG.maxProxyCacheEntries);
        if (CFG.mongoSharedCache && mongoStore.enabled) void mongoStore.putProxyCache(sharedKey, sharedResult, { url: result.finalUrl || normalized, sessionId: "" });
      }
    }
    return result;
  })();
  if (canCoalesce) fetchInflight.set(key, work);
  try { return await work; } finally { if (canCoalesce && fetchInflight.get(key) === work) fetchInflight.delete(key); }
}
/**
 * A refusal worth re-trying from the visitor's own address.
 *
 * Status codes are the honest signal, but plenty of hosts answer 200 with a
 * small "Access denied" page of their own. Those look identical to a real page
 * to a status check, so match the wording too — only for small HTML documents,
 * which is what a block page always is.
 */
const BLOCK_PAGE_SIGNALS = [
  /\baccess denied\b/i, /\byou have been blocked\b/i, /\byour request (?:has been|was) blocked\b/i,
  /\brequest (?:was )?blocked\b/i, /\berror 1020\b/i, /\bnot available in your (?:country|region)\b/i,
  /\bthis site (?:is|has been) blocked\b/i, /\bblocked by (?:the )?(?:site )?owner\b/i
];
function looksLikeBlockPage(result) {
  const type = String(result?.contentType || "").toLowerCase();
  if (!type.includes("html")) return false;
  const body = result?.body;
  if (!body || body.length > 96 * 1024) return false;
  const text = body.toString("utf8", 0, 20000);
  if (!/<html|<!doctype/i.test(text)) return false;
  return BLOCK_PAGE_SIGNALS.some(re => re.test(text));
}
// A refused image, font or tracker does not stop a page from working, so it
// never becomes an error strip over a page that otherwise loaded. The decision
// is made on what the page asked for (its Sec-Fetch-Dest / Accept) and on the
// file's own extension, because a challenge page answers with text/html.
const COSMETIC_ASSET_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|woff2?|ttf|otf|eot|mp4|webm|mp3|ogg|m4a|vtt)(?:$|[?#])/i;
function isCosmeticAsset(url, headers) {
  try {
    const dest = String(headers?.get?.("sec-fetch-dest") || "").toLowerCase();
    if (dest === "image" || dest === "font" || dest === "audio" || dest === "video" || dest === "track") return true;
    const accept = String(headers?.get?.("accept") || "").toLowerCase();
    if (accept && !/\*\/\*|json|javascript|wasm|octet-stream|text\/plain|text\/css|xml/.test(accept)
        && /^(?:image|font|audio|video)\//.test(accept)) return true;
  } catch {}
  try { return COSMETIC_ASSET_RE.test(new URL(url).pathname); } catch { return COSMETIC_ASSET_RE.test(String(url || "")); }
}
// The same Sec-Fetch-Dest the page's own loader would send, so the retry looks
// like a subresource request from the document instead of a bare proxy GET.
function assetDestinationFor(url) {
  const path = (() => { try { return new URL(url).pathname; } catch { return String(url || ""); } })();
  if (/\.(?:m?js|jsx|ts)(?:$|[?#])/i.test(path)) return "script";
  if (/\.css(?:$|[?#])/i.test(path)) return "style";
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)(?:$|[?#])/i.test(path)) return "image";
  if (/\.(?:woff2?|ttf|otf|eot)(?:$|[?#])/i.test(path)) return "font";
  if (/\.(?:json|wasm|data|br|gz|unityweb|bin)(?:$|[?#])/i.test(path)) return "empty";
  return "empty";
}
function deviceRefused(result) {
  const status = Number(result?.status || 0);
  if (status === 403 || status === 429 || status === 451) return true;
  if (!status || status >= 500) return false;
  if (detectChallenge(result?.body, result?.contentType, status, { server: result?.serverHeader || "" })) return true;
  return looksLikeBlockPage(result);
}
function statusRetryClass(status) {
  if (status === 429) return "throttled";
  if (status >= 500) return "server-error";
  if (status === 403) return "forbidden";
  if (status >= 400) return "client-error";
  return "ok";
}
function detectChallenge(body, contentType, status, headers = {}) {
  const ct = String(contentType || "").toLowerCase();
  if (!ct.includes("html") && !ct.includes("text/plain")) return null;
  const text = String(body || "").slice(0, 100000).toLowerCase();
  const signals = [
    /performing security verification/, /security verification/, /checking your browser/, /verify you are human/,
    /attention required!/, /captcha/, /cf-chl-/, /challenge-platform/, /just a moment/
  ].filter(re => re.test(text)).length;
  const titleLike = /<title>\s*(?:just a moment|attention required|security verification|verify you are human)/i.test(text);
  const headerSignal = /challenge/i.test(String(headers["cf-mitigated"] || "")) || /challenge/i.test(String(headers["server"] || ""));
  const cloudflareSignal = /cloudflare|cf-chl-|challenge-platform|cf-browser|__cf_chl_|cloudflare ray id|cf_clearance/i.test(text)
    || /cloudflare/i.test(String(headers.server || ""))
    || /challenge/i.test(String(headers["cf-mitigated"] || ""))
    || !!String(headers["cf-ray"] || "");
  
  if (/unusual traffic from your computer network/.test(text) || (/\/sorry\/index/.test(String(headers.finalUrl || "")) && /captcha/.test(text))) {
    return { type: "unusual-traffic", status, signals: signals + 1, provider: "google" };
  }
  // Only treat a page as a challenge when it really looks like one. Large 200 pages
  // (pornhub, video sites, etc.) mention "captcha"/"security verification" in
  // ordinary scripts and carry a cf-ray header; those must stay on the fast proxy.
  const blockedStatus = status === 403 || status === 429 || status === 503;
  const smallInterstitial = text.length < 30000;
  if (titleLike || (signals >= 2 && (blockedStatus || (status === 200 && smallInterstitial))) || (headerSignal && signals >= 1 && (blockedStatus || smallInterstitial))) {
    return { type: "security-verification", status, signals, ...(cloudflareSignal ? { provider: "cloudflare" } : {}) };
  }
  return null;
}


class PriorityFrontier {
  constructor(maxSize) {
    this.maxSize = Math.max(1, Number(maxSize) || 1);
    this.seen = new Set();
    this.queued = new Set();
    this.hosts = new Map();
    this.hostHeap = [];
    this.seq = 0;
    this.blockedScratch = [];
  }
  get size() { let n = 0; for (const bucket of this.hosts.values()) n += bucket.heap.length; return n; }
  #greater(a, b) {
    return a.priority > b.priority || (a.priority === b.priority && (a.notBefore || 0) < (b.notBefore || 0)) ||
      (a.priority === b.priority && (a.notBefore || 0) === (b.notBefore || 0) && a.seq < b.seq);
  }
  #up(heap, i) { while (i > 0) { const p = (i - 1) >> 1; if (!this.#greater(heap[i], heap[p])) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } }
  #down(heap, i) { for (;;) { const l = i * 2 + 1, r = l + 1; let best = i; if (l < heap.length && this.#greater(heap[l], heap[best])) best = l; if (r < heap.length && this.#greater(heap[r], heap[best])) best = r; if (best === i) break; [heap[i], heap[best]] = [heap[best], heap[i]]; i = best; } }
  #pushNode(bucket, node) { bucket.heap.push(node); this.#up(bucket.heap, bucket.heap.length - 1); }
  #popNode(bucket) { const top = bucket.heap[0], last = bucket.heap.pop(); if (bucket.heap.length) { bucket.heap[0] = last; this.#down(bucket.heap, 0); } return top; }
  #pushHostRef(bucket) { const top = bucket.heap[0]; const ref = { host: bucket.host, node: top, priority: top.priority, notBefore: top.notBefore, seq: ++this.seq }; this.hostHeap.push(ref); this.#up(this.hostHeap, this.hostHeap.length - 1); }
  #popHostRef() { const top = this.hostHeap[0], last = this.hostHeap.pop(); if (this.hostHeap.length) { this.hostHeap[0] = last; this.#down(this.hostHeap, 0); } return top; }
  #insert(item, priority, key, notBefore = 0) {
    const host = hostOf(item.url) || '(unknown)';
    const node = { item, priority: Number(priority) || 0, seq: ++this.seq, host, notBefore: Number(notBefore) || 0 };
    let bucket = this.hosts.get(host);
    if (!bucket) { bucket = { host, heap: [] }; this.hosts.set(host, bucket); }
    const wasEmpty = bucket.heap.length === 0;
    this.#pushNode(bucket, node);
    if (wasEmpty || bucket.heap[0] === node) this.#pushHostRef(bucket);
    this.queued.add(key);
    return true;
  }
  add(item, priority, key) {
    if (!item || !key || this.size >= this.maxSize || this.seen.has(key)) return false;
    this.seen.add(key);
    return this.#insert(item, priority, key, item.notBefore || 0);
  }
  requeue(item, priority, key, notBefore = 0) {
    if (!item || !key || this.size >= this.maxSize || this.queued.has(key)) return false;
    return this.#insert({ ...item, notBefore }, priority, key, notBefore);
  }
  takeNext(activeHosts, perHostLimit, hostCooldowns) {
    if (!this.hostHeap.length) return null;
    const blocked = this.blockedScratch; blocked.length = 0;
    const nowMs = Date.now();
    let selected = null;
    while (this.hostHeap.length) {
      const ref = this.#popHostRef();
      const bucket = this.hosts.get(ref.host);
      if (!bucket || !bucket.heap.length || bucket.heap[0] !== ref.node) continue;
      const node = bucket.heap[0];
      const active = activeHosts.get(ref.host) || 0;
      const limit = typeof perHostLimit === "function" ? Math.max(1, Number(perHostLimit(ref.host)) || 1) : Math.max(1, Number(perHostLimit) || 1);
      const cooldown = hostCooldowns.get(ref.host) || 0;
      if (active >= limit || cooldown > nowMs || (node.notBefore || 0) > nowMs) { blocked.push(ref); continue; }
      selected = this.#popNode(bucket);
      this.queued.delete(`${selected.item.type}|${selected.item.url}`);
      if (bucket.heap.length) this.#pushHostRef(bucket); else this.hosts.delete(ref.host);
      break;
    }
    for (const ref of blocked) { this.hostHeap.push(ref); this.#up(this.hostHeap, this.hostHeap.length - 1); }
    return selected?.item || null;
  }
  nextReadyAt() {
    let soonest = 0;
    for (const bucket of this.hosts.values()) {
      const n = bucket.heap[0];
      if (n?.notBefore && (!soonest || n.notBefore < soonest)) soonest = n.notBefore;
    }
    return soonest;
  }
  snapshot() {
    const items = [];
    for (const bucket of this.hosts.values()) for (const node of bucket.heap) items.push(node);
    return items.sort((a,b) => this.#greater(a,b) ? -1 : this.#greater(b,a) ? 1 : 0).map(x => x.item);
  }
}
function pathDepth(url) { try { return new URL(url).pathname.split("/").filter(Boolean).length; } catch { return 0; } }
function crawlPriority(url, kind, reason = "discovered") {
  let score = kind === "html" ? 70 : 35;
  if (kind === "css" || kind === "js" || kind === "font") score += 12;
  if (kind === "image") score += 6;
  const depth = pathDepth(url);
  score -= Math.min(24, depth * 4);
  const u = new URL(url);
  const r = String(reason || "").toLowerCase();
  if (r === "root") score += 1000;
  if (r === "sitemap") score += 250;
  if (r === "locale-alternate") score += 160;
  if (r === "canonical") score += 180;
  if (r === "navigation") score += 100;
  if (r === "browser-network" || r === "dynamic") score += 140;
  if (r === "preload" || r === "modulepreload" || r === "render-critical") score += 260;
  if (r === "critical-image") score += 210;
  if (r === "api") score += 150;
  if (r === "lazy") score += 40;
  if (r === "metadata") score += 55;
  if (u.searchParams.size) score -= Math.min(20, u.searchParams.size * 3);
  if (/(?:calendar|day|month|page)=[^&]+/i.test(u.search)) score -= 15;
  return score;
}

function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":"); if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "user-agent") {
      const agent = value.toLowerCase();
      if (!/^(?:\*|[a-z_-]+)$/.test(agent)) continue;
      if (!current || current.closed) { current = { agents: [], allow: [], disallow: [], crawlDelayMs: 0, sitemaps: [], closed: false }; groups.push(current); }
      current.agents.push(agent);
    } else if (current && ["allow", "disallow", "crawl-delay", "sitemap"].includes(key)) {
      if (key === "allow" && value) current.allow.push(value);
      else if (key === "disallow" && value) current.disallow.push(value);
      else if (key === "crawl-delay" && Number.isFinite(Number(value))) current.crawlDelayMs = Math.min(60000, Math.max(0, Number(value) * 1000));
      else if (key === "sitemap" && value) current.sitemaps.push(value);
      if (key !== "sitemap") current.closed = true;
    }
  }
  return groups;
}
function robotsMatchGroup(groups, userAgent = CFG.userAgent) {
  const agent = userAgent.toLowerCase().split(/[\s/]/, 1)[0];
  const ranked = groups.map(group => ({ group, specificity: group.agents.reduce((max, token) =>
    token !== "*" && agent.includes(token) ? Math.max(max, token.length) : max, 0) }));
  const best = ranked.reduce((max, item) => Math.max(max, item.specificity), 0);
  const matches = ranked.filter(item => best ? item.specificity === best : item.group.agents.includes("*")).map(item => item.group);
  if (!matches.length) return null;
  return { allow: matches.flatMap(g => g.allow), disallow: matches.flatMap(g => g.disallow),
    crawlDelayMs: matches.reduce((max, g) => Math.max(max, g.crawlDelayMs), 0) };
}
function normalizedRobotsPath(value) {
  return String(value).replace(/%[0-9a-f]{2}/gi, part => {
    const char = String.fromCharCode(parseInt(part.slice(1), 16));
    return /^[a-z0-9._~-]$/i.test(char) ? char : part.toUpperCase();
  }).replace(/[^\x00-\x7f]/gu, char => encodeURIComponent(char));
}
function pathMatchesRule(pathname, rule) {
  if (!rule) return false;
  const end = rule.endsWith("$");
  const parts = (end ? rule.slice(0, -1) : rule).split("*");
  if (parts.length === 1) return end ? pathname === parts[0] : pathname.startsWith(parts[0]);
  const prefix = parts.shift();
  if (!pathname.startsWith(prefix)) return false;
  const suffix = end ? parts.pop() : "";
  if (!pathname.endsWith(suffix)) return false;
  const boundary = pathname.length - suffix.length;
  let offset = prefix.length;
  for (const part of parts) {
    if (!part) continue;
    const found = pathname.indexOf(part, offset);
    if (found < 0 || found + part.length > boundary) return false;
    offset = found + part.length;
  }
  return offset <= boundary;
}
function robotsAllowed(url, robots) {
  if (!robots) return true;
  if (robots.unreachable) return false;
  try {
    const group = robots.group;
    if (!group) return true;
    const u = new URL(url);
    const target = normalizedRobotsPath(`${u.pathname}${u.search}` || "/");
    const best = rules => rules.reduce((max, value) => {
      const rule = normalizedRobotsPath(value);
      return rule.length > max && pathMatchesRule(target, rule) ? rule.length : max;
    }, 0);
    return best(group.allow) >= best(group.disallow);
  } catch { return false; }
}

async function readRobots(job, origin) {
  try {
    const robotsUrl = new URL("/robots.txt", origin).href;
    const r = await fetchCached(robotsUrl, { timeout: CFG.robotsTimeoutMs, limit: 512 * 1024, maxRedirects: 5,
      accept: "text/plain,*/*;q=0.1", retries: 0, signal: job.controller.signal });
    if (r.status >= 500 || [401, 403, 429].includes(r.status) || r.tooLarge || r.truncated) {
      throw new Error(`HTTP ${r.status} or unreadable robots response`);
    }
    if (r.status >= 400 && r.status < 500) return { groups: [], group: null, sitemaps: [] };
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = r.body.toString("utf8");
    if (detectChallenge(text, r.contentType, r.status, { server: r.serverHeader, "cf-mitigated": r.cfMitigated })) {
      throw new Error("robots.txt requires site verification");
    }
    const groups = parseRobots(text);
    const group = robotsMatchGroup(groups);
    const sitemaps = [];
    for (const line of text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)) {
      const u = normalizeUrl(line[1], robotsUrl); if (u) sitemaps.push(u);
    }
    for (const g of groups) for (const sm of (g.sitemaps || [])) { const u = normalizeUrl(sm, robotsUrl); if (u) sitemaps.push(u); }
    jobLog(job, "debug", "robots.txt processed", { origin, crawlDelayMs: group?.crawlDelayMs || 0 });
    return { groups, group, sitemaps: [...new Set(sitemaps)] };
  } catch (e) {
    if (!job.controller.signal.aborted) jobLog(job, "debug", `robots.txt unreachable on ${origin}: ${e.message}; deferring requests`);
    return { unreachable: true, groups: [], group: null, sitemaps: [] };
  }
}
async function crawlRobots(job, url) {
  const origin = new URL(url).origin;
  if (!job.robotsByOrigin.has(origin)) {
    if (job.robotsByOrigin.size >= Math.max(2, CFG.maxCrossOriginResources + 2)) return { unreachable: true };
    job.robotsByOrigin.set(origin, readRobots(job, origin));
  }
  return job.robotsByOrigin.get(origin);
}
async function assertCrawlAllowed(job, url, pageFrom = "") {
  const signal = job.controller.signal;
  signal.throwIfAborted();
  if (pageFrom && !crawlOriginAllowed(job, url) && !sameRedirectHost(url, pageFrom)) {
    throw Object.assign(new Error("Page redirect left the crawl scope."), { code: "CRAWL_POLICY" });
  }
  const policy = await crawlRobots(job, url);
  signal.throwIfAborted();
  if (!robotsAllowed(url, policy)) throw Object.assign(new Error("Crawl deferred by robots.txt policy."), { code: "CRAWL_POLICY" });
  const spacing = policy.group?.crawlDelayMs || 0;
  if (spacing) {
    const origin = new URL(url).origin;
    const start = Math.max(Date.now(), job.hostLastRequested.get(origin) || 0);
    job.hostLastRequested.set(origin, start + spacing);
    const remaining = start - Date.now();
    if (remaining > 0) await wait(remaining, undefined, { signal });
  }
}
async function loadRobots(job) {
  job.robots = await crawlRobots(job, job.root);
  job.robotsReady = true;
  for (const sitemap of job.robots.sitemaps) if (crawlOriginAllowed(job, sitemap)) job.sitemaps.add(sitemap);
}
async function loadSitemaps(job) {
  const pending = [], pendingSet = new Set(), pageUrls = new Set();
  const queueSitemap = url => {
    if (!url || !crawlOriginAllowed(job, url) || pendingSet.has(url) || pendingSet.size >= CFG.maxSitemapFiles) return;
    pendingSet.add(url);
    pending.push(url);
  };
  for (const url of [...job.sitemaps, normalizeUrl("/sitemap.xml", job.root), normalizeUrl("/sitemap_index.xml", job.root)]) queueSitemap(url);
  let files = 0;
  async function processSitemap(sm) {
    if (pageUrls.size >= CFG.maxSitemapUrls || job.stopRequested) return;
    files += 1;
    try {
      await assertCrawlAllowed(job, sm, sm);
      const r = await fetchCached(sm, { timeout: CFG.sitemapTimeoutMs, limit: 8 * 1024 * 1024, accept: "application/xml,text/xml,text/plain,*/*;q=0.1",
        retries: 0, signal: job.controller.signal, beforeRedirect: url => assertCrawlAllowed(job, url, sm) });
      if (!r.ok || r.tooLarge || r.truncated) throw new Error(`HTTP ${r.status} or unreadable sitemap`);
      const xml = r.body.toString("utf8");
      const source = r.finalUrl || sm;
      walkSitemap(xml, (raw, kind) => {
        const url = normalizeUrl(raw, source);
        if (!url || !crawlOriginAllowed(job, url) || job.stopRequested) return;
        if (kind === "sitemap-index") return queueSitemap(url);
        if (pageUrls.size >= CFG.maxSitemapUrls || pageUrls.has(url)) return;
        pageUrls.add(url);
        addLink(job, url, "html", source, kind);
      }, Math.max(CFG.maxSitemapFiles, Math.min(100_000, CFG.maxSitemapUrls * 2)));
    } catch (e) { if (!job.controller.signal.aborted && e.code !== "CRAWL_POLICY") jobLog(job, "debug", `Sitemap failed: ${sm} — ${e.message}`); }
  }
  while (pending.length && pageUrls.size < CFG.maxSitemapUrls && !job.stopRequested) {
    const batch = pending.splice(0, CFG.sitemapConcurrency);
    await Promise.allSettled(batch.map(processSitemap));
  }
  if (files) jobLog(job, "info", `Sitemap pass: ${files} file(s), ${pageUrls.size} URL(s) discovered.`);
}


function encodePathToken(value) {
  return Buffer.from(String(value || ""), "utf8").toString("base64url");
}
function decodePathToken(value) {
  try { return Buffer.from(String(value || ""), "base64url").toString("utf8"); } catch { return ""; }
}
function makeGetFormProxyAction(url, sid) {
  const token = encodePathToken(url);
  const safeSid = encodePathToken(normalizeSessionId(sid || ""));
  return `/api/form-get/${token}/${safeSid}`;
}

// The Chromium handoff is on by default: the challenge card advertises the
// "Verify in real Chromium" action and posts the veyra:challenge message so the
// app can move the tab onto the browser lane. Ops can still switch it off with
// VEYRA_DISABLE_CHROMIUM_VERIFY=1 (forks that cannot run a browser lane).
const CHROMIUM_VERIFY_DISABLED = /^(1|true|yes|on)$/i.test(String(process.env.VEYRA_DISABLE_CHROMIUM_VERIFY || ""));

function challengeFallbackHtml(url, info, sid = "", apiOrigin = "") {
  const safe = escapeHtml(url);
  let query = "";
  try { const u = new URL(url); const cont = u.searchParams.get("continue"); const src = cont ? new URL(cont) : u; query = src.searchParams.get("q") || src.searchParams.get("query") || ""; } catch {}
  const googleQuery = googleProxySearchQuery(url);
  const googleCaptcha = info?.type === "unusual-traffic";
  const googleSearch = info?.type === "google-search-interstitial";
  // A relay can do what the proxy cannot: Google's search runs in the
  // visitor's own Chromium there, and every page after it does too. When a
  // framed search hits the enable-JS wall with no relay connected, the card
  // offers to attach one instead of only explaining the dead end.
  const relayOffer = googleSearch && info?.relayOffer === true && !!sid;
  const title = relayOffer ? "Use your relay for this search"
    : googleSearch ? "Google did not return a results page"
    : googleCaptcha ? "Google is asking for a captcha"
    : "This site requires its own security verification";
  const why = relayOffer
    ? "Google answers a search only to a browser running its own scripts, so the proxy cannot show results. Your relay runs on your own computer, where Google's scripts do run."
    : googleSearch
    ? "Google answers a search only to a browser running its own scripts, so a search cannot render inside this frame. Open Google directly to finish the search, or search with Veyra."
    : googleCaptcha
    ? "Google did not serve search results through Fast Proxy. Continue with Veyra Search or open Google directly. Veyra will not bypass Google's checks."
    : `Veyra's server proxy detected a security or bot-verification page (${escapeHtml(info?.type || "verification")}). It was not indexed as site content and Veyra will not attempt to bypass the site's security controls.`;
  const alt = query ? [
    ["Bing", `https://www.bing.com/search?q=${encodeURIComponent(query)}`],
    ["Brave Search", `https://search.brave.com/search?q=${encodeURIComponent(query)}`],
    ["DuckDuckGo", `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`]
  ].map(([n, h]) => `<a class="secondary" href="${escapeHtml(h)}" target="_blank" rel="noopener noreferrer">Open “${escapeHtml(query)}” on ${n}</a>`).join("") : "";
  // TEMPORARY: with CHROMIUM_VERIFY_DISABLED the "Verify in real Chromium"
  // button and the veyra:challenge handoff script are omitted until streamed
  // Chromium fully works. The retry + open-directly actions remain.
  const chromiumActions = CHROMIUM_VERIFY_DISABLED ? "" : `<a class="primary" href="#" id="veyraChromium">Verify in real Chromium</a>`;
  const chromiumNote = CHROMIUM_VERIFY_DISABLED
    ? ""
    : `<p style="font-size:13px;margin-top:18px">Chromium shows the site's own check so <b>you</b> can complete it. Veyra does not solve, evade, or weaken CAPTCHA/anti-bot checks. Once you finish the check, this tab returns to the fast proxy automatically.</p>`;
  const chromiumScript = CHROMIUM_VERIFY_DISABLED ? "" : `<script>(function(){var m={type:"veyra:challenge",url:${JSON.stringify(String(url)).replace(/</g, "\\u003c")},kind:${JSON.stringify(String(info?.type || "verification"))},provider:${JSON.stringify(String(info?.provider || ""))},auto:${info?.autoHandoff === false ? "false" : process.env.CHALLENGE_AUTO_HANDOFF == null ? "true" : /^(1|true|yes|on)$/i.test(String(process.env.CHALLENGE_AUTO_HANDOFF)) ? "true" : "false"}};try{if(parent!==window)parent.postMessage(m,"*")}catch(e){}var b=document.getElementById("veyraChromium");if(b){if(parent===window){b.href=${JSON.stringify(String(url)).replace(/</g, "\\u003c")};b.target="_blank";b.textContent="Open Google directly to verify"}else b.onclick=function(e){e.preventDefault();m.auto=false;m.manual=true;try{parent.postMessage(m,"*")}catch(x){}}}})();</script>`;
  // The cross-session cookie handoff (open the real site in your own
  // browser, then bring your cookies back) was removed. Sign-in and
  // verification happen inside the fast proxy: the challenge page runs in
  // the proxied frame with the session's own cookie jar. "Open directly"
  // remains as an escape hatch for the user's own browser, but no cookie
  // ever crosses back into the Veyra session.
  const directClass = CHROMIUM_VERIFY_DISABLED ? "primary" : "secondary";
  const veyraSearch = googleQuery ? '<button class="primary" type="button" id="veyraSearchInstead">Search with Veyra</button>' : "";
  const message = JSON.stringify({ type: "veyra:google-search-fallback", query: googleQuery, sessionId: sid }).replace(/</g, "\\u003c");
  // The app probes a proxied frame for Veyra's runtime shortly after it loads
  // and reads silence as "this page left the proxy": it reloads the frame, and
  // after a few tries offers to open the real site. On a Google search that
  // yanked the tab to google.com before the card had been read, which looked
  // exactly like a Cloudflare hand-off. Every card here is served by Veyra
  // itself, so answer the probe and say the document is ready.
  const framePresenceScript = `<script>(function(){var sid=${JSON.stringify(String(sid || "")).replace(/</g, "\\u003c")};function post(m){try{if(parent!==window)parent.postMessage(m,"*")}catch(e){}}function ready(){post({type:"veyra:dom-ready",sessionId:sid})}if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",ready);else ready();addEventListener("message",function(e){try{if(e.data&&e.data.type==="veyra:embed-probe")post({type:"veyra:embed-probe-ack",sessionId:sid})}catch(x){}})})();</script>`;
  const searchFallbackScript = veyraSearch ? `<script>(function(){var b=document.getElementById('veyraSearchInstead');if(parent===window){b.hidden=true;return}b.addEventListener('click',function(){parent.postMessage(${message},'*')})})();</script>` : "";
  // Route every "open in a new tab" action through the app: a popup opened by
  // this sandboxed frame inherits the sandbox, and any site that sends
  // Cross-Origin-Opener-Policy (chess.com, Google, Twitter, …) then refuses to
  // load with ERR_BLOCKED_BY_RESPONSE. A popup opened by the top-level app is
  // a normal tab and always works. If the app does not answer the ping (very
  // old cached frontend), the plain link still runs as before.
  const relayPairUrl = relayOffer ? `/api/session/${encodeURIComponent(sid)}/relay/pair` : "";
  const relayForm = relayOffer ? `<form id="veyraRelayForm" class="relay"><label for="veyraRelayCommand">Would you like to use the relay for this?</label><p class="hint">Start Veyra Relay on your computer, then paste the command it prints. The search then renders in your own browser, and so does every page after it.</p><input id="veyraRelayCommand" autocomplete="off" spellcheck="false" placeholder="node veyra-relay.js --code … --secret …"><button class="primary" type="submit">Use my relay</button><p class="hint" id="veyraRelayStatus" role="status"></p></form>` : "";
  const relayScript = relayOffer ? `<script>(function(){var f=document.getElementById('veyraRelayForm'),i=document.getElementById('veyraRelayCommand'),s=document.getElementById('veyraRelayStatus');if(!f||!i||!s)return;function say(t){s.textContent=t}f.addEventListener('submit',function(e){e.preventDefault();var text=String(i.value||'').trim(),code='',secret='';var mc=text.match(/--code[=\\s]+["']?([A-Za-z0-9_-]+)/),ms=text.match(/--secret[=\\s]+["']?([A-Za-z0-9_-]+)/);if(mc)code=mc[1];if(ms)secret=ms[1];if(!code||!secret){try{var u=new URL(text);code=code||u.searchParams.get('code')||'';secret=secret||u.searchParams.get('secret')||''}catch(x){}}if(!code||!secret){say('Paste the whole command, including --code and --secret.');return}say('Connecting…');fetch(${JSON.stringify(relayPairUrl)},{method:'POST',headers:{'content-type':'application/json','x-veyra-relay-secret':secret},body:JSON.stringify({code:code})}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){return{ok:r.ok,j:j}})}).then(function(x){if(!x.ok||!x.j||x.j.ok===false){say((x.j&&(x.j.error||x.j.message))||'That relay could not be paired.');return}location.reload()}).catch(function(){say('Could not reach Veyra to pair the relay.')})})})();</${"script"}>` : "";
  const handoffEscapeScript = `<script>(function(){if(parent===window)return;var haveParent=false;try{addEventListener('message',function(ev){try{var d=ev.data;if(d&&d.type==='veyra:open-direct-ack')haveParent=true}catch(e){}});parent.postMessage({type:'veyra:open-direct-ping'},'*')}catch(e){}var links=document.querySelectorAll('.actions a[target="_blank"]');for(var i=0;i<links.length;i++){(function(a){a.addEventListener('click',function(e){if(!haveParent)return;e.preventDefault();try{parent.postMessage({type:'veyra:open-direct',url:a.href},'*')}catch(err){}})})(links[i])}})();</${"script"}>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10151d;color:#eaf0f6;font:15px/1.5 system-ui,sans-serif}.card{max-width:650px;margin:24px;padding:32px;background:#171e28;border:1px solid #303a48;border-radius:18px;box-shadow:0 20px 60px #0008}.ey{font-size:11px;letter-spacing:.15em;text-transform:uppercase;color:#86a9d5}.card h1{font-size:26px;margin:10px 0}.card p{color:#aab5c4}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:22px}.actions :is(a,button){padding:10px 15px;border-radius:9px;text-decoration:none;font:inherit;cursor:pointer}.primary{background:#4b82c9;color:#fff;border:0}.secondary{border:1px solid #3a4657;color:#dce5ef}.secondary:hover{background:#1f2835}.relay{margin-top:20px;padding-top:18px;border-top:1px solid #2b3542}.relay label{display:block;font-weight:600;margin-bottom:6px}.relay .hint{font-size:13px;margin:0 0 10px}.relay input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #3a4657;background:#0f141b;color:#eaf0f6;font:inherit;margin-bottom:10px}.relay button{padding:10px 15px;border-radius:9px;border:0;font:inherit;cursor:pointer}</style></head><body><main class="card"><div class="ey">Veyra Browser</div><h1>${escapeHtml(title)}</h1><p>${why}</p>${relayForm}<div class="actions">${veyraSearch}${chromiumActions}<a class="${veyraSearch ? "secondary" : directClass}" href="${safe}" target="_blank" rel="noopener noreferrer">Open directly in a new tab</a><a class="secondary" href="${escapeHtml(makeViewUrl(url, sid))}">Retry through Veyra</a>${alt}</div>${chromiumNote}</main>${framePresenceScript}${chromiumScript}${relayScript}${handoffEscapeScript}${searchFallbackScript}</body></html>`;
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])); }

function rewriteCssText(text, base, sid = "") {
  const src = String(text || "");
  // url(...) already covers both property values and @import url(...).
  const withUrls = src.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (m, quote, value) => {
    const u = resolveResource(value.trim(), base);
    return u ? `url("${makeResourceUrl(u, base, sid)}")` : m;
  });
  return withUrls.replace(/(@import\s+)(["'])([^"']+)\2/gi, (m, prefix, quote, value) => {
    const u = resolveResource(value.trim(), base);
    return u ? `${prefix}"${makeResourceUrl(u, base, sid)}"` : m;
  });
}
function rewriteModuleSpecifiers(source, base, sid) {
  if (!/\b(?:import|export)\b/.test(source)) return source;
  let imports, sourceOrigin;
  try { [imports] = parseModuleImports(source); sourceOrigin = new URL(base).origin; } catch { return source; }
  const chunks = [];
  let cursor = 0;
  for (const entry of imports) {
    const { type, specifier } = entry;
    // Bare import-map keys and computed dynamic imports are not URLs we can resolve here.
    if (!specifier || !/^(?:https?:\/\/|\/|\.{1,2}\/)/i.test(specifier)) continue;
    const target = resolveResource(specifier, base);
    if (!target) continue;
    // Same-origin modules served through an escaped (path-form) URL keep
    // their specifier untouched: rewriting them to /api/resource?url=... makes
    // import.meta.url point at the proxy route, so `new URL("./chunk.js",
    // import.meta.url)` resolves to /api/chunk.js and 404s (chatgpt.com's
    // dynamic chunks). Path-form URLs already resolve through the fallback.
    const baseIsProxyUrl = /\/api\/(?:view|resource|download)(?:[?#]|$)/i.test(String(base || ""));
    try { if (!baseIsProxyUrl && new URL(target).origin === sourceOrigin) continue; } catch {}
    const dynamic = type === "dynamic";
    if (dynamic && entry.glob) continue;
    const start = dynamic ? entry.start : entry.start - 1;
    const end = dynamic ? entry.end : entry.end + 1;
    const quote = source[start];
    if (start < cursor || !["'", '"', "`"].includes(quote) || source[end - 1] !== quote) continue;
    // Browsers key ESM instances by URL. Sibling importers on the same site
    // must generate the same URL for shared modules (e.g. React singletons).
    // Use an origin-only referrer without changing the session or target.
    chunks.push(source.slice(cursor, start), JSON.stringify(makeResourceUrl(target, sourceOrigin, sid)));
    cursor = end;
  }
  if (!cursor) return source;
  chunks.push(source.slice(cursor));
  return chunks.join("");
}
function rewriteJsText(text, base, sid = "") {
  let out = rewriteModuleSpecifiers(String(text || ""), base, sid);
  // Neutralise service-worker registration inside proxied JS. The replacement
  // must stay valid in *expression* position (e.g. `await navigator
  // .serviceWorker.register(...)` in MSN/casual-games bundles) — a bare
  // `x = fn;` statement there is a SyntaxError ("Invalid left-hand side in
  // assignment"), so wrap the reassignment in parens and call it instead.
  out = out.replace(/navigator\.serviceWorker\.register\s*\(/g, '(navigator.serviceWorker.register=function(){return Promise.reject(new Error("Service workers are not available in Veyra proxy mode."))})(');
  out = out.replace(/(["'`])(https?:\/\/[^"'`\s]+)\1/g, (m, quote, value) => {
    const u = resolveResource(value, base);
    try {
      if (!u) return m;
      const target = new URL(u), source = new URL(base);
      // Origin and directory literals can be URL bases, not resource
      // requests. Browserling appends a stylesheet filename to its CSS
      // directory at runtime; pre-rewriting the base appends the filename
      // to the proxy's query instead. Let the runtime proxy the final URL.
      if (target.pathname.endsWith("/") && !target.search && !target.hash) return m;
      // GeoFS keeps terrain, imagery, weather, and multiplayer APIs on
      // separate geo-fs.com subdomains. Image/Cesium loaders do not pass
      // through fetch/XHR, so keep these URLs same-origin in the bundle.
      const geoFsFamily = /(^|\.)geo-fs\.com$/i;
      if (target.origin === source.origin || (geoFsFamily.test(source.hostname) && geoFsFamily.test(target.hostname))) {
        // EXCEPTION: URLs that Cesium's Resource will use as a *base* for
        // tile templates. When the template has a query string (like the
        // terrain template "{z}/{x}/{y}.terrain?v={version}"), Cesium's
        // getDerivedResource REPLACES the whole query — dropping the proxy's
        // url/from/sid parameters and producing 404s at
        // /api/resource/<z>/<x>/<y>.terrain. Keep these absolute and let
        // the runtime fetch/XHR patch wrap each tile request instead.
        const idx = out.indexOf(m);
        const before = out.slice(Math.max(0, idx - 120), idx);
        if (/\bgeofs\.(?:srtmServer|dataServer|blackMarbleServer|landuseServer|buildingServer|treeServer|objectServer|aircraftServer|runwayServer)\s*=\s*$/.test(before)) {
          return m;
        }
        return `${quote}${makeResourceUrl(u, base, sid)}${quote}`;
      }
    } catch {}
    return m;
  });
  return out;
}
// Workers created through the proxy load their script from a proxy URL
// (/api/resource or an escaped path), so every URL the worker resolves
// itself — importScripts("lib/x.js"), emscripten's scriptDirectory +
// "module.wasm", location.origin + path — anchors onto the proxy origin
// instead of the real site and 404s (PolyTrack's physics WASM never loads
// and the game stays on its loading screen). Prepend a tiny prelude that
// re-anchors worker network calls onto the worker's virtual base URL.
// It is prepended AFTER rewriteJsText so the JS rewriter cannot mangle the
// prelude's own URL strings.
function workerScopePrelude(base, sid = "") {
  if (!/^https?:\/\//i.test(String(base || ""))) return "";
  const workerSid = String(sid || "");
  return `
;/* Veyra worker scope: re-anchor worker-resolved URLs onto the real site */
;(function(){
  try{
    var VB=${JSON.stringify(String(base))};
    var VSID=${JSON.stringify(workerSid)};
    var O=self.location.origin;
    var RD="";try{RD=new URL("./",self.location.href).href}catch(e){}
    var VD="";try{VD=new URL("./",VB).href}catch(e){}
    var API_RE=/^\\/api\\/(?:view|resource|download|form-get|open|crawl|search|suggest|browser|debug|session|sessions|config|vpn|extensions|status|health)(?:[\\/?#]|$)/;
    function P(abs){return O+"/api/resource?url="+encodeURIComponent(abs.href)+"&from="+encodeURIComponent(VB)+(VSID?"&sid="+encodeURIComponent(VSID):"")}
    // Site code that derives API hosts from location.hostname (Roblox's
    // RealTime gateway: hostname minus "www." prefixed with "apis.") builds
    // <sub>.<proxy-host> URLs inside the worker too — proxy them straight
    // through and they 502 on the proxy host. Remap the proxy-host suffix
    // back onto the virtual site's host before proxying, mirroring
    // fixDerivedHost in the page runtime.
    var PH="";try{PH=self.location.hostname}catch(e){}
    function DH(abs){
      try{
        if(!PH||abs.hostname===PH||!abs.hostname.endsWith("."+PH))return abs;
        var sub=abs.hostname.slice(0,abs.hostname.length-PH.length-1);
        if(!sub)return abs;
        var vh="";try{vh=new URL(VB).hostname}catch(e){}
        if(!vh||vh===PH)return abs;
        var base=vh.replace(/^www\\./i,"");
        if(!base)return abs;
        return new URL(abs.protocol+"//"+sub+"."+base+abs.pathname+abs.search+abs.hash);
      }catch(e){return abs}
    }
    function fix(u){
      try{
        var s=String(u);
        var abs=new URL(s,VB);
        if(abs.origin===O){
          if(API_RE.test(abs.pathname))return s;
          if(RD&&s.indexOf(RD)===0&&VD){try{abs=new URL(VD+s.slice(RD.length))}catch(e){}}
        }
        abs=DH(abs);
        if(/^https?:$/.test(abs.protocol)&&abs.origin!==O)return P(abs);
      }catch(e){}
      return u;
    }
    if(typeof importScripts==="function"){
      var IS=importScripts;
      self.importScripts=function(){
        var a=[];for(var i=0;i<arguments.length;i++)a.push(fix(arguments[i]));
        return IS.apply(null,a);
      };
    }
    if(typeof fetch==="function"){
      var NF=fetch.bind(self);
      self.fetch=function(u,o){
        try{
          if(u&&typeof u==="object"&&typeof u.url==="string"){
            var f=fix(u.url);
            if(f!==u.url&&typeof Request!=="undefined")return NF(new Request(f,u),o);
          }else{
            var f2=fix(String(u));
            if(f2!==String(u))return NF(f2,o);
          }
        }catch(e){}
        return NF(u,o);
      };
    }
    if(typeof XMLHttpRequest!=="undefined"&&XMLHttpRequest.prototype&&XMLHttpRequest.prototype.open){
      var XO=XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open=function(m,u){
        try{arguments[1]=fix(String(u))}catch(e){}
        return XO.apply(this,arguments);
      };
    }
  }catch(e){}
})();
`;
}
function rewriteSrcset(raw, base, sid = "") {
  return String(raw || "").split(",").map(candidate => {
    const parts = candidate.trim().split(/\s+/);
    if (!parts[0]) return candidate;
    const u = resolveResource(parts[0], base);
    if (u) parts[0] = makeResourceUrl(u, base, sid);
    return parts.join(" ");
  }).join(", ");
}
function injectRuntime(html, original, sid = "", watchPlayer = null) {
  const code = `<script data-veyra-runtime>(function(){
  const CANONICAL=${JSON.stringify(original)};
  const SESSION_ID=${JSON.stringify(sid)};
  const watchPlayer=${JSON.stringify(watchPlayer)};
  const directElements=new WeakSet();
  let watchNavigate=null;
  const watchMarker=u=>watchPlayer&&u.pathname==='/watch'&&u.searchParams.get('v')===watchPlayer.videoId&&u.hostname===new URL(CANONICAL).hostname?'&__veyra_youtube_inline=1':'';
  const API_ORIGIN=${JSON.stringify(process.env.PUBLIC_API_ORIGIN || "")};
  const ESCAPED_DOCUMENT=location.pathname!=='/api/view';
  const POPUP_FRAME=window.parent!==window&&/[?&]veyra_popup=1(?:&|$)/.test(String(location.search||''));
  let virtualUrl=CANONICAL;
  // The browser does not send its fragment with the document request.
  try{if(location.hash){const u=new URL(virtualUrl);u.hash=location.hash;virtualUrl=u.href}}catch{}
  window.__VEYRA_PAGE_URL__=virtualUrl;
  window.__VEYRA_PROXY__=true;
  // The site origin this frame stands for. Every proxied frame shares Veyra's
  // origin, so a message posted between them arrives carrying Veyra's origin;
  // a consent manager, payment SDK or ad frame that checks event.origin
  // against the site it belongs to drops the handshake and leaves its buttons
  // doing nothing while its overlay swallows every click. Publishing the
  // virtual origin here lets the receiver name the sender correctly.
  window.__VEYRA_ORIGIN__=(function(){try{return new URL(virtualUrl).origin}catch{return location.origin}})();
  function unwrap(v){
    let raw=String(v||'');
    for(let i=0;i<3;i++){
      try{
        const u=new URL(raw,location.origin);
        if((u.pathname==='/api/view'||u.pathname==='/api/resource'||u.pathname==='/api/download')){
          const embedded=u.searchParams.get('url')||u.searchParams.get('target')||u.searchParams.get('u');
          if(embedded){raw=embedded;continue;}
          return '';
        }
      }catch{}
      try{const decoded=decodeURIComponent(raw);if(decoded!==raw&&/^https?:[/][/]/i.test(decoded)){raw=decoded;continue;}}catch{}
      break;
    }
    return raw;
  }
  function ownOrigin(o){return o===location.origin||(!!API_ORIGIN&&o===API_ORIGIN)}
  // Escaped-path URLs carry Veyra's routing params (__veyra_url/__veyra_sid)
  // in the query. Site code copies its own query string when it builds
  // links, so the params would spread into every navigation and the
  // reported virtual URL. Strip them wherever a URL becomes virtual.
  function cleanVeyraParams(u){try{
    if(u&&u.search&&(u.searchParams.has('__veyra_url')||u.searchParams.has('__veyra_sid')||u.searchParams.has('__veyra_youtube_inline'))){
      u.search=u.search.slice(1).split('&').filter(value=>{
        try{return !/^__veyra_(url|sid|youtube_inline)$/.test(decodeURIComponent(value.split('=')[0]))}catch{return true}
      }).join('&');
    }
  }catch{}return u}
  const VEYRA_ROUTES=/^[/]api[/](view|resource|download|form-get|open|crawl|search|suggest|browser|debug|session|vpn|status|health)([/?#]|$)/;
  function fixOwn(u){try{if(!ownOrigin(u.origin))return u;
    if(!/^[/]api[/]/.test(u.pathname))return cleanVeyraParams(new URL(u.pathname+u.search+u.hash,virtualUrl));
    // location.pathname is "/api/view" on a proxied page, so app code that builds
    // URLs from it yields "/api/view/<rest>"; map that onto the real page path.
    const vp=new URL(virtualUrl);
    if(/^[/]api[/]view[/]/.test(u.pathname))return cleanVeyraParams(new URL(vp.pathname.replace(/[/]$/,'')+u.pathname.slice(9)+u.search+u.hash,vp));
    // In path-shaped documents /api/... is the site's actual root path
    // (e.g. Boxity's /api/identity/principal). Only query-form documents
    // can pick up the proxy's /api/ directory when resolving a relative URL.
    if(!VEYRA_ROUTES.test(u.pathname))return cleanVeyraParams(new URL((ESCAPED_DOCUMENT?u.pathname:u.pathname.slice(4))+u.search+u.hash,virtualUrl));
  }catch{}return u}
  // Read a Request's real URL via the native getter: some apps (YouTube) hand fetch()
  // a data: Request with a spoofed own 'url' getter to replay a cached response.
  const reqUrlGet=(()=>{try{return Object.getOwnPropertyDescriptor(Request.prototype,'url').get}catch{return null}})();
  function realUrl(v){if(v==null)return '';if(typeof v==='string')return v;try{if(reqUrlGet&&typeof Request!=='undefined'&&v instanceof Request)return reqUrlGet.call(v)}catch{}if(typeof v.url==='string')return v.url;if(typeof v.href==='string')return v.href;return String(v)}
  // Site code that derives API hosts from location.hostname (e.g. Roblox's
  // RealTime gateway builder takes location.hostname, strips "www.", and
  // prefixes "apis.") produces <sub>.<proxy-host> URLs that point at the
  // proxy origin instead of the site — on a public proxy host those DNS names
  // don't exist and every request 502s (locally "localhost" is often
  // special-cased by the site itself, hiding the bug). Remap the proxy-host
  // suffix back onto the virtual site's host so the URL describes the
  // site's own subdomain and the fetch/XHR wrappers proxy it normally.
  function fixDerivedHost(u){
    try{
      const ph=location.hostname;
      if(!ph||u.hostname===ph||!u.hostname.endsWith('.'+ph))return u;
      const sub=u.hostname.slice(0,u.hostname.length-ph.length-1);
      if(!sub)return u;
      const vh=new URL(virtualUrl).hostname;
      if(!vh||vh===ph)return u;
      const base=vh.replace(/^www\\./i,'');
      if(!base||base===vh&&/^www\\./i.test(vh))return u;
      return new URL(u.protocol+'//'+sub+'.'+base+u.pathname+u.search+u.hash);
    }catch{return u}
  }
  function toVirtual(raw){if(/^[?#]/.test(raw))return cleanVeyraParams(new URL(raw,virtualUrl));const u=new URL(raw,location.href);return cleanVeyraParams(fixDerivedHost(ownOrigin(u.origin)?fixOwn(u):u))}
  function resolve(v){try{const raw=unwrap(realUrl(v));return (raw===''?new URL(virtualUrl):toVirtual(raw)).href}catch{return String(v||'')}}
  function shouldProxy(v){try{const u=new URL(unwrap(v));return /^https?:$/.test(u.protocol)}catch{return false}}
  function proxy(kind,u){const prefix=API_ORIGIN || location.origin;const base=prefix+(kind==='view'?'/api/view?url=':'/api/resource?url=')+encodeURIComponent(u);const from=encodeURIComponent(new URL(virtualUrl).href);return kind==='view'?base+'&sid='+encodeURIComponent(SESSION_ID)+(POPUP_FRAME?'&veyra_popup=1':'')+(watchPlayer?watchMarker(new URL(u,virtualUrl)):''):base+'&from='+from+'&sid='+encodeURIComponent(SESSION_ID)}
  function topPost(msg){try{window.top.postMessage(msg,'*')}catch{}}
  // "The page" is the document the app displays, not the browser's top window:
  // in the app this document always sits in the tab's frame, whose parent is
  // the Veyra app on another origin. Comparing with window.top made every page
  // look like a nested frame, so no page ever reported its consent wall and
  // pressing Consent did nothing. A nested proxied frame (an iframe of this
  // page, served by us) is same-origin, so it can read the marker its parent
  // carries and know it is not the page.
  function isPageDocument(){
    if(window===window.top)return true;
    try{if(window.parent&&window.parent.__VEYRA_PROXY__)return false}catch(err){return true}
    return true;
  }
  // ── pressing this page on the visitor's computer ──
  // A relay-rendered document can be read here but not driven: a consent wall
  // or a sign-up form belongs to the tab on the visitor's computer, so a click
  // in this copy changes nothing there. When the app arms this frame, the next
  // click is reported with what was typed into the page, and the relay presses
  // the same element in its own tab. A button that used to do nothing now does
  // what it does on that computer, from that computer's address.
  (function(){
    var armed=false;
    // A consent wall arms the page for one press, but only for a press on the
    // wall itself: every other click belongs to the visitor's page and must
    // keep working as it always did.
    var armedConsent=false;
    function selectorFor(el){
      if(!el||el.nodeType!==1)return '';
      try{
        if(el.id&&/^[A-Za-z][-\\w]*$/.test(el.id))return '#'+el.id;
        var parts=[],node=el;
        while(node&&node.nodeType===1&&parts.length<6){
          if(node.id&&/^[A-Za-z][-\\w]*$/.test(node.id)){parts.unshift('#'+node.id);break}
          var name=String(node.nodeName||'').toLowerCase(),index=1,sib=node;
          while((sib=sib.previousElementSibling)){if(sib.nodeName===node.nodeName)index++}
          parts.unshift(name+':nth-of-type('+index+')');
          node=node.parentElement;
        }
        var out=parts.join('>');
        return out&&document.querySelector(out)===el?out:'';
      }catch(e){return ''}
    }
    function fieldsHere(){
      var out=[];
      try{
        var list=document.querySelectorAll('input,textarea,select');
        for(var i=0;i<list.length&&out.length<40;i++){
          var el=list[i],type=String(el.type||'').toLowerCase();
          if(type==='hidden'||type==='submit'||type==='button'||type==='file'||type==='password'&&!el.value)continue;
          var value=type==='checkbox'||type==='radio'?(el.checked?'on':''):String(el.value==null?'':el.value);
          if(value==='')continue;
          out.push({selector:selectorFor(el),value:String(value).slice(0,2000),index:i,order:i});
        }
      }catch(e){}
      return out;
    }
    function labelOf(el){
      try{return String((el&&(el.innerText||el.value||el.getAttribute&&(el.getAttribute('aria-label')||el.getAttribute('title')))||'')).replace(/\\s+/g,' ').trim().slice(0,120)}catch(e){return ''}
    }
    // A consent wall or a sign-up form is often not in the document at all: it
    // is a frame of its own, sometimes a frame the site cannot reach across
    // origins. A point in frame coordinates would land on the wrong thing in
    // the tab on the visitor's computer, so the point is lifted into the top
    // page's own coordinates, the space every copy of this page shares.
    function pointInPage(x,y){
      var px=x,py=y,w=window;
      for(var guard=0;guard<20;guard++){
        var fe=null;
        try{fe=w.frameElement}catch(err){fe=null}
        if(!fe||w===window.top)break;
        var r=fe.getBoundingClientRect();
        px+=r.left;py+=r.top;
        w=w.parent;
      }
      var width=0,height=0;
      try{width=w.innerWidth||0;height=w.innerHeight||0}catch(err){}
      return {x:Math.round(px),y:Math.round(py),viewport:{width:width,height:height}};
    }
    // Is this the page itself, or a frame inside it? A selector built in a
    // consent frame (Funding Choices, a Turnstile container) describes that
    // frame's own document, and replaying it against the tab's top document
    // matches something unrelated — or nothing at all. The lifted point already
    // says where the button is in the page, so only the top document may
    // contribute a selector or a field list.
    //
    // "The page" is the document the app displays, not the browser's top
    // window: in the app this document always sits in the tab's frame, whose
    // parent is the Veyra app on another origin. Comparing with window.top made
    // every page look like a nested frame, so no page ever reported its consent
    // wall and pressing Consent did nothing. A nested proxied frame (an iframe
    // of this page, served by us) is same-origin, so it can read the marker its
    // parent carries and know it is not the page.
    function inTopDocument(){return isPageDocument()}
    function onArmedClick(e){
      if(!armed)return;
      if(e.button&&e.button!==0)return;
      // The dialog's own buttons live in the CMP's frame, whose document has
      // no wrapper to match against: there, every press is the wall's press.
      // In the page's document only a press on the wall itself is taken.
      if(armedConsent){
        var nested=false;
        try{nested=!inTopDocument()&&/fundingchoices|consentmanager|onetrust|didomi|sourcepoint|usercentrics|quantcast|cookielaw|cmpbox/i.test(String(location.hostname||'')+String(location.pathname||''))}catch(err){nested=false}
        if(!nested&&window.__VEYRA_CONSENT_SELECTOR){
          var onWall=false;
          try{onWall=!!(e.target&&e.target.closest&&e.target.closest(window.__VEYRA_CONSENT_SELECTOR))}catch(err){onWall=false}
          if(!onWall)return;
        }
      }
      armed=false;
      try{document.documentElement.style.cursor=''}catch(err){}
      try{e.preventDefault();e.stopPropagation();e.stopImmediatePropagation()}catch(err){}
      try{
        var where=pointInPage(Number(e.clientX)||0,Number(e.clientY)||0);
        var here=inTopDocument();
        topPost({
          type:'veyra:relay-act',url:CANONICAL,sessionId:SESSION_ID,
          x:where.x,y:where.y,viewport:where.viewport,
          selector:here?selectorFor(e.target):'',label:labelOf(e.target),
          fields:here?fieldsHere():[]
        });
      }catch(err){}
    }
    window.addEventListener('message',function(e){
      var d=e.data;if(!d||typeof d!=='object')return;
      if(d.type!=='veyra:relay-act-mode')return;
      armed=!!d.on;
      armedConsent=!!d.consent;
      try{document.documentElement.style.cursor=armed?'crosshair':''}catch(err){}
      // A consent dialog in its own frame only reports a press if that frame is
      // armed too, and the app can only reach the top frame of this page.
      var kids=[];try{kids=Array.prototype.slice.call(window.frames)}catch(err){kids=[]}
      for(var k=0;k<kids.length;k++){try{kids[k].postMessage(d,'*')}catch(err){}}
      try{topPost({type:'veyra:relay-act-armed',url:CANONICAL,on:armed,sessionId:SESSION_ID})}catch(err){}
    },true);
    // Capture phase: the page's own handler must not fire, because the press is
    // not happening in this document at all.
    document.addEventListener('click',onArmedClick,true);
  })();
  // Interactive security checks (Cloudflare Turnstile and other "prove you are
  // human" walls) are rendered by the site itself inside this frame. Report
  // them to the app so it can label the check clearly instead of leaving the
  // user watching a spinner, and flag a check that never resolves so the app
  // can offer a real-browser handoff.
  (function(){
    var announced='',done=false;
    function challengeKind(){
      try{
        // A normal Cloudflare-fronted site also carries the challenge-platform
        // script and may embed a Turnstile widget of its own, so only an
        // interstitial counts: the "Just a moment" title, the challenge stage,
        // or Cloudflare's own failure copy on the challenge page.
        var title=String(document.title||'');
        var widget=!!document.querySelector('.cf-turnstile,iframe[src*="challenges.cloudflare.com"]');
        if(/just a moment|attention required|checking your browser|verifying you are human|security verification|ddos-guard/i.test(title))return widget?'turnstile':'cloudflare';
        if(document.querySelector('#challenge-stage,#cf-challenge-running,.cf-browser-verification'))return 'cloudflare';
        var text=String((document.body&&document.body.innerText)||'').slice(0,600);
        if(/unable to connect to the website/i.test(text))return 'unreachable';
        // Sites that answer with their own refusal page (Reddit's "You've been
        // blocked by network security", bare 403s) used to paint an empty frame
        // with no explanation at all.
        if(/you'?ve been blocked by network security|blocked by network security|access denied|request blocked|you have been blocked|403 forbidden/i.test(text))return 'blocked';
        if(document.querySelector('script[src*="challenge-platform"]')&&/performing security verification|verify you are human|checking your browser/i.test(text))return 'cloudflare';
      }catch(e){}
      return '';
    }
    function announce(kind,extra){
      try{topPost({type:'veyra:challenge-page',url:CANONICAL,kind:kind||'cloudflare',interactive:kind==='turnstile',sessionId:SESSION_ID,...(extra||{})})}catch(e){}
    }
    function check(){
      if(done)return;
      var kind=challengeKind();
      if(!kind){if(announced){announced='';done=true}return}
      if(kind!==announced){announced=kind;announce(kind,{})}
    }
    function start(){
      check();
      var ticks=0;
      var iv=setInterval(function(){
        check();
        if(done||++ticks>=12){
          clearInterval(iv);
          if(!done&&announced){
            var widget=!!document.querySelector('iframe[src*="challenges.cloudflare.com"],iframe[src*="turnstile"],.cf-turnstile iframe');
            announce(announced,{stalled:true,widgetMissing:!widget});
          }
        }
      },1500);
    }
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});
    else start();
  })();
  // A consent wall is not a broken page: the dialog is drawn, the button is
  // there, and pressing it does nothing at all. That happens because the page
  // on screen came back from a relay's browser as a finished document — the
  // dialog is a picture of a form whose script lives in that other browser, and
  // one frame further in (Google's funding choices, OneTrust, Didomi,
  // consentmanager) nothing here can hear the press. The app cannot fix that by
  // itself, so the page says it is there and the app offers to let this
  // computer press it: the press happens in the browser that owns the dialog,
  // the cookie lands in that browser's jar, and the reloaded page is gone.
  (function(){
    var CONSENT_SELECTORS=[
      'iframe[src*="fundingchoicesmessages"]','#googlefcPresent','.fc-consent-root','.fc-dialog-container',
      '#onetrust-banner-sdk','#onetrust-consent-sdk','.qc-cmp2-container','#cmpbox','.cmp-container',
      '#didomi-host','[id^="sp_message_container"]','#usercentrics-root','.cc-window','#cookiebanner',
      '[class*="consent-banner"]','[id*="cookie-consent"]'
    ].join(',');
    try{window.__VEYRA_CONSENT_SELECTOR=CONSENT_SELECTORS}catch(e){}
    var announced='',tries=0;
    function wall(){
      // Only the page's own document can see the whole picture: a dialog in its
      // own frame is found through the frame the page embeds.
      if(!isPageDocument())return '';
      try{
        var el=document.querySelector(CONSENT_SELECTORS);
        if(!el)return '';
        var box=null;try{box=el.getBoundingClientRect()}catch(e){}
        if(!box||box.width<2||box.height<2)return '';
        // Which family it is, so the app can say something true about it.
        var src=String(el.getAttribute&&el.getAttribute('src')||'')+' '+String(el.id||'')+' '+String(el.className||'');
        if(/fundingchoices|googlefc/i.test(src))return 'google-funding-choices';
        if(/onetrust/i.test(src))return 'onetrust';
        if(/didomi/i.test(src))return 'didomi';
        if(/cmpbox|consentmanager/i.test(src))return 'consentmanager';
        if(/usercentrics/i.test(src))return 'usercentrics';
        if(/qc-cmp/i.test(src))return 'quantcast';
        if(/sp_message|sourcepoint/i.test(src))return 'sourcepoint';
        return 'consent';
      }catch(e){return ''}
    }
    function check(){
      var kind=wall();
      if(!kind||kind===announced)return;
      announced=kind;
      topPost({type:'veyra:consent-wall',kind:kind,url:CANONICAL,sessionId:SESSION_ID,inFrame:!inTopDocument()});
    }
    function inTopDocument(){try{return isPageDocument()}catch(e){return false}}
    function start(){
      check();
      var iv=setInterval(function(){check();if(announced||++tries>=10)clearInterval(iv)},1200);
      try{if(window.MutationObserver)new MutationObserver(check).observe(document.documentElement,{childList:true,subtree:true})}catch(e){}
    }
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
  })();
  // Tell the app the DOM is parsed so it can drop its loading screen without
  // waiting for the load event (all images, video and trackers).
  (function(){var sent=false;function ready(){if(sent)return;sent=true;topPost({type:'veyra:dom-ready',sessionId:SESSION_ID,pageUrl:virtualUrl})}
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready,{once:true});else ready();})();
  function emit(source,url,extra){if(!url)return;topPost({type:'veyra:navigate',url,source,sessionId:SESSION_ID,...extra})}
  let netSeq=0;
  function hdrObj(h){const o={};try{if(!h)return o;if(typeof h.forEach==='function'&&!Array.isArray(h)){h.forEach((v,k)=>{o[k]=String(v).slice(0,2000)});return o}if(Array.isArray(h)){for(const [k,v] of h)o[String(k).toLowerCase()]=String(v).slice(0,2000);return o}for(const k of Object.keys(h))o[k.toLowerCase()]=String(h[k]).slice(0,2000)}catch{}return o}
  function xhrHeaders(x){const o={};try{for(const line of String(x.getAllResponseHeaders()||'').split(/\\r?\\n/)){const i=line.indexOf(':');if(i>0)o[line.slice(0,i).trim().toLowerCase()]=line.slice(i+1).trim().slice(0,2000)}}catch{}return o}
  // A blocked *asset* (the site's bot protection answering a proxied file with
  // its block page) leaves the page silently half-loaded. Report it once per
  // page so the app can explain the refusal instead of showing a dead spinner.
  var blockedResourceSeen={};
  function reportBlockedResource(headers){try{var flag=String((headers&&headers['x-veyra-challenge'])||'');if(flag!=='resource-blocked')return;if(blockedResourceSeen[CANONICAL])return;blockedResourceSeen[CANONICAL]=1;topPost({type:'veyra:challenge-page',url:CANONICAL,kind:'blocked',resource:true,sessionId:SESSION_ID})}catch(e){}}
  function net(method,url,status,ms,ok,resp,extra){const id=SESSION_ID.slice(0,6)+'-'+(++netSeq);let responseHeaders={},size=0,mime='';try{if(resp&&typeof resp.getAllResponseHeaders==='function'){responseHeaders=xhrHeaders(resp);try{size=resp.responseType===''||resp.responseType==='text'?String(resp.responseText||'').length:(resp.response&&resp.response.byteLength)||0}catch{}}else if(resp&&resp.headers){responseHeaders=hdrObj(resp.headers)}mime=responseHeaders['x-veyra-content-type']||responseHeaders['content-type']||'';if(!size)size=Number(responseHeaders['content-length']||0)||0;const b=window.__veyraDevtools;if(b&&b.captureBodies&&resp&&resp.headers&&typeof resp.clone==='function')b.recordBody(id,resp);if(b&&b.captureBodies&&resp&&typeof resp.getAllResponseHeaders==='function'){try{const t=resp.responseType===''||resp.responseType==='text'?String(resp.responseText||''):null;if(t!=null)b.recordBody(id,{headers:{get:k=>responseHeaders[String(k).toLowerCase()]||''},clone:()=>({text:()=>Promise.resolve(t)})})}catch{}}}catch{}
    reportBlockedResource(responseHeaders);
    topPost({type:'veyra:browser-network',id,sessionId:SESSION_ID,pageUrl:virtualUrl,method:String(method||'GET').toUpperCase(),url:String(url||''),status:status||0,duration:Math.round(ms||0),ok:!!ok,startedAt:Date.now()-Math.round(ms||0),mime,size,responseHeaders,blocked:responseHeaders['x-veyra-blocked']||'',...(extra||{})})}
  function canonicalizeMaybeProxy(href){try{const raw=unwrap(href);if(!raw)return null;const u=toVirtual(raw);if(!/^https?:$/.test(u.protocol))return null;return u.href}catch{return null}}
  const HP=(typeof History!=='undefined'&&History.prototype)||null;
  const nativeReplaceState=HP?HP.replaceState:history.replaceState;
  function escapedHistoryUrl(next){
    const u=new URL(next);
    if(/^[/]api[/]/.test(u.pathname))return proxy('view',next);
    const markers=SESSION_ID?(u.search?'&':'?')+'__veyra_url='+encodeURIComponent(u.href)+'&__veyra_sid='+encodeURIComponent(SESSION_ID)+(POPUP_FRAME?'&veyra_popup=1':'')+watchMarker(u):'';
    return location.origin+u.pathname+u.search+markers+u.hash;
  }
  function keepEscapedContext(next){
    try{
      if(!SESSION_ID||/^[/]api[/]/.test(location.pathname))return;
      const shown=escapedHistoryUrl(next);
      if(location.href!==shown)nativeReplaceState.call(history,history.state,'',shown);
    }catch{}
  }
  // An upstream redirect or a native relative navigation can change the
  // target. Anchor the current document before the site's scripts reload it.
  keepEscapedContext(virtualUrl);
  function rootProxiedFrame(){try{return window.parent===window||!window.parent.__VEYRA_PROXY__}catch{return true}}
  // The main proxied page is embedded in the Veyra app, but its parent is
  // cross-origin (the app lives on another origin), so rootProxiedFrame()
  // alone cannot tell it apart from a page opened directly at a proxy URL —
  // every popup guard silently turned off and window.open()/target=_blank
  // escaped into raw browser tabs at path-based proxy URLs. The app answers
  // an embed ping; once acked, popups route through the app as new Veyra
  // tabs and element inspection works on the main frame too.
  var appEmbedded=false,appLinkClick=false;
  try{addEventListener('message',function(ev){try{if(ev.source===window.top&&ev.data&&ev.data.type==='veyra:embed-ack'){appEmbedded=true;if(ev.data.linkClick)appLinkClick=true}}catch{}});topPost({type:'veyra:embed-ping',sessionId:SESSION_ID})}catch{}
  // ----- Popup relay: OAuth popups open as proxied Veyra tabs -----
  // A site's window.open() (Google/Microsoft/Apple sign-in, "continue with
  // …" OAuth popups) must not escape to a raw browser tab, and the popup
  // flow needs opener semantics: the popup posts its OAuth response to
  // window.opener, the opener polls .closed, and either side may reply via
  // event.source. The app opens the popup as a proxied Veyra tab and
  // relays every postMessage between the two frames; each side receives a
  // synthetic MessageEvent whose origin is the OTHER side's virtual (real)
  // origin, so the site's own origin checks keep passing. Everything runs
  // in this session's cookie jar — no cross-session cookies anywhere.
  var POPUP_SEQ=0;
  var POPUP_DOCUMENT=Math.random().toString(36).slice(2);
  var POPUP_HANDLES=Object.create(null);
  // The relay is not subject to the browser's native popup blocker. Spend
  // one trusted activation on a popup, and only during its input dispatch.
  let popupGesture=null;
  function rememberPopupGesture(ev){
    if(!ev.isTrusted||navigator.userActivation?.isActive===false)return;
    popupGesture={event:ev,used:false};
  }
  window.addEventListener('click',rememberPopupGesture,true);
  window.addEventListener('auxclick',rememberPopupGesture,true);
  function claimPopupGesture(){
    if(!popupGesture||popupGesture.used||popupGesture.event.eventPhase===0)return false;
    popupGesture.used=true;return true;
  }
  function blankPopupUrl(raw){return !raw||/^about:blank(?:[?#].*)?$/i.test(raw)}
  function popupReplyShim(dir,popupId){
    return {closed:false,focus:function(){},length:0,opener:null,
      postMessage:function(data,origin){
        if(dir==='to-opener')topPost({type:'veyra:popup-to-opener',data:data,targetOrigin:origin,sessionId:SESSION_ID,virtualUrl:virtualUrl});
        else topPost({type:'veyra:popup-message',popupId:popupId,data:data,targetOrigin:origin,sessionId:SESSION_ID,virtualUrl:virtualUrl});
      }};
  }
  function popupDispatchRelay(d){
    try{
      if(d==null||typeof d!=='object')return;
      // d.from says which side sent the original message ('opener' or
      // 'popup'); the synthetic event's source shim must reply to that
      // side — the opposite direction.
      var src=null;
      if(d.from==='opener')src=popupReplyShim('to-opener','');
      else if(d.from==='popup')src=popupReplyShim('to-popup',d.popupId||'');
      var ev=null;
      try{ev=new MessageEvent('message',{data:d.data,origin:String(d.origin||API_ORIGIN||location.origin),lastEventId:'',ports:[]})}catch(e){return}
      // The constructor rejects a plain object as the source (it wants a
      // WindowProxy/MessagePort), so shadow the accessor with an own
      // property pointing at the relay reply shim.
      try{if(src)Object.defineProperty(ev,'source',{value:src,configurable:true})}catch(e){}
      window.dispatchEvent(ev);
    }catch(e){}
  }
  try{addEventListener('message',function(ev){
    try{
      if(ev.source!==window.parent)return;
      var d=ev.data;
      if(!d||typeof d!=='object'||typeof d.type!=='string')return;
      if(d.type==='veyra:popup-role'){
        try{if(!window.opener)window.opener=popupReplyShim('to-opener','')}catch(e){}
        try{window.close=function(){topPost({type:'veyra:popup-self-close',sessionId:SESSION_ID})}}catch(e){}
        return;
      }
      if(d.type==='veyra:relay-message'){popupDispatchRelay(d);return}
      if(d.type==='veyra:popup-closed'&&d.popupId&&POPUP_HANDLES[d.popupId]){try{POPUP_HANDLES[d.popupId].closed=true;delete POPUP_HANDLES[d.popupId]}catch(e){}return}
    }catch(e){}
  })}catch(e){}
  // The app marks a popup tab's frame URL with veyra_popup=1 so the shim
  // installs synchronously at injection time — before any site script can
  // touch window.opener (no round-trip race on the first load).
  try{
    if(POPUP_FRAME){
      try{if(!window.opener)window.opener=popupReplyShim('to-opener','')}catch(e){}
      try{window.close=function(){topPost({type:'veyra:popup-self-close',sessionId:SESSION_ID})}}catch(e){}
    }
  }catch(e){}
  // Escape watchdog handshake: the app probes each loaded frame; only a frame
  // still running this runtime can answer. A frame that navigated off the
  // proxy to a real site (e.g. an X-Frame-Options blocked auth redirect)
  // stays silent, which lets the app recover the tab. The ack goes to
  // window.top via topPost — replying to ev.source can loop back into the
  // frame when the page's own SDKs wrap window.postMessage.
  try{addEventListener('message',function(ev){try{if(ev.data&&ev.data.type==='veyra:embed-probe'){topPost({type:'veyra:embed-probe-ack',sessionId:SESSION_ID})}}catch{}})}catch{}
  function remember(next){virtualUrl=next;window.__VEYRA_PAGE_URL__=next;if(watchNavigate)watchNavigate(next)}
  function proxyHistory(method,native){return function(state,title,url){
    const next=url==null?virtualUrl:resolve(url);
    // Preserve the real pathname for SPAs, but keep routing markers in every
    // iframe history entry. The app only sees the clean virtual URL.
    try{native.call(this||history,state,title,/^[/]api[/]/.test(location.pathname)?proxy('view',next):escapedHistoryUrl(next))}catch{return}
    remember(next);
    emit('history.'+method,next);return undefined;
  }}
  // Patch the prototype (not just the instance): apps such as YouTube call
  // History.prototype.pushState directly, which would otherwise move the frame
  // to a bare Veyra-origin URL and break relative paths and reloads.
  try{if(HP){const np=HP.pushState,nr=HP.replaceState;HP.pushState=proxyHistory('pushState',np);HP.replaceState=proxyHistory('replaceState',nr)}else{const np=history.pushState,nr=history.replaceState;history.pushState=proxyHistory('pushState',np);history.replaceState=proxyHistory('replaceState',nr)}}catch{}
  // Watchdog: if anything still escapes (pristine History from another realm),
  // map the escaped path back onto the real site and restore the proxied URL.
  // Escaped navigation (e.g. /en-gb/play/games/<slug>/cg-<id>) serves the page
  // at the same path as the original site so apps that parse location.pathname
  // (MSN Casual Games extracts the game ID from it) see the real path. The
  // previous version immediately rewrote the URL back to /api/view, which
  // re-broke those apps before their boot code could read the path. Now we
  // keep the escaped path as the visible URL and only remember the virtual
  // URL, so pathname stays the real site path for the lifetime of the page.
  function heal(){try{if(!/^[/]api[/]/.test(location.pathname)){const next=cleanVeyraParams(new URL(location.pathname+location.search+location.hash,virtualUrl)).href;keepEscapedContext(next);if(next!==virtualUrl){remember(next);emit('history.heal',next)}}}catch{}}
  try{setInterval(heal,300);addEventListener('popstate',()=>{try{const u=canonicalizeMaybeProxy(location.href);if(u&&u!==virtualUrl){remember(u);emit('history.popstate',u)}}catch{}})}catch{}
  try{
    const LP=Location&&Location.prototype;
    // OAuth/login redirects (location.assign/replace) must not render through
    // the proxy: the auth page's own scripts then navigate the frame to the
    // real site (e.g. MSN's authorize 404 page sets window.location to
    // https://www.msn.com/), which the app's iframe cannot show — the user
    // gets Chrome's "This content is blocked" error. Route sign-in redirects
    // through the app: it loads the site's sign-in page through the fast
    // proxy in the tab, so the user signs in inside Veyra — the session's
    // own cookie jar carries the signed-in state, no cross-session cookies.
    if(LP&&LP.assign){const nativeAssign=LP.assign;LP.assign=function(next){const u=canonicalizeMaybeProxy(next);if(u){if(!rootProxiedFrame()){emit('location.assign',u);return;}if(appEmbedded&&isSigninRedirect(u)){topPost({type:'veyra:signin',url:u,sessionId:SESSION_ID,pageUrl:virtualUrl});return;}return nativeAssign.call(this,proxy('view',u));}return nativeAssign.call(this,next)}}
    if(LP&&LP.replace){const nativeReplace=LP.replace;LP.replace=function(next){const u=canonicalizeMaybeProxy(next);if(u){if(!rootProxiedFrame()){emit('location.replace',u);return;}if(appEmbedded&&isSigninRedirect(u)){topPost({type:'veyra:signin',url:u,sessionId:SESSION_ID,pageUrl:virtualUrl});return;}return nativeReplace.call(this,proxy('view',u));}return nativeReplace.call(this,next)}}
    // Report the virtual (original) page URL from location: apps such as MSN
    // Casual Games parse location.pathname (/en-gb/play/games/<slug>/cg-<id>)
    // to extract the active game ID. On the proxied page the path is
    // /api/view, so the extraction returns nothing, the GameplayV2 data
    // fetch is skipped and the game iframe never receives a URL.
    // location's accessors are own properties of the window.location instance
    // (not Location.prototype) in Chromium, so define them there.
    try{
      const vp=()=>{try{return new URL(virtualUrl)}catch{return null}};
      const target=window.location;
      const defs={};
      for(const prop of ['pathname','search','hash','href','origin']){
        const d=Object.getOwnPropertyDescriptor(target,prop)||Object.getOwnPropertyDescriptor(LP,prop);
        if(d&&d.get){const nativeGet=d.get;
          defs[prop]={get:function(){
            try{const v=vp();
              if(v){
                if(prop==='pathname')return v.pathname;
                if(prop==='search')return v.search;
                if(prop==='hash')return v.hash;
                if(prop==='href')return v.href;
                if(prop==='origin')return v.origin;
              }
            }catch{}
            return nativeGet.call(this);
          },configurable:true};
        }
      }
      try{Object.defineProperties(target,defs)}catch{}
    }catch{}
  }catch{}
  try{navigator.serviceWorker&&navigator.serviceWorker.register&&(navigator.serviceWorker.register=function(){topPost({type:'veyra:browser-required',reason:'service-worker',sessionId:SESSION_ID,pageUrl:virtualUrl});return Promise.reject(new DOMException('This page requires browser service-worker support.','NotSupportedError'))})}catch{}
  try{if(typeof WebSocket==='function'){const NativeWebSocket=WebSocket;function relayWsBase(){try{const o=API_ORIGIN||location.origin;return o.replace(/^http:/i,'ws:').replace(/^https:/i,'wss:')}catch(e){return ''}}
    function ProxiedWebSocket(url,protocols){
      try{
        const target=resolve(url);
        if(/^wss?:/i.test(String(target))){
          // WebSocket relay: connect to the VeyraServer WS proxy with the session's
          // exit (and its cookie jar), so real-time sites (games, chat) work in fast
          // proxy mode. If the relay is unreachable the page still gets a real close.
          const relayBase=relayWsBase();
          if(relayBase){
            const qs='url='+encodeURIComponent(target)+'&sid='+encodeURIComponent(SESSION_ID)+(virtualUrl?'&from='+encodeURIComponent(virtualUrl):'');
            return protocols===undefined?new NativeWebSocket(relayBase+'/ws/relay?'+qs):new NativeWebSocket(relayBase+'/ws/relay?'+qs,protocols);
          }
        }
      }catch(e){}
      return protocols===undefined?new NativeWebSocket(url):new NativeWebSocket(url,protocols);
    }
    ProxiedWebSocket.prototype=NativeWebSocket.prototype;ProxiedWebSocket.CONNECTING=0;ProxiedWebSocket.OPEN=1;ProxiedWebSocket.CLOSING=2;ProxiedWebSocket.CLOSED=3;
    try{Object.defineProperty(ProxiedWebSocket,'name',{value:'WebSocket'})}catch(e){}
    window.WebSocket=ProxiedWebSocket;}}catch{}
  // Same-origin proxied frames still address each other with the site's real
  // origins: MSN posts to its login widget with targetOrigin
  // https://login.live.com, and the MSN Games SDK posts to its configured
  // parentOrigin (https://www.msn.com). Every proxied frame shares one origin,
  // so a message from a child frame is stamped with Veyra's origin and a site
  // that validates event.origin (consent managers do, and then refuse to bind
  // their own buttons) rejects its own frames. Report the sender's published
  // site origin instead. Only a same-origin sender can be read, which is
  // exactly the proxied-to-proxied case; the Veyra app itself keeps its real
  // origin.
  try{(function(){
    if(!window.MessageEvent||!window.MessageEvent.prototype)return;
    var proto=window.MessageEvent.prototype;
    var d=Object.getOwnPropertyDescriptor(proto,'origin');
    if(!d||typeof d.get!=='function'||!d.configurable)return;
    var nativeGet=d.get;
    Object.defineProperty(proto,'origin',{configurable:true,get:function(){
      try{
        var s=this.source;
        if(s&&s!==window){var o=s.__VEYRA_ORIGIN__;if(typeof o==='string'&&o)return o}
      }catch(e){}
      return nativeGet.call(this);
    }});
  })()}catch{}
  // Do NOT wrap window.postMessage here. Wrapping was tried to rescue posts
  // addressed to a site's real origin (the MSN Games SDK and login.live.com
  // handshakes): a wrapper running in the receiving frame's realm makes
  // Chrome report that frame as event.source for every message, so a child
  // frame's postMessage arrived as a self-post and the origin check above
  // could never see the real sender. That silently broke origin checks on
  // every proxied page, including consent managers, which then refused to
  // bind their own buttons and left a full-page overlay swallowing clicks.
  // Native postMessage keeps source and origin faithful; a targetOrigin that
  // names the site's real origin may still be dropped by the browser, which
  // is the same outcome the site would get from a strict cross-origin parent.

  // Some games gate themselves to their publisher's domains by reading
  // location.hostname (PolyTrack: *.msn.com/*.msnfun.com) and halt with an
  // "unofficial version" screen on any other host — including the proxy
  // origin. The game's own code exposes window.polytrackModConfiguration
  // (unblocked:true) as its supported escape hatch for mirrors; set it so
  // proxied play works. No other site reads this variable.
  try{if(!window.polytrackModConfiguration)window.polytrackModConfiguration={unblocked:true}}catch{}
  // Web workers (physics/AI simulation bundles in games like PolyTrack) load
  // relative script URLs that resolve against the escaped proxy path and 404.
  // Route the worker script through the proxy like any other resource; the
  // /api/resource URL is same-origin, so the Worker still constructs.
  try{(function(){
    if(typeof Worker!=='function')return;
    var NativeWorker=Worker;
    function VeyraWorker(url,opts){
      try{
        // Blob/data workers (DRACO decoder, meshopt, game code) are created
        // locally and must go to the native constructor; resolve() rewrites
        // them to their inner http URL, which the proxy then 404s.
        var raw=String(realUrl(url)||'');
        if(/^(blob:|data:)/i.test(raw))return new NativeWorker(url,opts);
        var target=resolve(url);
        if(/^https?:$/.test(new URL(target,location.href).protocol)){
          try{return new NativeWorker(proxy('resource',target),opts)}catch(e){}
        }
      }catch(e){}
      return new NativeWorker(url,opts);
    }
    try{Object.defineProperty(VeyraWorker,'name',{value:'Worker'})}catch(e){}
    VeyraWorker.prototype=NativeWorker.prototype;
    window.Worker=VeyraWorker;
  })()}catch{}
  // Webpack-style chunk loaders (aiptag on poxel.io) read their own address
  // back from document.currentScript.src and build every lazy chunk URL from
  // its directory. The proxy rewrites that tag to /api/resource?url=..., so the
  // loader derived its base from the proxy URL and requested chunks the site
  // never serves (poxel.io/455.tag.min.js instead of
  // api.adinplay.com/.../455.tag.min.js) — a burst of 404s and a stalled app.
  // Report the site's own URL to page code; the element still loads through the
  // proxy, because only the getter changes.
  try{(function(){
    var scriptProto=window.HTMLScriptElement&&HTMLScriptElement.prototype;
    if(!scriptProto)return;
    var desc=Object.getOwnPropertyDescriptor(scriptProto,'src');
    if(!desc||!desc.get||!desc.set)return;
    var nativeGet=desc.get,nativeSet=desc.set;
    Object.defineProperty(scriptProto,'src',{configurable:true,enumerable:desc.enumerable,
      get:function(){
        var value=nativeGet.call(this);
        try{var real=unwrap(value);if(real&&real!==value)return real}catch(e){}
        return value;
      },
      set:function(value){return nativeSet.call(this,value)}
    });
  })()}catch{}
  // Runtime-created <script> and <iframe> elements (webpack/rspack lazy chunks,
  // JSONP, OAuth silent-auth frames) bypass the HTML rewriting, so cross-origin
  // URLs hit the origin directly. CDNs like assets.msn.com restrict CORS to the
  // real site origin and chunk loaders set crossOrigin="anonymous", which then
  // fails and leaves the app blank; OAuth frames fail whole-app hydration the
  // same way. Intercept src assignment and route site resources through the
  // proxy so runtime loading is same-origin and CORS-free.
  try{(function(){
    var nativeCreate=document.createElement.bind(document);
    var VAPI=/^\\/api\\/(view|resource|download|form-get|open|crawl|search|suggest|browser|debug|session|vpn|status|health|devtools|cast)([\\/?#]|$)/;
    function srcFix(v,kind,sc){
      try{
        var raw=String(v||'');
        if(!raw||/^(data:|blob:|about:|javascript:)/i.test(raw))return v;
        var u=new URL(raw,location.href);
        // Site code that derives API hosts from location.hostname builds
        // <sub>.<proxy-host> resource URLs (Roblox injects a <script src>
        // for its rotating-client-service prelude that way). Proxying them
        // as-is 502s on the proxy host, so remap the proxy-host suffix back
        // onto the virtual site's host first — same as fixDerivedHost in
        // toVirtual.
        u=fixDerivedHost(u);
        if(VAPI.test(u.pathname))return v;
        if(/^[a-z][a-z0-9+.-]*:\\/\\//i.test(raw)){
          if(u.protocol!=='http:'&&u.protocol!=='https:')return v;
          // Absolute URLs to the virtual site's own origin: for SCRIPTS keep
          // the URL verbatim. Turbopack-style chunk loaders key their chunk
          // registry by the exact URL they hand to the created <script>, so
          // rewriting it to /api/resource?url=... makes the loaded chunk
          // register under a key nothing waits for and hydration hangs
          // forever (browser.lol). Scripts are CORS-free, so a direct fetch
          // of the site's own asset URL is safe and matches the direct-site
          // behavior exactly.
          // /cdn-cgi/ is Cloudflare's own reserved path prefix. The proxy host
          // (Render) is itself behind Cloudflare, so a path-form /cdn-cgi/ URL
          // is answered by Render's edge, NOT by the escaped-path fallback —
          // a site's challenge-platform script would load the WRONG domain's
          // copy and its managed challenge could never complete (poxel.io).
          // Always send /cdn-cgi/ script srcs through the proxy so they come
          // from the site itself, with the session's cookie jar.
          if(sc && /^\\/cdn-cgi\\//i.test(u.pathname)){try{return proxy(kind,u.href)}catch(e){return v}}
          if(sc){try{var vp0=new URL(virtualUrl);if(u.origin===vp0.origin)return u.href}catch(e){}}
          if(u.origin===location.origin){
            // Absolute URLs at the proxy origin: proper API routes pass
            // through; escaped paths (site code resolved a relative URL
            // against the proxy document path, e.g. /api/font.woff2) are
            // recovered against the real page URL and re-proxied.
            if(VAPI.test(u.pathname))return v;
            try{return proxy(kind,new URL(u.pathname.replace(/^\\/api\\//,'')+u.search,virtualUrl).href)}catch(e){return v}
          }
          return proxy(kind,u.href);
        }
        var real=new URL(raw,virtualUrl);
        if(!/^https?:$/.test(real.protocol))return v;
        if(real.origin===location.origin)return v;
        // Same-origin scripts keep their real path (e.g. /_next/static/chunks/x.js).
        // Turbopack-style runtimes key lazy chunk registrations by the raw src
        // attribute; /api/resource?url=... forms break that match and the chunk
        // promise never resolves. Path-form srcs match natively and the
        // escaped-path fallback middleware resolves them via the Referer sid.
        // Same /cdn-cgi/ rule as the absolute branch above: a root-relative
        // /cdn-cgi/... script src must be proxied, never left in path form
        // (Render's Cloudflare edge would answer it with its own copy).
        if(sc && /^\\/cdn-cgi\\//i.test(real.pathname)){try{return proxy(kind,real.href)}catch(e){return v}}
        if(sc){try{var vp=new URL(virtualUrl);if(real.origin===vp.origin)return real.pathname+real.search}catch(e){}}
        return proxy(kind,real.href);
      }catch(e){return v}
    }
    // Runtime-created resources: scripts and iframes were already covered, but
    // images, media, tracks, embeds, objects and stylesheets created by SPA
    // code bypassed the HTML rewriting — relative URLs then hit the proxy
    // origin directly and cross-origin loads failed CORS. Route every
    // resource element's src/href/data through the proxy.
    var FIX_ATTRS={script:'src',iframe:'src',img:'src',source:'src',audio:'src',video:'src',track:'src',embed:'src',object:'data',link:'href'};
    function fixElement(el,name){
      try{
        var attr=FIX_ATTRS[name];
        if(!attr)return el;
        var kind=name==='iframe'?'view':'resource';
        var proto=Object.getPrototypeOf(el);
        var desc=Object.getOwnPropertyDescriptor(proto,attr);
        if(desc&&desc.set)Object.defineProperty(el,attr,{get:desc.get,set:function(v){desc.set.call(el,srcFix(v,kind,name==='script'))},configurable:true});
        var nativeSetAttr=el.setAttribute.bind(el);
        el.setAttribute=function(k,v){if(String(k).toLowerCase()===attr)v=srcFix(v,kind,name==='script');return nativeSetAttr(k,v)};
      }catch(e){}
      return el;
    }
    document.createElement=function(tag,options){
      var el=nativeCreate(tag,options);
      return fixElement(el,String(tag).toLowerCase());
    };
    // THREE.js and other engines build resource elements with
    // document.createElementNS('http://www.w3.org/1999/xhtml', 'img'),
    // bypassing the createElement patch. Texture URLs then hit the proxy
    // origin unrewritten and 404, crashing WebGL games (PolyTrack's
    // smoke.png / clouds.jpg). Cover the namespace variant too.
    try{
      var nativeCreateNS=document.createElementNS.bind(document);
      document.createElementNS=function(ns,tag,options){
        var el=nativeCreateNS(ns,tag,options);
        return fixElement(el,String(tag).toLowerCase());
      };
    }catch(e){}
    // new Image() does not go through document.createElement.
    try{
      var NativeImage=window.Image;
      function VeyraImage(w,h){return fixElement(new NativeImage(w,h),'img')}
      try{Object.defineProperty(VeyraImage,'name',{value:'Image'})}catch(e){}
      VeyraImage.prototype=NativeImage.prototype;
      window.Image=VeyraImage;
    }catch(e){}
    // innerHTML/insertAdjacentHTML parse resource tags without calling
    // createElement or setAttribute, so patch the shared setAttribute too.
    try{
      var nativeSetAttrAny=Element.prototype.setAttribute;
      Element.prototype.setAttribute=function(k,v){
        try{
          var kk=String(k).toLowerCase();
          var tag=String(this.tagName||'').toLowerCase();
          if(FIX_ATTRS[tag]===kk)v=srcFix(v,tag==='iframe'?'view':'resource',tag==='script');
        }catch(e){}
        return nativeSetAttrAny.call(this,k,v);
      };
    }catch(e){}
    // innerHTML/insertAdjacentHTML parse raw markup through the HTML parser,
    // which bypasses createElement and setAttribute entirely — those elements
    // would fetch raw paths. A MutationObserver rewrites them on insertion.
    try{
      var FIX_SEL=Object.keys(FIX_ATTRS).join(',');
      function fixAttr(el,attr){
        try{
          if(directElements.has(el))return;
          var v=el.getAttribute(attr);
          if(v&&v.indexOf('javascript:')!==0&&v.indexOf('/api/')!==0&&v.charAt(0)!=='#'&&!/^(data|blob|about|mailto|tel):/i.test(v))
            el.setAttribute(attr,v);
        }catch(e){}
      }
      function fixTree(root){
        try{
          if(root.nodeType===3){
            // Text appended to a <style> after insertion.
            var p=root.parentElement;
            if(p&&String(p.tagName||'').toLowerCase()==='style')fixStyleText(p);
            return;
          }
          if(root.nodeType!==1)return;
          var t=String(root.tagName||'').toLowerCase();
          if(FIX_ATTRS[t])fixAttr(root,FIX_ATTRS[t]);
          if(t==='style')fixStyleText(root);
          if(root.querySelectorAll){
            var els=root.querySelectorAll(FIX_SEL);
            for(var i=0;i<els.length;i++){
              var et=String(els[i].tagName||'').toLowerCase();
              if(FIX_ATTRS[et])fixAttr(els[i],FIX_ATTRS[et]);
            }
            var sts=root.querySelectorAll('style');
            for(var k=0;k<sts.length;k++)fixStyleText(sts[k]);
          }
        }catch(e){}
      }
      // url(...) inside JS-injected <style> resolves against the proxy
      // document path (/api/view), producing 404s like /api/font.woff2.
      // Rewrite them to proxied absolute URLs.
      function fixCssText(txt){
        try{
          txt=String(txt||'');
          if(txt.indexOf('url(')===-1)return txt;
          return txt.replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/gi,function(m,q,v){
            try{
              v=String(v).trim();
              if(!v||v.indexOf('/api/')===0||v.charAt(0)==='#'||/^(data:|blob:|about:|mailto:)/i.test(v))return m;
              var abs=new URL(v,virtualUrl).href;
              if(!/^https?:$/.test(new URL(abs).protocol))return m;
              var po=API_ORIGIN||location.origin;
              if(abs.indexOf(po+'/api/')===0){
                var rest=abs.slice(po.length+5);
                // Proper proxy URLs (/api/resource?url=...) are left alone;
                // escaped paths like /api/font.woff2 are resolved back to
                // the real site and re-proxied.
                if(/^(view|resource|download|form-get|open|crawl|search|suggest|browser|debug|session|sessions|config|vpn|extensions|status|health|devtools|cast)([\/?#]|$)/.test(rest))return m;
                try{return 'url("'+proxy('resource',new URL(rest,virtualUrl).href)+'")'}catch(e){return m}
              }
              return 'url("'+proxy('resource',abs)+'")';
            }catch(e){return m}
          });
        }catch(e){return txt}
      }
      function fixStyleText(st){
        try{
          var txt=st.textContent||'';
          var changed=fixCssText(txt);
          if(changed!==txt)st.textContent=changed;
        }catch(e){}
      }
      var veyraMO=new MutationObserver(function(muts){
        for(var i=0;i<muts.length;i++){
          var nodes=muts[i].addedNodes;
          if(!nodes)continue;
          for(var j=0;j<nodes.length;j++)fixTree(nodes[j]);
        }
      });
      veyraMO.observe(document.documentElement,{childList:true,subtree:true});
      // Shadow DOM (MSN casual games, game-play iframes, etc.) is invisible
      // to the document-level observer — observe every shadow root as it
      // is attached so its resource elements get rewritten too.
      try{
        var nativeAttachShadow=Element.prototype.attachShadow;
        Element.prototype.attachShadow=function(init){
          var root=nativeAttachShadow.call(this,init);
          try{veyraMO.observe(root,{childList:true,subtree:true})}catch(e){}
          return root;
        };
      }catch(e){}
      // Constructable stylesheets (replaceSync/replace/insertRule) never touch
      // the DOM, so url(font.woff2) resolves against /api/ and 404s. Rewrite
      // the CSS text as it enters the sheet.
      try{
        if(window.CSSStyleSheet){
          var nativeRSS=CSSStyleSheet.prototype.replaceSync;
          if(nativeRSS)CSSStyleSheet.prototype.replaceSync=function(txt){try{txt=fixCssText(txt)}catch(e){}return nativeRSS.call(this,txt)};
          var nativeRS=CSSStyleSheet.prototype.replace;
          if(nativeRS)CSSStyleSheet.prototype.replace=function(txt){try{txt=fixCssText(txt)}catch(e){}return nativeRS.call(this,txt)};
          var nativeIR=CSSStyleSheet.prototype.insertRule;
          if(nativeIR)CSSStyleSheet.prototype.insertRule=function(rule,idx){try{rule=fixCssText(String(rule))}catch(e){}return nativeIR.call(this,rule,idx)};
        }
      }catch(e){}
    }catch(e){}
  })()}catch(e){}
  // Give slow apps time to hydrate and leave working game/media surfaces alone.
  try{(${watchEmptyProxyShell.toString()})(document,window,()=>{
    if(rootProxiedFrame())topPost({type:'veyra:browser-required',reason:'empty-spa-shell',sessionId:SESSION_ID,pageUrl:virtualUrl});
  })}catch{}
  const nativeFetch=window.fetch;if(nativeFetch)window.fetch=function(input,init){
    const started=performance.now(); const method=String(init&&init.method||input&&input.method||'GET').toUpperCase(); const original=realUrl(input); let target=''; let reqX={initiator:'fetch'};try{reqX.requestHeaders=hdrObj(init&&init.headers||(typeof Request!=='undefined'&&input instanceof Request?input.headers:null));if(init&&typeof init.body==='string')reqX.requestBody=init.body.slice(0,20000)}catch{}
    try{target=resolve(input);if(shouldProxy(target)){const ok=r=>{net(method,target,r.status,performance.now()-started,r.ok,r,reqX);return r},bad=e=>{net(method,target,0,performance.now()-started,false,null,{...reqX,error:String(e&&e.message||e)});throw e};const dest=proxy('resource',target);if(typeof Request!=='undefined'&&input instanceof Request){const src=input;const hasBody=!/^(GET|HEAD)$/i.test(src.method)&&!(init&&'body' in init);return (hasBody?src.clone().arrayBuffer():Promise.resolve(undefined)).then(buf=>{const opts={method:src.method,headers:src.headers,credentials:src.credentials,cache:src.cache,redirect:src.redirect,integrity:src.integrity,signal:src.signal};if(buf&&buf.byteLength)opts.body=buf;if(src.keepalive&&!(buf&&buf.byteLength>60000))opts.keepalive=true;return nativeFetch(dest,Object.assign(opts,init||{}))}).then(ok,bad)}if(init&&init.body&&typeof ReadableStream!=='undefined'&&init.body instanceof ReadableStream){return new Response(init.body).arrayBuffer().then(buf=>{const o=Object.assign({},init,{body:buf});delete o.duplex;return nativeFetch(dest,o)}).then(ok,bad)}return nativeFetch(dest,init).then(ok,bad);}}catch{}
    return nativeFetch(input,init).then(r=>{net(method,target||original,r.status,performance.now()-started,r.ok,r,reqX);return r},e=>{net(method,target||original,0,performance.now()-started,false,null,{...reqX,error:String(e&&e.message||e)});throw e});
  };
  try{const nativeXhrOpen=XMLHttpRequest.prototype.open,nativeXhrSend=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.open=function(method,url,...rest){this.__veyraMethod=method;this.__veyraTarget=resolve(url);this.__veyraStarted=0;return nativeXhrOpen.call(this,method,shouldProxy(this.__veyraTarget)?proxy('resource',this.__veyraTarget):url,...rest)};XMLHttpRequest.prototype.send=function(body){this.__veyraStarted=performance.now();const x=this;this.addEventListener('loadend',()=>net(x.__veyraMethod||'GET',x.__veyraTarget||'',x.status,performance.now()-x.__veyraStarted,x.status>=200&&x.status<400,x,{initiator:'xhr',requestHeaders:x.__veyraReqHeaders||{},requestBody:typeof body==='string'?body.slice(0,20000):undefined}),{once:true});return nativeXhrSend.call(this,body)};const nativeSetHeader=XMLHttpRequest.prototype.setRequestHeader;XMLHttpRequest.prototype.setRequestHeader=function(k,v){try{(this.__veyraReqHeaders||(this.__veyraReqHeaders={}))[String(k).toLowerCase()]=String(v).slice(0,2000)}catch{}return nativeSetHeader.call(this,k,v)}}catch{}
  try{const NativeEventSource=window.EventSource;if(NativeEventSource)window.EventSource=function(url,options){const target=resolve(url);return new NativeEventSource(shouldProxy(target)?proxy('resource',target):url,options)}}catch{}
  try{const nativeBeacon=navigator.sendBeacon&&navigator.sendBeacon.bind(navigator);if(nativeBeacon)navigator.sendBeacon=function(url,data){try{const target=resolve(url);if(shouldProxy(target)){let body=data;let type='text/plain;charset=UTF-8';if(typeof Blob!=='undefined'&&data instanceof Blob)type=data.type||type;void fetch(proxy('resource',target),{method:'POST',body,keepalive:true,headers:{'content-type':type}});return true}}catch{}return nativeBeacon(url,data)}}catch{}
  function submitTarget(form,submitter){try{return canonicalizeMaybeProxy((submitter&&submitter.getAttribute('data-veyra-formaction'))||(submitter&&submitter.getAttribute('formaction'))||form.getAttribute('data-veyra-action')||form.getAttribute('action')||virtualUrl)}catch{return null}}
  function emitGetForm(form,submitter,source){if(rootProxiedFrame())return false;const target=submitTarget(form,submitter);if(!target)return false;const method=String(form.method||'get').toUpperCase();if(method!=='GET')return false;const fd=new FormData(form,submitter||undefined);const u=new URL(target);for(const [k,v] of fd.entries())if(typeof v==='string')u.searchParams.append(k,v);emit(source||'form.submit',u.href);return true}
  try{const nativeFormSubmit=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){try{if(rootProxiedFrame())return nativeFormSubmit.call(this);if(emitGetForm(this,null,'form.submit'))return;const target=submitTarget(this,null);const method=String(this.method||'get').toUpperCase();if(target&&method==='POST'){const fd=new FormData(this);const entries=[];for(const [k,v] of fd.entries()){if(typeof v!=='string'){topPost({type:'veyra:unsupported',reason:'File uploads are not supported by the server proxy.'});return;}entries.push([k,v])}topPost({type:'veyra:form',url:target,method:'POST',entries,sessionId:SESSION_ID});return;}}catch{}return nativeFormSubmit.call(this)}}catch{}
  try{const nativeRequestSubmit=HTMLFormElement.prototype.requestSubmit;if(nativeRequestSubmit)HTMLFormElement.prototype.requestSubmit=function(submitter){try{if(rootProxiedFrame())return nativeRequestSubmit.call(this,submitter);if(emitGetForm(this,submitter,'form.requestSubmit'))return;const target=submitTarget(this,submitter);const method=String(this.method||'get').toUpperCase();if(target&&method==='POST'){const entries=[];for(const [k,v] of new FormData(this,submitter).entries()){if(typeof v!=='string'){topPost({type:'veyra:unsupported',reason:'File uploads are not supported by the server proxy.'});return;}entries.push([k,v])}topPost({type:'veyra:form',url:target,method:'POST',entries,sessionId:SESSION_ID});return;}}catch{}return nativeRequestSubmit.call(this,submitter)}}catch{}
  ${blockPlaybackPopup.toString()}
  try{const nativeOpen=window.open;window.open=function(url,target,features){
    const raw=String(url??'').trim();
    const blank=blankPopupUrl(raw);
    const u=blank?null:canonicalizeMaybeProxy(raw);
    const tgt=String(target||'').toLowerCase();
    // A navigation button that opens its destination over the current page —
    // window.open(url,'_self'), and '_top'/'_parent' from the root frame —
    // must never become a new tab: it is in-place navigation.
    if(tgt==='_self'||((tgt==='_top'||tgt==='_parent')&&rootProxiedFrame())){
      if(!u)return null;
      if(!rootProxiedFrame()){emit('location.assign',u);return null}
      try{location.assign(proxy('view',u))}catch(e){}
      return null;
    }
    if(u&&blockPlaybackPopup(virtualUrl,u))return null;
    if(!appEmbedded){
      // A frame does not get native popups before the embed handshake.
      if(window.parent!==window)return null;
      return nativeOpen.call(window,u?proxy('view',u):url,target,features);
    }
    if((!u&&!blank)||!claimPopupGesture())return null;
    const popupId='vp'+POPUP_DOCUMENT+'-'+(++POPUP_SEQ);
    const shim=popupReplyShim('to-popup',popupId);
    let opened=false,href='about:blank',timer;
    shim.name=String(target||'');
    function navigatePopup(next){
      const rawNext=String(next??'').trim();
      const destination=blankPopupUrl(rawNext)?null:canonicalizeMaybeProxy(rawNext);
      if(shim.closed||!destination)return;
      if(blockPlaybackPopup(virtualUrl,destination)){shim.close();return}
      href=destination;
      clearTimeout(timer);
      if(opened)topPost({type:'veyra:popup-navigate',popupId:popupId,url:destination,sessionId:SESSION_ID});
      else{
        opened=true;
        topPost({type:'veyra:popup-open',url:destination,name:shim.name,popupId:popupId,sessionId:SESSION_ID,virtualUrl:virtualUrl});
      }
    }
    const popupLocation={get href(){return href},set href(next){navigatePopup(next)},replace:navigatePopup,assign:navigatePopup,toString:function(){return href}};
    Object.defineProperty(shim,'location',{get:function(){return popupLocation},set:navigatePopup});
    shim.close=function(){
      if(shim.closed)return;
      shim.closed=true;
      clearTimeout(timer);
      delete POPUP_HANDLES[popupId];
      if(opened)topPost({type:'veyra:popup-close',popupId:popupId,sessionId:SESSION_ID});
    };
    POPUP_HANDLES[popupId]=shim;
    // A blank OAuth window is a placeholder, not a visible tab. The page
    // can assign its real destination asynchronously on the same handle.
    if(u)navigatePopup(u);
    else timer=setTimeout(shim.close,120000);
    return shim;
  }}catch{}
  function fmtArg(x,d){d=d||0;if(typeof x==='string')return x;if(x instanceof Error)return (x.name||'Error')+': '+x.message+(x.stack?'\\n'+String(x.stack).split('\\n').slice(1,6).join('\\n'):'');if(typeof Node!=='undefined'&&x instanceof Node)return x.nodeType===1?'<'+x.tagName.toLowerCase()+(x.id?'#'+x.id:'')+(x.className&&typeof x.className==='string'?'.'+x.className.trim().split(/\\s+/).slice(0,3).join('.'):'')+'>':x.nodeName;if(typeof x==='function')return 'ƒ '+(x.name||'anonymous')+'()';try{const seen=new WeakSet();return JSON.stringify(x,(k,v)=>{if(typeof v==='object'&&v){if(seen.has(v))return '[Circular]';seen.add(v)}if(typeof v==='function')return 'ƒ';if(typeof v==='bigint')return String(v)+'n';return v})||String(x)}catch{return String(x)}}
  let consoleBudget=400,consoleWindow=Date.now();
  try{['log','info','debug','warn','error','trace','dir','table','assert','group','groupCollapsed','groupEnd','count','timeEnd'].forEach(level=>{if(typeof console[level]!=='function')return;const native=console[level].bind(console);console[level]=(...args)=>{native(...args);if(level==='assert'){if(args[0])return;args=['Assertion failed:',...args.slice(1)]}const now=Date.now();if(now-consoleWindow>2000){consoleWindow=now;consoleBudget=400}if(--consoleBudget<0)return;let stack='';if(level==='trace'||level==='error'){try{stack=String(new Error().stack||'').split('\\n').slice(2,9).join('\\n')}catch{}}let msg='';try{msg=args.map(x=>fmtArg(x)).join(' ')}catch{}topPost({type:'veyra:page-console',level:level==='assert'?'error':level,sessionId:SESSION_ID,message:msg.slice(0,20000),stack,time:now,pageUrl:virtualUrl})}})}catch{}
  function failedResource(target){
    if(!target||target===window||target.nodeType!==1)return null;
    const tag=String(target.tagName||'').toLowerCase();
    if(!tag)return null;
    const raw=target.currentSrc||target.src||target.href||target.poster||target.data||target.getAttribute('src')||target.getAttribute('href')||target.getAttribute('poster')||'';
    let url='';
    try{const parsed=new URL(unwrap(raw),virtualUrl);if(/^https?:$/.test(parsed.protocol))url=parsed.href}catch{}
    let type=tag;
    if(tag==='link')type=String(target.rel||'').toLowerCase().includes('stylesheet')?'stylesheet':'link';
    else if(tag==='img'||tag==='image')type='image';
    else if(tag==='video'||tag==='audio'||tag==='source')type='media';
    const id=String(target.id||'').slice(0,120);
    const selector=tag+(id?'#'+id:'');
    let status=Number(target.status||target.statusCode||target.responseStatus);
    if(!Number.isFinite(status)||status<100||status>599)status=null;
    return {tag,type,url,selector,status};
  }
  window.addEventListener('error',function(e){
    const resource=failedResource(e.target);
    const rawMessage=String(e.message||'');
    const opaque=!resource&&!e.filename&&/^Script error[.]?$/i.test(rawMessage)&&!e.error;
    const resourceUrl=resource&&resource.url||'';
    const message=resource?'Failed to load <'+resource.tag+'> resource.':rawMessage||'Resource error';
    const note=opaque?'The browser provided only a generic Script error with no source location or stack. Cross-origin error details may be hidden unless the script and its server opt in to error sharing.':resource?(resource.status?'The page reports a failed resource; HTTP status '+resource.status+'.':'The failed element is identified, but its error event does not include an HTTP status or network failure reason. Check Network for the request.') : '';
    topPost({type:'veyra:page-error',level:'error',sessionId:SESSION_ID,message,errorName:e.error&&e.error.name||'',errorDescription:e.error&&e.error.message||'',diagnosis:opaque?'cross-origin-script':resource?'resource-load':'',browserNote:note,context:resource?'Failed resource element: <'+resource.tag+'>.':opaque?'Browser-sanitized cross-origin script error.':'',url:e.filename||resourceUrl,resourceUrl,resourceTag:resource&&resource.tag||'',resourceType:resource&&resource.type||'',resourceStatus:resource&&resource.status,pageUrl:virtualUrl,line:e.lineno||null,column:e.colno||null,stack:e.error&&e.error.stack||'',time:Date.now(),resourceSelector:resource&&resource.selector||''});
  },true);
  window.addEventListener('unhandledrejection',e=>topPost({type:'veyra:page-error',level:'error',sessionId:SESSION_ID,message:e.reason&&e.reason.message||String(e.reason||'Unhandled rejection'),errorName:e.reason&&e.reason.name||'',errorDescription:e.reason&&e.reason.message||'',context:'Unhandled promise rejection.',stack:e.reason&&e.reason.stack||'',pageUrl:virtualUrl,time:Date.now()}),true);
  let inspectMode=false, inspectLast=0, inspectSelected=null;
  function inspectPath(el){const parts=[];let n=el;while(n&&n.nodeType===1&&parts.length<7){let s=n.tagName.toLowerCase();if(n.id)s+='#'+n.id.replace(/[^a-zA-Z0-9_-]/g,'-');else{let c=0,p=n;while((p=p.previousElementSibling))if(p.tagName===n.tagName)c++;if(c)s += ':nth-of-type(' + String(c+1) + ')'}parts.unshift(s);n=n.parentElement}return parts.join(' > ')}
  function inspectData(el){if(!el||el.nodeType!==1)return null;const rect=el.getBoundingClientRect();const attrs={};for(const a of [...el.attributes].slice(0,40))attrs[a.name]=a.value;let styles={};let computed={};try{const cs=getComputedStyle(el);for(const k of ['display','position','width','height','margin','padding','color','background','font','font-size','line-height','opacity','z-index','overflow','border','grid-template-columns','grid-template-rows','flex-direction','justify-content','align-items']){styles[k]=cs.getPropertyValue(k)||''}}catch{}try{const cs=getComputedStyle(el);for(let i=0;i<cs.length&&i<140;i++){const k=cs[i];if(/^(margin|padding|font|color|background|display|position|width|height|border|grid|flex|overflow|opacity|z-index)/i.test(k))computed[k]=cs.getPropertyValue(k)}}catch{}const outer=String(el.outerHTML||'').slice(0,16000);const children=[...el.children].slice(0,60).map((c,i)=>({index:i,tag:c.tagName.toLowerCase(),id:c.id||'',classes:String(c.className||'').slice(0,300),path:inspectPath(c)}));const parent=el.parentElement?{tag:el.parentElement.tagName.toLowerCase(),id:el.parentElement.id||'',path:inspectPath(el.parentElement)}:null;return {tag:el.tagName.toLowerCase(),id:el.id||'',classes:String(el.className||'').slice(0,500),attrs,path:inspectPath(el),outerHTML:outer,rect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height},scrollWidth:el.scrollWidth||0,scrollHeight:el.scrollHeight||0,styles,computed,inlineStyle:el.getAttribute('style')||'',parent,children,tree:inspectPath(el)} }
  function inspectEmit(type,el){const data=inspectData(el);if(!data)return;topPost({type,sessionId:SESSION_ID,pageUrl:virtualUrl,...data})}
${pageActionsRuntime()}
  window.addEventListener('message',function(ev){const d=ev.data||{};if(!d||d.type!=='veyra:inspect')return;inspectMode=!!d.enabled;if(!inspectMode&&inspectSelected){try{inspectSelected.style.removeProperty('outline')}catch{}inspectSelected=null}topPost({type:'veyra:inspect-state',enabled:inspectMode,sessionId:SESSION_ID,pageUrl:virtualUrl})});
  // DevTools bridge: loaded on demand from the Veyra origin the first time the
  // frontend's DevTools / extensions talk to this page.
  let dtLoading=null;const dtQueue=[];
  function dtReply(msg){try{window.parent.postMessage(msg,'*')}catch{}}
  function dtLoad(){if(window.__veyraDevtools)return Promise.resolve(window.__veyraDevtools);if(dtLoading)return dtLoading;dtLoading=new Promise((resolve,reject)=>{const sc=document.createElement('script');sc.setAttribute('data-veyra-devtools','bridge');sc.src=(API_ORIGIN||location.origin)+'/api/devtools/bridge.js?v=1';sc.onload=()=>{try{resolve(window.installVeyraDevtools(dtReply,{unwrap:x=>{const r=unwrap(x);try{return r?new URL(r,virtualUrl).href:''}catch{return r}},pageUrl:()=>virtualUrl}))}catch(e){reject(e)}};sc.onerror=()=>{dtLoading=null;reject(new Error('Could not load the DevTools bridge.'))};(document.head||document.documentElement).appendChild(sc)});return dtLoading}
  function dtSer(e){return {message:String(e&&e.message||e),stack:String(e&&e.stack||'')}}
  window.addEventListener('message',function(ev){const d=ev.data||{};if(!d||d.type!=='veyra:dt')return;if(ev.source!==window.parent||window.parent===window)return;if(!rootProxiedFrame())return;
    dtLoad().then(b=>b.call(String(d.method||''),d.params||{})).then(result=>{let safe=result;try{safe=JSON.parse(JSON.stringify(result===undefined?null:result))}catch{safe=null}dtReply({type:'veyra:dt-result',id:d.id,ok:true,result:safe,pageUrl:virtualUrl})},e=>dtReply({type:'veyra:dt-result',id:d.id,ok:false,error:dtSer(e),pageUrl:virtualUrl}))});
  // Keyboard shortcuts pressed inside the page are forwarded to the Veyra UI
  // (the parent frame never sees keydown events that happen in this iframe).
  const SC_SHIFT=['i','j','c','v','delete','t','n','b','o','m','r','p','k','tab','pageup','pagedown'];
  const SC_MOD=['t','w','n','l','r','f','p','j','h','d','k','e','u','g','s',',','pageup','pagedown','=','+','-','0','1','2','3','4','5','6','7','8','9','tab'];
  const SC_ALT=['arrowleft','arrowright','home','d','t','w'];
  function browserlingOwnsKeyboard(ev){
    if(!ev.target?.closest?.('.view-screen[tabindex]'))return false;
    const u=new URL(virtualUrl);
    return (u.hostname==='www.browserling.com'||u.hostname==='browserling.com')&&u.pathname.startsWith('/browse/');
  }
  document.addEventListener('keydown',function(ev){try{if(!rootProxiedFrame()||browserlingOwnsKeyboard(ev))return;const k=String(ev.key||'').toLowerCase();const mod=ev.ctrlKey||ev.metaKey;
    let fwd=false;
    if(k==='f12'||k==='f5'||k==='f6')fwd=true;
    else if(mod&&ev.shiftKey&&SC_SHIFT.includes(k))fwd=true;
    else if(mod&&!ev.shiftKey&&!ev.altKey&&SC_MOD.includes(k))fwd=true;
    else if(ev.altKey&&!mod&&SC_ALT.includes(k))fwd=true;
    if(!fwd)return;
    ev.preventDefault();ev.stopPropagation();
    topPost({type:'veyra:shortcut',key:ev.key,code:ev.code,ctrlKey:ev.ctrlKey,metaKey:ev.metaKey,shiftKey:ev.shiftKey,altKey:ev.altKey,sessionId:SESSION_ID});
  }catch{}},true);
  window.addEventListener('message',function(ev){const d=ev.data||{};if(d.type==='veyra:find'){try{const q=String(d.query||'').slice(0,200);if(!q){window.getSelection()?.removeAllRanges();topPost({type:'veyra:find-result',matches:0,pageUrl:virtualUrl});return;}let text=String(document.body?.innerText||'').slice(0,2000000);const hay=text.toLocaleLowerCase(),needle=q.toLocaleLowerCase();const matches=needle?(hay.split(needle).length-1):0;window.find(q,false,String(d.direction||'forward')==='backward',true,false,false,false);topPost({type:'veyra:find-result',matches,pageUrl:virtualUrl});}catch{}}else if(d.type==='veyra:find-close'){try{window.getSelection()?.removeAllRanges();}catch{}}else if(d.type==='veyra:print'){try{window.print();}catch{}}});
  document.addEventListener('mousemove',function(ev){if(!inspectMode)return;const now=performance.now();if(now-inspectLast<45)return;inspectLast=now;let el=ev.target;if(!(el instanceof Element))return;inspectEmit('veyra:inspect-hover',el)},true);
  // Sign-in inside Veyra: a click on a detected sign-in control (text like
  // "Sign in"/"Log in", or a login/oauth/auth URL) is handed to the app,
  // which loads the site's sign-in page through the fast proxy in the tab.
  // The user signs in inside Veyra — credentials go through the session's
  // own cookie jar and never cross sessions. Sign-up is deliberately
  // excluded from interception: "Sign up"/"Create account"/"Register"
  // controls and signup URLs load the site's real signup page through Veyra
  // so the user creates the account inside Veyra.
  var SIGNIN_AUTH_HOST=/^(?:accounts?\\.google\\.com|appleid\\.apple\\.com|login\\.(?:microsoftonline|microsoft|live)\\.com|securetoken\\.com|(?:auth|sso|signin|login|accounts)\\.[a-z0-9-]+\\.[a-z]{2,})$/i;
  var SIGNIN_AUTH_PATH=/(?:^|\\/)(?:auth|login(?:[_-]with)?|signin|sign-in|log-in|oauth|oauth2|openid|sso|servicelogin|authentication|authorize|dialog\\/oauth|i\\/oauth2|users\\/sign_in)(?:\\/?$|\\?|#)/i;
  // Sign-up is not sign-in: a "Sign up"/"Create account"/"Register" control
  // (label or URL) must load the site's real signup page through Veyra so the
  // user creates their account inside Veyra — never the browser handoff.
  var SIGNUP_TEXT=/^(?:sign up|sign-up|signup|join(?: now| free)?|create (?:an )?account|register|get started)\\b/i;
  var SIGNUP_PATH=/(?:^|\\/)(?:signup|sign-up|register|registration|join|create-account)(?:\\/?$|\\?|#)/i;
  // Auth providers bury signup deeper in the path (accounts.google.com/signup/v2/webcreateaccount).
  var SIGNUP_PATH_ANYWHERE=/(?:^|\\/)(?:signup|sign-up|register|create-account)/i;
  function isSigninRedirect(u){
    try{
      const uu=new URL(u,virtualUrl);
      const host=uu.hostname.toLowerCase();
      const pathPart=uu.pathname+uu.search;
      // Sign-up destinations never trigger the sign-in handoff: they load
      // through the proxy so the user signs up inside Veyra.
      if(pathPart&&SIGNUP_PATH.test(pathPart))return false;
      if(host&&SIGNIN_AUTH_HOST.test(host)&&pathPart&&SIGNUP_PATH_ANYWHERE.test(pathPart))return false;
      return !!(host&&SIGNIN_AUTH_HOST.test(host))||!!(pathPart&&SIGNIN_AUTH_PATH.test(pathPart));
    }catch(e){return false}
  }
  // Sign-in CLICK interception removed. The interceptor used to
  // preventDefault on sign-in controls (anchors AND form submit buttons)
  // and post veyra:signin so the app could offer the old handoff choice.
  // With in-proxy-only sign-in that interception is worse than useless:
  // a form submit button (GitHub's "Continue with Google") had its
  // submission KILLED, and the interceptor's URL resolution fell back to
  // the current page, so the app reloaded the login page in a loop.
  // Sign-in controls now navigate naturally: anchors load their rewritten
  // /api/view href in-frame, forms POST through the proxy (the escaped
  // path middleware follows the site's own redirects - GitHub's Google
  // initiate lands on accounts.google.com inside the proxied frame), and
  // window.open popups go through the popup relay. Only location.assign/
  // replace still posts veyra:signin (isSigninRedirect below), which the
  // app loads in-tab through the fast proxy.
  function anchorFromEvent(ev){
    try{
      if(ev.composedPath){
        const p=ev.composedPath();
        for(let i=0;i<p.length;i++){
          const n=p[i];
          if(n&&(n.tagName==='A'||n.tagName==='AREA')&&n.getAttribute('href')!=null)return n;
        }
      }
    }catch{}
    try{
      let t=ev.target;
      while(t&&t!==document){
        if((t.tagName==='A'||t.tagName==='AREA')&&t.getAttribute('href')!=null)return t;
        t=t.parentElement;
      }
    }catch{}
    return null;
  }
  // Instant navigation. The pointer resting on a link is the earliest sign a
  // page is about to open, and everything after the click — upstream fetch,
  // rewrite, and on a relay a round trip through the visitor's own machine —
  // can happen while the finger is still moving. The request goes to Veyra, not
  // to the site directly: the server replays it with the request shape a real
  // navigation sends, so the finished page is already in the rendered-page
  // cache when the click lands. Nothing about the target is sent anywhere else,
  // a page that changes state on a GET (log out, empty a basket) is skipped,
  // and the whole thing stops after a handful of links so a directory page
  // cannot turn a mouse sweep into a render each.
  var pfSeen=Object.create(null),pfTimer=0,pfWarmed=0,pfBusy=false;
  function prefetchWorthwhile(u){
    try{
      if(!/^https?:/i.test(u))return false;
      if(u.split('#')[0]===String(virtualUrl).split('#')[0])return false;
      var c=navigator.connection;
      if(c&&(c.saveData||/^(?:slow-2g|2g)$/.test(String(c.effectiveType||''))))return false;
      return true;
    }catch(e){return false}
  }
  function prefetchPage(u){
    if(pfBusy||pfWarmed>=6||!prefetchWorthwhile(u))return;
    var seen=pfSeen[u];if(seen&&Date.now()-seen<20000)return;
    pfSeen[u]=Date.now();pfWarmed++;
    pfBusy=true;
    var dest=(appEmbedded||!rootProxiedFrame())?'iframe':'document';
    try{
      fetch((API_ORIGIN||location.origin)+'/api/prefetch',{
        method:'POST',credentials:'include',keepalive:true,
        headers:{'content-type':'application/json'},
        body:JSON.stringify({sid:SESSION_ID,from:virtualUrl,dest:dest,urls:[u]})
      }).then(function(r){return r.text()}).catch(function(){}).then(function(){pfBusy=false});
    }catch(e){pfBusy=false}
  }
  function prefetchIntent(ev){
    try{
      if(ev.type==='pointerover'&&ev.pointerType==='touch')return;
      var a=anchorFromEvent(ev);if(!a||directElements.has(a)||a.hasAttribute('download'))return;
      var tgt=String(a.getAttribute('target')||'').toLowerCase();
      if(tgt&&tgt!=='_self'&&tgt!=='_top'&&tgt!=='_parent')return;
      var raw=String(a.getAttribute('href')||'').trim();
      if(!raw||raw.charAt(0)==='#'||/^(?:javascript|mailto|tel|data|blob):/i.test(raw))return;
      var u=canonicalizeMaybeProxy(raw);if(!u)return;
      clearTimeout(pfTimer);
      pfTimer=setTimeout(function(){prefetchPage(u)},90);
    }catch(e){}
  }
  document.addEventListener('pointerover',prefetchIntent,{passive:true});
  document.addEventListener('focusin',prefetchIntent,true);
  document.addEventListener('click',function(ev){if(rootProxiedFrame()&&!appEmbedded)return;if(inspectMode){ev.preventDefault();ev.stopPropagation();let el=ev.target;while(el&&el.nodeType===1&&el.tagName==='HTML')el=el.parentElement;inspectSelected=el;if(el)inspectEmit('veyra:inspect-select',el);return;}
    // The anchor can live inside shadow DOM (MSN casual-game cards), where
    // ev.target is retargeted to the shadow host and closest() never finds
    // it — resolve through the composed path instead.
    const a=anchorFromEvent(ev);if(!a||directElements.has(a))return;
    const raw=a.getAttribute('href')||'';
    // In the app-embedded root frame, pure-hash links keep their native
    // scroll-to-anchor behaviour instead of a full proxy reload.
    if(rootProxiedFrame()&&raw.charAt(0)==='#')return;
    const tgt=String(a.getAttribute('target')||'').toLowerCase();
    if(tgt&&tgt!=='_self')return;
    // In the app-embedded root frame, same-frame links navigate the iframe
    // natively to their rewritten href; only nested proxied frames need the
    // document-navigation message (their parent is another proxied page).
    if(rootProxiedFrame())return;
    const u=canonicalizeMaybeProxy(raw);if(!u)return;
    ev.preventDefault();ev.stopPropagation();
    emit('document-navigation',u);
  },true);
  function relayTargetLink(ev){
    if(!appEmbedded||ev.defaultPrevented)return;
    if(ev.type==='auxclick'&&ev.button!==1)return;
    const a=anchorFromEvent(ev);if(!a||a.hasAttribute('download'))return;
    const tgt=String(a.getAttribute('target')||'').toLowerCase();
    if(!tgt||tgt==='_self')return;
    // Run after the page's link handler so it can cancel the navigation.
    ev.preventDefault();
    const raw=(a.getAttribute('href')||'').trim();
    const u=blankPopupUrl(raw)||raw==='#'?null:canonicalizeMaybeProxy(raw);
    // A static href="#" may already have been rewritten as a proxy URL.
    if(!u||(u.endsWith('#')&&u.slice(0,-1)===virtualUrl.split('#')[0]))return;
    if(tgt!=='_top'&&tgt!=='_parent'&&blockPlaybackPopup(virtualUrl,u,true))return;
    if(tgt!=='_top'&&tgt!=='_parent'&&(!ev.isTrusted||!claimPopupGesture()))return;
    topPost({type:'veyra:open',url:u,target:tgt,sessionId:SESSION_ID});
  }
  document.addEventListener('click',relayTargetLink);
  // A file link is a download, not a navigation. The page used to leave it to
  // the browser inside the frame, where the file landed with no record in
  // Veyra's Downloads list, so a visitor could not find what they had saved.
  // Hand the address and the page's own file name to the app, which fetches it
  // through the session and lists it.
  document.addEventListener('click',function(ev){
    try{
      if(!appEmbedded||!rootProxiedFrame()||ev.defaultPrevented||!ev.isTrusted)return;
      if(ev.button!==0||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey)return;
      const a=anchorFromEvent(ev);if(!a||!a.hasAttribute('download'))return;
      const raw=String(a.getAttribute('href')||'').trim();
      if(!raw||raw.charAt(0)==='#'||/^(?:javascript|mailto|tel|data|blob):/i.test(raw))return;
      const u=canonicalizeMaybeProxy(raw);if(!u)return;
      ev.preventDefault();
      topPost({type:'veyra:download',url:u,name:String(a.getAttribute('download')||'').slice(0,180),sessionId:SESSION_ID});
    }catch(e){}
  });
  // App-embedded root frame: a same-frame link click used to navigate the iframe
  // natively through a redirect hop, and the app's escape probe could mistake the
  // slow-booting new page for an escape and reload the OLD url (Roblox game tiles
  // bounced back to the home page). Hand the click to the app instead, which
  // loads the target straight through /api/view. Runs in the bubble phase so
  // SPA routers that handle the click themselves (preventDefault) are untouched.
  document.addEventListener('click',function(ev){
    try{
      if(!appLinkClick||!rootProxiedFrame()||ev.defaultPrevented||!ev.isTrusted)return;
      if(ev.button!==0||ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey)return;
      const a=anchorFromEvent(ev);if(!a||directElements.has(a)||a.hasAttribute('download'))return;
      const raw=String(a.getAttribute('href')||'').trim();
      if(!raw||raw.charAt(0)==='#'||/^(javascript|mailto|tel|data|blob):/i.test(raw))return;
      const tgt=String(a.getAttribute('target')||'').toLowerCase();
      if(tgt&&tgt!=='_self')return;
      const u=canonicalizeMaybeProxy(raw);if(!u)return;
      if(u.split('#')[0]===String(virtualUrl).split('#')[0])return;
      ev.preventDefault();
      topPost({type:'veyra:navigate',url:u,source:'link-click',sessionId:SESSION_ID});
    }catch{}
  });
  document.addEventListener('auxclick',relayTargetLink);
  document.addEventListener('submit',function(ev){
    const form=ev.target;if(!form)return;const method=String(form.method||'get').toUpperCase();
    const target=submitTarget(form,ev.submitter);if(!target)return;
    if(rootProxiedFrame()){
      const signInTarget=isSigninRedirect(target)?target:isSigninRedirect(virtualUrl)?virtualUrl:'';
      if(signInTarget){ev.preventDefault();ev.stopImmediatePropagation();topPost({type:'veyra:signin',url:signInTarget,sessionId:SESSION_ID,pageUrl:virtualUrl,source:'form-submit'});}
      return;
    }
    if(method==='GET'){
      ev.preventDefault();const fd=new FormData(form,ev.submitter||undefined);const u=new URL(target);for(const [k,v] of fd.entries()){if(typeof v==='string')u.searchParams.append(k,v)}emit('document-navigation',u.href);return;
    }
    if(method==='POST'){
      const fd=new FormData(form,ev.submitter||undefined);const entries=[];for(const [k,v] of fd.entries()){if(typeof v!=='string'){topPost({type:'veyra:unsupported',reason:'File uploads are not supported by the server proxy.'});return;}entries.push([k,v])}
      ev.preventDefault();topPost({type:'veyra:form',url:target,method:'POST',entries,sessionId:SESSION_ID});
    }
  },true);
  document.addEventListener('click',function(ev){if(rootProxiedFrame())return;try{const el=ev.target&&ev.target.closest?ev.target.closest('button[type=submit],input[type=submit],button[formaction]'):null;if(!el||el.disabled)return;const form=el.form;if(!form)return;if(String(form.method||'get').toUpperCase()!=='GET')return;if(submitTarget(form,el)){ev.preventDefault();ev.stopPropagation();emitGetForm(form,el,'form.click')}}catch{}},true);
  ${watchPlayer ? `watchNavigate=(${installWatchPlayer.toString()})(watchPlayer,directElements);` : ""}
  window.addEventListener('load',function(){
    try{const icon=document.querySelector('link[rel~=' + JSON.stringify('icon') + '],link[rel~=' + JSON.stringify('shortcut icon') + ']');let favicon=icon&&icon.getAttribute('href')||'';try{if(favicon.startsWith('/api/resource?url='))favicon=new URLSearchParams(favicon.split('?')[1]).get('url')||favicon;else favicon=new URL(favicon,virtualUrl).href}catch{}const title=document.title||new URL(virtualUrl).hostname;emit('document-navigation',virtualUrl,{title,favicon})}catch{emit('document-navigation',virtualUrl)}
  });
  try{history.replaceState(history.state,document.title,proxy('view',virtualUrl))}catch{}
})();</script>`;
  const withoutMetaCsp = String(html).replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, "");
  return withoutMetaCsp.replace(/<head([^>]*)>/i, (m, attrs) => `<head${attrs}>${code}`);
}
function protectInlineScriptBlocks(html) {
  const originals = [];
  const tokenized = String(html || "").replace(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi, (full, body) => {
    const token = `__VEYRA_INLINE_SCRIPT_${originals.length}_${crypto.randomBytes(6).toString("hex")}__`;
    originals.push({ token, body: String(body) });
    return full.slice(0, full.indexOf(">") + 1) + token + "</script>";
  });
  return { html: tokenized, originals };
}
function restoreInlineScriptBlocks(html, originals) {
  let out = String(html || "");
  for (const item of originals || []) out = out.split(item.token).join(item.body);
  return out;
}
function restoreAndRewriteInlineScriptBlocks(html, originals, base, sid = "") {
  let out = String(html || "");
  let isGeoFs = false;
  try { isGeoFs = /(^|\.)geo-fs\.com$/i.test(new URL(base).hostname); } catch {}
  for (const item of originals || []) {
    const body = isGeoFs ? rewriteJsText(item.body, base, sid) : item.body;
    out = out.split(item.token).join(body);
  }
  return out;
}
// Hotlink guards (for example the Pornhub family) compare location.href with a
// whitelist and send the frame to the real site when it is not on it. Behind
// the proxy the frame is always "hotlinked", and the real site refuses to be
// framed, so the page ends up blank. Drop those inline guards.
function stripHotlinkGuards(html) {
  if (!html || html.indexOf("hotlinkerredirects") < 0) return html;
  return html.replace(/<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?<\/script>/gi, (block) => block.indexOf("hotlinkerredirects") >= 0 ? "" : block);
}

function rewriteHtml(html, base, sid = "", watchPlayer = null) {
  html = stripHotlinkGuards(html);
  const protectedScripts = protectInlineScriptBlocks(html);
  const $ = cheerio.load(protectedScripts.html, { decodeEntities: false });
  const declaredBase = $("base[href]").first().attr("href");
  const effectiveBase = resolveNavigation(declaredBase, base) || base;
  // Warm candidates come from this document while its attributes still hold
  // the site's own URLs. They are used at the end of the function, after every
  // attribute has been rewritten into a proxy URL.
  const warmCandidates = extractWarmUrls(html, effectiveBase, sid, {
    $, inlineBodies: protectedScripts.originals.map(item => item.body)
  }).filter(item => item.priority >= 72);
  $("base").remove();
  $("meta[http-equiv]").filter((_, el) => String($(el).attr("http-equiv") || "").toLowerCase() === "content-security-policy").remove();
  $("a[href],area[href]").each((_, el) => { const u = resolveNavigation($(el).attr("href"), effectiveBase); if (u) $(el).attr("href", makeViewUrl(u, sid)); });
  for (const attr of ["data-href", "data-url", "data-action", "data-endpoint", "ping"]) {
    $(`[${attr}]`).each((_, el) => { const raw = $(el).attr(attr); const u = resolveNavigation(raw, effectiveBase) || resolveResource(raw, effectiveBase); if (u) $(el).attr(attr, makeResourceUrl(u, effectiveBase, sid)); });
  }
  $("form[action]").each((_, el) => {
    const raw = $(el).attr("action");
    const u = resolveNavigation(raw, effectiveBase);
    if (!u) return;
    const method = String($(el).attr("method") || "get").toUpperCase();
    
    
    
    
    
    $(el).attr("data-veyra-action", u);
    if (method === "POST") $(el).attr("action", makeViewUrl(u, sid));
    else $(el).attr("action", makeGetFormProxyAction(u, sid));
  });
  $("[formaction]").each((_, el) => {
    const raw = $(el).attr("formaction");
    const u = resolveNavigation(raw, effectiveBase);
    if (!u) return;
    $(el).attr("data-veyra-formaction", u);
    const parentForm = $(el).closest("form");
    const submitMethod = String(parentForm.attr("method") || "get").toUpperCase();
    
    
    
    
    
    $(el).attr("formaction", submitMethod === "POST" ? makeViewUrl(u, sid) : makeGetFormProxyAction(u, sid));
  });
  $("iframe[src]").each((_, el) => { const u = resolveNavigation($(el).attr("src"), effectiveBase); if (u) $(el).attr("src", makeViewUrl(u, sid)); });
  $("object[data]").each((_, el) => { const u = resolveResource($(el).attr("data"), effectiveBase); if (u) $(el).attr("data", makeResourceUrl(u, effectiveBase, sid)); });
  $("link[href]").each((_, el) => {
    const rel = String($(el).attr("rel") || "").toLowerCase();
    if (rel.includes("canonical")) return;
    const raw = $(el).attr("href"); const u = resolveResource(raw, effectiveBase); if (!u) return;
    // Script preloads keep the same-origin path form as the <script> tags they
    // preload, so the preloader and the parser hit one URL (and Turbopack's
    // head-manifest processing sees native paths).
    if ((rel.includes("preload") || rel.includes("modulepreload")) && String($(el).attr("as") || "").toLowerCase() === "script") {
      // /cdn-cgi/ preloads must be proxied like their <script> partners —
      // the proxy host's own Cloudflare edge answers path-form /cdn-cgi/.
      try { const lu = new URL(u); if (lu.origin === new URL(effectiveBase).origin && !/^\/cdn-cgi\//i.test(lu.pathname)) { $(el).attr("href", lu.pathname + lu.search); $(el).removeAttr("crossorigin"); if ($(el).attr("integrity")) $(el).removeAttr("integrity"); return; } } catch {}
    }
    $(el).attr("href", makeResourceUrl(u, effectiveBase, sid)); $(el).removeAttr("crossorigin"); if ($(el).attr("integrity")) $(el).removeAttr("integrity");
  });
  $("script[src]").each((_, el) => {
    const rawSrc = $(el).attr("src");
    const u = resolveResource(rawSrc, effectiveBase);
    if (!u) return;
    // CesiumJS builds its Assets/ base from the last <script> whose src ends
    // in "Cesium.js". Once rewritten to /api/resource?url=..., that src no
    // longer matches the regex, so buildModuleUrl falls back to
    // location.origin + "/" + undefined. Set CESIUM_BASE_URL to the real
    // script's parent path before Cesium loads so the proxy URL never leaks
    // into the path.
    if (/Cesium\.js(?:\?|#|$)/i.test(String(rawSrc || ""))) {
      try { const cesiumBase = new URL(".", u).href; $(`<script>window.CESIUM_BASE_URL = ${JSON.stringify(cesiumBase)};</script>`).insertBefore(el); } catch {}
    }
    // Same-origin scripts keep their original path (e.g. /_next/static/chunks/x.js).
    // Framework runtimes like Turbopack key chunk registrations by the raw src
    // attribute and recompute chunk keys from it; /api/resource?url=... proxy
    // URLs break that key match and hydration silently hangs (browser.lol).
    // Path-form srcs match the runtime's expectations natively, and the
    // escaped-path fallback middleware resolves them against the referring
    // document's virtual page URL and session.
    let scriptUrl = null;
    // /cdn-cgi/ (Cloudflare challenge platform) scripts are proxied, never
    // left in path form: the proxy host's own Cloudflare edge would serve its
    // own copy of /cdn-cgi/ and the site's managed challenge would break.
    try { const su = new URL(u); if (su.origin === new URL(effectiveBase).origin && !/^\/cdn-cgi\//i.test(su.pathname)) scriptUrl = su; } catch {}
    $(el).attr("src", scriptUrl ? scriptUrl.pathname + scriptUrl.search : makeResourceUrl(u, effectiveBase, sid));
    $(el).removeAttr("crossorigin");
    if ($(el).attr("integrity")) $(el).removeAttr("integrity");
  });
  // Rewrite a parser-loaded <video src> just like <source src>. The runtime
  // cannot reliably catch loads the browser starts while parsing the document.
  for (const tag of ["img", "source", "audio", "video", "input", "embed"]) {
    $(`${tag}[src]`).each((_, el) => { const u = resolveResource($(el).attr("src"), effectiveBase); if (u) $(el).attr("src", makeResourceUrl(u, effectiveBase, sid)); });
  }
  // Several large sites (including GeoFS) defer script loading through
  // data-deferredsrc or a loader-specific dest attribute. Those URLs bypass
  // the normal script[src] rewrite and otherwise resolve against Veyra's own
  // /api/view document instead of the website.
  // GeoFS uses data-deferredsrc on both scripts and lazy images. Rewrite the
  // whole attribute family or image URLs resolve against Veyra's origin.
  $("[data-deferredsrc]").each((_, el) => {
    const raw = $(el).attr("data-deferredsrc"); const u = resolveResource(raw, effectiveBase);
    if (!u) return;
    // Same CESIUM_BASE_URL treatment for deferred-loaded Cesium scripts.
    if (/Cesium\.js(?:\?|#|$)/i.test(String(raw || ""))) {
      try { const cesiumBase = new URL(".", u).href; $(`<script>window.CESIUM_BASE_URL = ${JSON.stringify(cesiumBase)};</script>`).insertBefore(el); } catch {}
    }
    $(el).attr("data-deferredsrc", makeResourceUrl(u, effectiveBase, sid));
  });
  $("script[dest]").each((_, el) => {
    const raw = $(el).attr("dest"); const u = resolveResource(raw, effectiveBase);
    if (!u) return;
    // Same CESIUM_BASE_URL treatment for dest-loaded Cesium scripts.
    if (/Cesium\.js(?:\?|#|$)/i.test(String(raw || ""))) {
      try { const cesiumBase = new URL(".", u).href; $(`<script>window.CESIUM_BASE_URL = ${JSON.stringify(cesiumBase)};</script>`).insertBefore(el); } catch {}
    }
    $(el).attr("dest", makeResourceUrl(u, effectiveBase, sid));
  });
  $("video[poster]").each((_, el) => { const u = resolveResource($(el).attr("poster"), effectiveBase); if (u) $(el).attr("poster", makeResourceUrl(u, effectiveBase, sid)); });
  $("track[src]").each((_, el) => { const u = resolveResource($(el).attr("src"), effectiveBase); if (u) $(el).attr("src", makeResourceUrl(u, effectiveBase, sid)); });
  
  
  
  $("use, image").each((_, el) => {
    const rawHref = $(el).attr("href");
    const rawXlink = $(el).attr("xlink:href");
    const attr = rawHref != null ? "href" : (rawXlink != null ? "xlink:href" : null);
    if (!attr) return;
    const u = resolveResource($(el).attr(attr) || "", effectiveBase);
    if (u) $(el).attr(attr, makeResourceUrl(u, effectiveBase, sid));
  });
  $("[imagesrcset]").each((_, el) => $(el).attr("imagesrcset", rewriteSrcset($(el).attr("imagesrcset"), effectiveBase, sid)));
  for (const attr of ["data-src", "data-original", "data-lazy-src"]) {
    $(`[${attr}]`).each((_, el) => { const u = resolveResource($(el).attr(attr), effectiveBase); if (u) $(el).attr(attr, makeResourceUrl(u, effectiveBase, sid)); });
  }
  $(`[data-srcset]`).each((_, el) => $(el).attr("data-srcset", rewriteSrcset($(el).attr("data-srcset"), effectiveBase, sid)));
  $("track[src]").each((_, el) => { const u = resolveResource($(el).attr("src"), effectiveBase); if (u) $(el).attr("src", makeResourceUrl(u, effectiveBase, sid)); });
  $("[srcset]").each((_, el) => $(el).attr("srcset", rewriteSrcset($(el).attr("srcset"), effectiveBase, sid)));
  
  
  
  $("meta[name]").filter((_, el) => String($(el).attr("name") || "").toLowerCase() === "referrer").remove();
  $("meta[http-equiv='refresh'],meta[http-equiv='Refresh']").each((_, el) => {
    const raw = $(el).attr("content") || ""; const m = raw.match(/^(\s*\d+\s*;\s*url\s*=\s*)(.+)$/i); if (!m) return;
    const u = resolveNavigation(m[2].trim().replace(/^['"]|['"]$/g, ""), effectiveBase); if (u) $(el).attr("content", `${m[1]}${makeViewUrl(u, sid)}`);
  });
  // Inline CSS requests belong to the page's proxy session as well.
  $("style").each((_, el) => $(el).html(rewriteCssText($(el).html() || "", effectiveBase, sid)));
  $("[style]").each((_, el) => $(el).attr("style", rewriteCssText($(el).attr("style") || "", effectiveBase, sid)));

  
  
  const preloadCandidates = warmCandidates;
  if (preloadCandidates.length) {
    const preloadMarkup = criticalPreloadHtml(preloadCandidates, effectiveBase, sid);
    if (preloadMarkup) $("head").first().prepend(preloadMarkup);
  }

  return injectRuntime(restoreAndRewriteInlineScriptBlocks($.html(), protectedScripts.originals, effectiveBase, sid), base, sid, watchPlayer);
}

const SEARCH_STOP_WORDS = new Set([
  "a","an","and","are","as","at","be","by","for","from","has","have","how","in","is","it","of","on","or","that","the","this","to","was","what","when","where","which","who","why","with","you","your"
]);
function tokenizeSearch(value) {
  return unicodeWords(value).filter(x => !SEARCH_STOP_WORDS.has(x));
}
function parseSearchQuery(query) {
  const input = String(query || "").trim();
  const raw = input.slice(0, CFG.maxSearchQueryChars);
  const siteScope = parseSiteScope(input);
  const source = siteScope.text.slice(0, CFG.maxSearchQueryChars);
  const phrases = [];
  const stripped = source.replace(/"([^\"]{1,160})"/g, (_, phrase) => { phrases.push(normalizeSearchText(phrase.trim())); return " "; });
  const filters = { site: siteScope.include.at(-1) || "", intitle: "", inurl: "" };
  const negative = [];
  const positiveRaw = [];
  for (const part of stripped.split(/\s+/).filter(Boolean)) {
    if (/^intitle:[^\s]+$/i.test(part)) filters.intitle = normalizeSearchText(part.slice(8));
    else if (/^inurl:[^\s]+$/i.test(part)) filters.inurl = normalizeSearchText(part.slice(6));
    else if (/^-[^\s-]+$/.test(part)) negative.push(...tokenizeSearch(part.slice(1)));
    else positiveRaw.push(part);
  }
  let terms = tokenizeSearch(positiveRaw.join(" "));
  for (const phrase of phrases) terms.push(...tokenizeSearch(phrase));
  terms = [...new Set(terms)].slice(0, CFG.maxSearchQueryTerms);
  const negativeTerms = [...new Set(negative)].slice(0, CFG.maxSearchQueryTerms);
  const normalizedPhrases = [...new Set(phrases)].filter(Boolean).slice(0, 8);
  return { raw, terms, negativeTerms, phrases: normalizedPhrases, filters, siteScope };
}
function searchFieldHas(doc, field, term) { return normalizeSearchText(doc[field]).includes(term); }
function removeIndexedDocument(doc) {
  if (!doc?.termFreq) return;
  for (const term of doc.termFreq.keys()) {
    const postings = invertedIndex.get(term);
    if (postings) {
      postings.delete(doc.url);
      if (!postings.size) invertedIndex.delete(term);
    }
    const count = (termCounts.get(term) || 0) - 1;
    if (count > 0) termCounts.set(term, count); else termCounts.delete(term);
  }
  void mongoStore.deleteSearchDocument(doc.url);
}
function extractPageMeta(text, url) {
  const $ = cheerio.load(String(text || ""), { decodeEntities: false });
  $("script,style,noscript,template").remove();
  const title = String($("title").first().text() || $("h1").first().text() || "").replace(/\s+/g, " ").trim().slice(0, 300) || hostOf(url);
  const description = String($("meta[name='description'],meta[property='og:description']").first().attr("content") || "").replace(/\s+/g, " ").trim().slice(0, 600);
  const headings = String($("h1,h2,h3").map((_, el) => $(el).text()).get().join(" | ") || "").replace(/\s+/g, " ").trim().slice(0, 1200);
  // Preserve word boundaries between adjacent HTML blocks (notably headings
  // followed by paragraphs), without splitting inline formatting.
  $("h1,h2,h3,h4,h5,h6,p,li,br,dt,dd,td,th,div,section").after(" ");
  const bodyText = String($("main,article").first().text() || $("body").text() || "").replace(/\s+/g, " ").trim().slice(0, CFG.maxIndexTextChars);
  const textContent = (description ? `${description} ` : "") + bodyText;
  const snippet = description || bodyText.slice(0, 600) || title;
  let favicon = "";
  const rawIcon = $("link[rel~='icon'],link[rel='shortcut icon']").first().attr("href");
  if (rawIcon) favicon = resolveResource(rawIcon, url) || "";
  const canonical = resolveNavigation($("link[rel='canonical']").attr("href"), url);
  const lang = languageTag($("html").attr("lang") || $("html").attr("xml:lang"));
  const allText = `${title} ${headings} ${textContent} ${url}`;
  const termFreq = new Map();
  for (const term of tokenizeSearch(allText)) termFreq.set(term, (termFreq.get(term) || 0) + 1);
  return {
    title, description, headings, snippet, text: bodyText.slice(0, CFG.maxIndexTextChars), favicon, canonical, lang,
    host: hostOf(canonical || url), path: pathOf(canonical || url), wordCount: Math.max(1, tokenizeSearch(bodyText).length), termFreq
  };
}
function addIndexedDocument(doc) {
  const key = doc.url;
  searchIndex.set(key, doc);
  for (const [term, tf] of doc.termFreq.entries()) {
    let postings = invertedIndex.get(term);
    if (!postings) { postings = new Map(); invertedIndex.set(term, postings); }
    postings.set(key, tf);
    termCounts.set(term, (termCounts.get(term) || 0) + 1);
  }
  while (searchIndex.size > CFG.maxIndexDocs) {
    const oldest = [...searchIndex.values()].sort((a,b) => Date.parse(a.indexedAt || 0) - Date.parse(b.indexedAt || 0))[0];
    if (!oldest) break;
    removeIndexedDocument(oldest); searchIndex.delete(oldest.url);
  }
}
function indexDocument(url, text, precomputedMeta = null) {
  try {
    const meta = precomputedMeta || extractPageMeta(text, url);
    const candidateCanonical = normalizeUrl(meta.canonical || url) || url;
    const canonical = sameOrigin(candidateCanonical, url) ? candidateCanonical : url;
    const existing = searchIndex.get(canonical);
    if (existing) removeIndexedDocument(existing);
    const doc = {
      url: canonical,
      title: meta.title,
      description: meta.description,
      headings: meta.headings,
      snippet: meta.snippet,
      text: meta.text,
      favicon: meta.favicon,
      displayUrl: canonical,
      source: "veyra-index",
      lang: meta.lang,
      host: meta.host,
      path: meta.path,
      wordCount: meta.wordCount,
      searchImages: meta.searchImages || [],
      indexedAt: now(),
      termFreq: meta.termFreq
    };
    addIndexedDocument(doc);
    void mongoStore.upsertSearchDocument(doc);
    invalidateSearchCaches();
    return doc;
  } catch (e) {
    serverLog("warn", "SEARCH", `Indexing failed for ${url}: ${e.message}`);
    return null;
  }
}
function indexNeuralPage(page, query = "") {
  const url = normalizeUrl(page?.url);
  if (!url || page.indexable === false) return null;
  const searchImages = isReferenceImageSource(url) && Array.isArray(page.images) ? page.images.slice(0, 20) : [];
  if ((!page.text || page.text.length < 80) && !searchImages.length) return null;
  const title = String(page.title || hostOf(url)).replace(/\s+/g, " ").trim().slice(0, 300);
  const headings = Array.isArray(page.headings) ? page.headings.join(" | ").replace(/\s+/g, " ").trim().slice(0, 1200) : "";
  const description = String(page.metadata?.description || page.metadata?.["og:description"] || "").replace(/\s+/g, " ").trim().slice(0, 600);
  const text = String(page.text || "")
    .replace(/\b(?:jump to content|main menu|move to sidebar|hide navigation|search search|appearance|donate|contribute|help learn to edit|community portal|recent changes|upload file|special pages|add to word list|audio player|play pronunciation|cookie settings)\b/gi, " ")
    .replace(/\s+/g, " ").trim().slice(0, CFG.maxIndexTextChars);
  const termFreq = new Map();
  for (const term of tokenizeSearch(`${title} ${headings} ${description} ${text} ${url} ${searchImages.map(image => image.title).join(" ")}`)) termFreq.set(term, (termFreq.get(term) || 0) + 1);
  const doc = indexDocument(url, text, {
    title, description, headings, snippet: description || text.slice(0, 600), text,
    favicon: "", canonical: url, lang: page.language || "", host: hostOf(url), path: pathOf(url),
    wordCount: Math.max(1, tokenizeSearch(text).length), termFreq, searchImages
  });
  if (doc) {
    doc.indexedBy = "neural-crawler";
    doc.sourceQuery = String(query || "").slice(0, CFG.maxSearchQueryChars);
    doc.neuralScore = Number(page.score || 0);
    doc.queryRelevance = Number(page.queryRelevance || 0);
    doc.contentHash = crypto.createHash("sha1").update(text).digest("hex");
    void mongoStore.upsertSearchDocument(doc);
  }
  return doc;
}
function invalidateSearchCaches() { searchCache.clear(); }
function makeSearchSnippet(doc, parsed) {
  const source = String(doc.snippet || doc.text || doc.description || doc.title || "").replace(/\s+/g, " ").trim();
  if (!source) return "No description available.";
  const hay = source.toLocaleLowerCase();
  const hit = parsed.terms.map(t => hay.indexOf(t)).filter(x => x >= 0).sort((a,b) => a-b)[0];
  if (hit == null || hit < 80) return source.slice(0, 260) + (source.length > 260 ? "…" : "");
  const start = Math.max(0, hit - 90), end = Math.min(source.length, start + 300);
  return `${start > 0 ? "…" : ""}${source.slice(start, end)}${end < source.length ? "…" : ""}`;
}
function localSearch(query, offset, limit, options = {}) {
  const parsed = parseSearchQuery(query);
  const N = searchIndex.size;
  if (!N || (options.requireTerms && !parsed.terms.length)) return { total: 0, results: [], indexSize: N, terms: parsed.terms, filters: parsed.filters };
  // Day buckets keep millisecond timing from reordering otherwise tied pages
  // between feed requests; the final URL comparison breaks exact ties.
  const dayMs = 86_400_000, rankingDay = Math.floor(Date.now() / dayMs);
  const candidateScores = new Map();
  const k1 = 1.35, b = 0.75;
  let avgLen = 0;
  for (const doc of searchIndex.values()) avgLen += doc.wordCount || 1;
  avgLen = Math.max(1, avgLen / N);
  const candidateUrls = new Set();
  if (parsed.terms.length) {
    for (const term of parsed.terms) {
      for (const url of (invertedIndex.get(term)?.keys() || [])) candidateUrls.add(url);
    }
  } else {
    for (const doc of [...searchIndex.values()].sort((a,b) => Date.parse(b.indexedAt || 0) - Date.parse(a.indexedAt || 0)).slice(0, 5000)) candidateUrls.add(doc.url);
  }
  for (const url of candidateUrls) {
    const doc = searchIndex.get(url); if (!doc) continue;
    if (options.privacy && !allowsSearchResult(options.privacy, doc)) continue;
    if (options.onlyWithImages && !doc.searchImages?.length) continue;
    if (options.onlyWatchPages && !indexedWatchPage(doc.url)) continue;
    if (options.onlyIndianProducts && !isIndianProductUrl(doc.url)) continue;
    if (!allowsSiteUrl(parsed.siteScope, doc.url)) continue;
    if (parsed.filters.intitle && !searchFieldHas(doc, "title", parsed.filters.intitle)) continue;
    if (parsed.filters.inurl && !searchFieldHas(doc, "url", parsed.filters.inurl)) continue;
    if (parsed.negativeTerms.some(term => doc.termFreq.has(term) || searchFieldHas(doc, "url", term))) continue;
    if (options.topical && parsed.terms.length) {
      const matched = parsed.terms.filter(term => doc.termFreq.has(term));
      if (matched.length < minimumMatches(parsed.terms.length) || parsed.terms.some(term => /\d/.test(term) && !doc.termFreq.has(term))) continue;
      const headingWords = new Set(tokenizeSearch(`${doc.title} ${doc.headings} ${doc.url}`));
      if (!matched.some(term => headingWords.has(term)) && !(parsed.terms.length > 1 &&
        ` ${tokenizeSearch(`${doc.description} ${doc.text}`).join(" ")} `.includes(` ${parsed.terms.join(" ")} `))) continue;
    }
    let score = 0;
    for (const term of parsed.terms) {
      const postings = invertedIndex.get(term); const tf = postings?.get(doc.url) || 0; const df = postings?.size || 0;
      if (!tf || !df) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const dl = doc.wordCount || 1;
      const denom = tf + k1 * (1 - b + b * dl / avgLen);
      score += idf * ((tf * (k1 + 1)) / denom);
      if (searchFieldHas(doc, "title", term)) score += 3.5 * idf;
      if (searchFieldHas(doc, "headings", term)) score += 1.8 * idf;
      if (searchFieldHas(doc, "url", term)) score += 1.2 * idf;
      if (searchFieldHas(doc, "description", term)) score += 0.9 * idf;
    }
    for (const phrase of parsed.phrases) {
      const phraseText = normalizeSearchText(`${doc.title} ${doc.headings} ${doc.text} ${doc.description}`);
      if (phraseText.includes(phrase)) score += 7;
    }
    if (!parsed.terms.length && (doc.title || doc.description)) score += 0.05;
    const indexedAt = Date.parse(doc.indexedAt);
    const ageDays = Number.isFinite(indexedAt) ? Math.max(0, rankingDay - Math.floor(indexedAt / dayMs)) : 0;
    score += 0.25 / (1 + ageDays);
    if (score > 0) candidateScores.set(doc.url, score);
  }
  const ranked = [...candidateScores.entries()].map(([url, score]) => {
    const neural = neuralModel.scoreUrl(url, { type: "html", internal: true });
    const regionalBoost = india(options.region) ? indiaAffinity(searchIndex.get(url)) : 0;
    return [url, score * (1 + regionalBoost * 0.16) + (neural - 0.5) * 0.35, neural];
  }).sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = ranked.length;
  const results = ranked.slice(offset, offset + limit).map(([url, score, neuralScore]) => {
    const doc = searchIndex.get(url);
    return {
      title: doc.title, url: doc.url, snippet: makeSearchSnippet(doc, parsed), displayUrl: doc.displayUrl,
      favicon: doc.favicon || searchFavicon(doc.url), source: "veyra-index", score: Number(score.toFixed(4)), neuralScore: Number(neuralScore.toFixed(4)),
      indexedAt: doc.indexedAt, lang: doc.lang, domain: doc.host,
      ...(options.includeText ? { canonicalUrl: doc.url, contentText: String(doc.text || "").slice(0, Math.max(1000, Math.min(60000, Number(options.maxTextChars) || 30000))), description: doc.description || "", headings: doc.headings || "" } : {})
    };
  });
  return { total, results, indexSize: N, terms: parsed.terms, filters: parsed.filters };
}
// Do not turn the public Images tab into an unfiltered index of arbitrary
// third-party imagery. Crawl metadata for other sites is not surfaced here.
function isReferenceImageSource(url) {
  let host;
  try { const u = new URL(url); if (u.protocol !== "https:" || u.port) return false; host = u.hostname; } catch { return false; }
  return ["nasa.gov", "noaa.gov", "usgs.gov", "si.edu", "nhm.ac.uk", "esa.int"]
    .some(domain => host === domain || host.endsWith(`.${domain}`));
}
function localVideoSearch(query, offset, limit, region) {
  return localSearch(query, offset, limit, { region, onlyWatchPages: true, requireTerms: !parseSiteScope(query).include.length, topical: true });
}
function localImageSearch(query, region) {
  const parsed = parseSearchQuery(query);
  if ((!parsed.terms.length && !parsed.siteScope.include.length) || parsed.siteScope.invalid) return [];
  const { results } = localSearch(query, 0, 40, { region, onlyWithImages: true });
  const feeds = results.filter(page => isReferenceImageSource(page.url)).map(page => {
    const candidates = [];
    for (const item of searchIndex.get(page.url)?.searchImages || []) {
      const url = publicImageUrl(item.url, page.url);
      if (!url || !isReferenceImageSource(url)) continue;
      const title = item.title || page.title;
      let path = new URL(url).pathname;
      try { path = decodeURIComponent(path); } catch {}
      const words = new Set(tokenizeSearch(`${item.title || (item.primary ? page.title : "")} ${path.replace(/[-_]/g, " ")}`));
      if (parsed.terms.length && !parsed.terms.some(term => words.has(term))) continue;
      candidates.push({ url, imageUrl: url, sourcePageUrl: page.url, source: hostOf(page.url), thumbnail: url, title, snippet: page.title });
    }
    return candidates;
  });
  // A single long article must not use up every slot before other publishers.
  const images = [], seen = new Set();
  for (let i = 0; i < 20; i++) for (const feed of feeds) {
    if (!feed[i]) continue;
    const id = imageIdentity(feed[i].imageUrl);
    if (seen.has(id)) continue;
    seen.add(id);
    images.push(feed[i]);
    if (images.length === 24) return images;
  }
  return images;
}
function localSearchSuggestions(query, limit = 8) {
  const typed = String(query || "").trimStart().slice(0, CFG.maxSearchQueryChars);
  if (!typed.trim() || parseSiteScope(typed).active || /[\u0000-\u001f\u007f]/.test(typed)) return [];
  const fragment = /[\p{L}\p{M}\p{N}'’-]+$/u.exec(typed);
  if (!fragment && !typed.endsWith(" ")) return [];
  const prefix = normalizeSearchText(fragment?.[0] || "");
  const lead = fragment ? typed.slice(0, fragment.index) : typed;
  const context = [...new Set(tokenizeSearch(lead))].slice(-4);
  const anchors = context.map(term => invertedIndex.get(term)).filter(Boolean).sort((a,b) => a.size - b.size);
  if (!prefix && !anchors.length) return [];
  const nearby = new Map();
  const nextWord = context.at(-1);
  let visited = 0;
  for (const [url] of anchors[0] || []) {
    if (++visited > 100) break;
    if (!anchors.every(postings => postings.has(url))) continue;
    const doc = searchIndex.get(url);
    for (const field of [doc?.title, doc?.headings, doc?.description]) {
      const words = tokenizeSearch(field);
      const found = new Map();
      for (let i = 0; i < words.length; i++) {
        const term = words[i];
        if (term !== prefix && term.startsWith(prefix) && !context.includes(term)) {
          found.set(term, Math.max(found.get(term) || 0, nextWord && words[i - 1] === nextWord ? 4 : 1));
        }
      }
      for (const [term, weight] of found) nearby.set(term, (nearby.get(term) || 0) + weight);
    }
  }
  const source = prefix ? [...termCounts.keys()].filter(term => term !== prefix && term.startsWith(prefix) && !context.includes(term)) : [...nearby.keys()];
  return source.sort((a,b) => (nearby.get(b) || 0) - (nearby.get(a) || 0) || (termCounts.get(b) || 0) - (termCounts.get(a) || 0) || a.localeCompare(b))
    .slice(0, limit).map(term => `${lead}${term}`);
}
function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let left = prev[0]; prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j], cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, left + cost); left = above;
    }
  }
  return prev[b.length];
}
function correctSearchQuery(query) {
  const original = String(query || "").trim().slice(0, CFG.maxSearchQueryChars);
  const dictionary = new Set([...termCounts.keys(), ..."university javascript browser search information technology science history definition example domains youtube reddit twitter".split(/\s+/)]);
  const words = original.split(/(\s+)/);
  let changed = false;
  const corrected = words.map(part => {
    if (!/^[A-Za-z]{4,}$/.test(part)) return part;
    const lower = part.toLowerCase(); if (dictionary.has(lower)) return part;
    const candidates = [...dictionary].filter(x => Math.abs(x.length - lower.length) <= 2);
    let best = null, bestDistance = 3;
    for (const candidate of candidates) { const d = editDistance(lower, candidate); if (d < bestDistance) { best = candidate; bestDistance = d; } }
    if (!best) return part;
    changed = true; return /^[A-Z]/.test(part) ? best[0].toUpperCase() + best.slice(1) : best;
  }).join("");
  return { original, corrected: changed ? corrected : original, changed };
}
function searchIndexStats() {
  const domains = new Set([...searchIndex.values()].map(d => d.host).filter(Boolean));
  const latest = [...searchIndex.values()].sort((a,b) => Date.parse(b.indexedAt || 0) - Date.parse(a.indexedAt || 0))[0];
  return { documents: searchIndex.size, terms: invertedIndex.size, domains: domains.size, latestIndexedAt: latest?.indexedAt || null, seeds: CFG.indexSeeds.length, provider: "veyra-index" };
}


function decodeUrlEntities(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}
function sanitizeDiscoveredUrl(rawUrl, base) {
  let raw = decodeUrlEntities(String(rawUrl ?? "").trim());
  if (!raw) return null;
  raw = raw.replace(/^[\"'`([{]+/, "").replace(/[\"'`\])},;]+$/, "").trim();
  if (!raw || raw.length > CFG.maxDiscoveredUrlLength) return null;
  if (/\s/.test(raw)) return null;
  if (CFG.filterTemplateUrls && /(?:\$\{|\{\{|\}\}|<%|%>|\{[^}]*\}|\bundefined\b|\bnull\b)/i.test(raw)) return null;
  if (/^(?:javascript|data|blob|mailto|tel|about):/i.test(raw)) return null;
  const u = normalizeUrl(raw, base);
  if (!u) return null;
  try {
    const parsed = new URL(u);
    const host = parsed.hostname.toLowerCase();
    if (/\.(?:corp\.goog|corp\.google|internal|local)$/i.test(host)) return null;
    if (host === "localhost" || host === "metadata.google.internal") return null;
    if (/^(?:0|127\.)/.test(host)) return null;
    if (parsed.username || parsed.password) return null;
    
    if (CFG.filterTemplateUrls) {
      const href = parsed.href;
      if (/[?&](?:id|q|url|query|callback|next|redirect)=(?:$|undefined|null)$/i.test(href)) return null;
    }
    return parsed.href;
  } catch { return null; }
}
function lowValueThirdPartyHost(url) {
  if (!CFG.skipLowValueThirdParty) return false;
  const host = hostOf(url).replace(/^www\./, "");
  return /^(?:googletagmanager\.com|google-analytics\.com|doubleclick\.net|connect\.facebook\.net|static\.hotjar\.com|segment\.io)$/.test(host);
}

function addLink(job, rawUrl, hint, source, reason = "discovered") {
  if (job.collector) {
    
    if (job.links.length >= CFG.maxLinks || rawUrl == null) return false;
    const k = `${rawUrl}\u0000${hint}\u0000${source}`;
    if (job.seen.has(k)) return false;
    job.seen.add(k); job.links.push([String(rawUrl), hint, source || null, reason]);
    return true;
  }
  const u = sanitizeDiscoveredUrl(rawUrl, source || job.root); if (!u) return false;
  const type = typeFor(u, hint);
  const internal = crawlOriginAllowed(job, u);
  if (!internal && lowValueThirdPartyHost(u)) {
    const existing = job.links.find(x => x.url === u);
    if (existing) return true;
    
    
    const record = { url: u, path: pathOf(u), type, source: source || job.root, internal: false, captured: false, requestedUrl: u, redirectChain: [], priority: -100, reason: "third-party-skipped" };
    if (job.links.length < CFG.maxLinks) { job.links.push(record); job.counts.links += 1; }
    return true;
  }
  if (!internal && type !== "html") {
    job.crossOriginResources = job.crossOriginResources || 0;
    if (job.crossOriginResources >= CFG.maxCrossOriginResources) return true;
    job.crossOriginResources += 1;
  }
  const key = linkKey(type, u);
  if (job.discovered.has(key) || job.links.length >= CFG.maxLinks) return false;
  job.discovered.add(key);
  const priority = crawlPriority(u, type === "html" ? "html" : type, reason);
  const record = { url: u, path: pathOf(u), type, source: source || job.root, internal, captured: false, requestedUrl: u, redirectChain: [], priority, reason };
  job.links.push(record); job.counts.links += 1;

  
  
  if (type === "html" && !internal) return true;
  if (type === "html") {
    
    
    
    if (job.pageAccelerator && u !== job.root) return true;
    if (job.pagesDiscovered >= CFG.maxPages || (sameOrigin(u, job.root) && !robotsAllowed(u, job.robots))) return true;
    job.pagesDiscovered += 1;
    job.pageFrontier.add({ url: u, type, source: source || null, reason, priority }, priority, key);
    return true;
  }
  const resourceCeiling = job.pageAccelerator ? Math.min(CFG.maxResources, CFG.crawlerPageMaxResources) : CFG.maxResources;
  if (job.resourcesScheduled >= resourceCeiling) return true;
  job.resourcesScheduled += 1;
  const critical = ["preload", "modulepreload", "render-critical", "critical-image", "browser-network", "api"].includes(String(reason).toLowerCase()) ||
    (type === "css" && /(stylesheet)/i.test(String(reason))) ||
    (type === "js" && /(script|module)/i.test(String(reason)));
  const item = { url: u, type, source: source || null, reason, priority, critical };
  const frontier = critical && job.criticalResourceFrontier.size < CFG.criticalResourceBudget ? job.criticalResourceFrontier : job.resourceFrontier;
  frontier.add(item, priority + (critical ? 180 : 0), key);
  return true;
}
function discoverCss(job, text, base) {
  const src = String(text || "");
  let m;
  const urlRe = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;
  while ((m = urlRe.exec(src))) addLink(job, m[2], "asset", base, "css-url");
  const importRe = /@import\s+(?:url\(\s*)?(["'])([^"']+)\1/gi;
  while ((m = importRe.exec(src))) addLink(job, m[2], "css", base, "css-import");
}
function discoverJsonUrls(job, text, base) {
  const src = String(text || "").slice(0, CFG.maxJsonUrlDiscovery * 80);
  let found = 0;
  const addCandidate = (raw, hint = "data", reason = "json-discovered") => {
    if (found >= CFG.maxJsonUrlDiscovery) return;
    const value = String(raw || "").trim().replace(/^['"]|['"]$/g, "");
    if (!value || /^data:|^blob:/i.test(value)) return;
    const likely = /^https?:\/\//i.test(value) || /^\/\//.test(value) || /^\/(?:api|graphql|trpc|_next|wp-json|rest|rpc|v\d+|search)(?:\/|\?|$)/i.test(value) || /^(?:\.\.?\/)/.test(value);
    if (!likely) return;
    const before = job.links.length;
    addLink(job, value, hint, base, reason);
    if (job.links.length !== before) found += 1;
  };
  
  
  try {
    const parsed = JSON.parse(src);
    const walk = (value, depth = 0, keyHint = "") => {
      if (found >= CFG.maxJsonUrlDiscovery || depth > 8) return;
      if (typeof value === "string") {
        const hint = /image|logo|icon|thumbnail|poster|avatar/i.test(keyHint) ? "image" : /video|audio|media|stream/i.test(keyHint) ? "media" : /css|style/i.test(keyHint) ? "css" : /script|js|module/i.test(keyHint) ? "js" : /url|href|link|page|canonical|alternate|endpoint|api/i.test(keyHint) ? "html" : "data";
        addCandidate(value, hint, /api|endpoint|graphql|trpc/i.test(keyHint) ? "api" : "json-discovered");
      } else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1, keyHint);
      else if (value && typeof value === "object") for (const [k, v] of Object.entries(value).slice(0, 500)) walk(v, depth + 1, k);
    };
    walk(parsed, 0, "root");
  } catch {}
  
  for (const m of src.matchAll(/(?:"|'|`)(https?:\/\/[^"'`\s<>\\]+|\/\/(?:[^"'`\s<>\\]+)|\/(?:api|graphql|trpc|_next|wp-json|rest|rpc|v\d+)(?:[^"'`\s<>\\]*))(?:"|'|`)/gi)) {
    addCandidate(m[1], /\/images?\//i.test(m[1]) ? "image" : /\/api\/|graphql|trpc/i.test(m[1]) ? "data" : typeFor(m[1]));
    if (found >= CFG.maxJsonUrlDiscovery) break;
  }
}
function discoverJs(job, text, base) {
  const src = String(text || "");
  const patterns = [
    /\bimport\s*\(\s*["'`]([^"'`]+)["'`]/g,
    /\bimport\s+(?:[^"'`]+?\s+from\s+)?["'`]([^"'`]+)["'`]/g,
    /\bexport\s+[^"'`]*?\s+from\s+["'`]([^"'`]+)["'`]/g,
    /\bfetch\s*\(\s*["'`]([^"'`]+)["'`]/g,
    /\b(?:axios|got|request)\.(?:get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]/gi,
    /\b(?:new\s+)?EventSource\s*\(\s*["'`]([^"'`]+)["'`]/gi,
    /\bsendBeacon\s*\(\s*["'`]([^"'`]+)["'`]/gi,
    /\bXMLHttpRequest\b[\s\S]{0,160}?\.open\s*\(\s*["'`][A-Z]+["'`]\s*,\s*["'`]([^"'`]+)["'`]/gi,
    /\burl\s*:\s*["'`]([^"'`]+)["'`]/g,
    /\b(?:endpoint|apiUrl|baseUrl|graphqlEndpoint|manifestUrl|playlistUrl|imageUrl|thumbnailUrl|videoUrl)\s*[:=]\s*["'`]([^"'`]+)["'`]/gi,
    /\b(?:window\.open|location(?:\.assign|\.replace)?|location\.href)\s*=?\s*["'`]([^"'`]+)["'`]/g,
    /new\s+URL\s*\(\s*["'`]([^"'`]+)["'`]/g,
    /["'`]((?:https?:)?\/\/[^"'`\s]+|\/(?:api|graphql|trpc|_next\/data|wp-json|rest|rpc)(?:\/|[^"'`\s]*))["'`]/gi
  ];
  let found = 0;
  for (const re of patterns) {
    for (const m of src.matchAll(re)) {
      if (found >= CFG.maxScriptDiscovery) return;
      const raw = m[1];
      const hint = /(?:api|graphql|trpc|wp-json|rest|rpc|\.json(?:$|[?#]))/i.test(raw) ? "data" : typeFor(raw);
      const before = job.links.length;
      addLink(job, raw, hint, base, /api|graphql|trpc/i.test(raw) ? "api" : "script-discovered");
      if (job.links.length !== before) found += 1;
    }
  }
  discoverJsonUrls(job, src, base);
}
function discoverLinkHeader(job, header, base) {
  const raw = String(header || "");
  for (const part of raw.split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]+)>\s*(.*)$/); if (!m) continue;
    const params = String(m[2] || "");
    const u = resolveResource(m[1], base); if (!u) continue;
    const rel = (params.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i)?.slice(1).find(Boolean) || "").toLowerCase();
    const as = (params.match(/\bas\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i)?.slice(1).find(Boolean) || "").toLowerCase();
    const hint = as === "script" ? "js" : as === "style" ? "css" : as === "font" ? "font" : as === "image" ? "image" : /video|audio/.test(as) ? "media" : typeFor(u);
    const reason = rel.includes("preload") || rel.includes("modulepreload") ? "preload" : rel.includes("canonical") ? "canonical" : "http-link";
    addLink(job, u, hint, base, reason);
  }
}
function discoverDataText(job, text, base) {
  const src = String(text || "");
  discoverJsonUrls(job, src, base);
  let seen = 0;
  for (const m of src.matchAll(/(?:https?:\/\/[^\s"'<>\\]+|\/\/(?:[^\s"'<>\\]+)|\/(?:api|graphql|trpc|_next\/data|wp-json|rest|rpc|v\d+)(?:[/?#][^\s"'<>\\]*)?)/gi)) {
    if (seen >= CFG.maxJsonUrlDiscovery) break;
    const raw = m[0].replace(/[),.;]+$/g, "");
    const hint = /\/images?\/|\.(?:png|jpe?g|gif|webp|svg)(?:$|[?#])/i.test(raw) ? "image" : /\.(?:m3u8|mpd|mp4|webm)(?:$|[?#])|video|audio/i.test(raw) ? "media" : /api|graphql|trpc|wp-json|rest|rpc/i.test(raw) ? "data" : typeFor(raw);
    const before = job.links.length;
    addLink(job, raw, hint, base, /api|graphql|trpc|wp-json|rest|rpc/i.test(raw) ? "api" : "data-discovered");
    if (job.links.length !== before) seen += 1;
  }
}

function discoverHtml(job, text, base, depth = 0) {
  const $ = cheerio.load(String(text || ""), { decodeEntities: false });
  const rawBase = $("base[href]").first().attr("href");
  const effectiveBase = resolveNavigation(rawBase, base) || base;
  const addSet = (raw, hint, reason = "discovered") => {
    const parts = String(raw || "").split(/,\s*/);
    let count = 0;
    for (const candidate of parts) {
      const bits = candidate.trim().split(/\s+/); if (!bits[0]) continue;
      const first = bits[0].replace(/^['"]|['"]$/g, "");
      if (first && !/^data:|^blob:/i.test(first) && !/^\d+(?:px|w|x)$/i.test(first)) { addLink(job, first, hint, effectiveBase, reason); if (++count >= CFG.maxSrcsetCandidates) break; }
    }
  };
  $("a[href],area[href]").each((_, el) => addLink(job, $(el).attr("href"), "html", effectiveBase, "navigation"));
  $("link[href]").each((_, el) => {
    const rel = String($(el).attr("rel") || "").toLowerCase();
    const as = String($(el).attr("as") || "").toLowerCase();
    let hint = rel.includes("stylesheet") ? "css" : as === "script" ? "js" : as === "style" ? "css" : as === "image" ? "image" : as === "font" ? "font" : /video|audio/.test(as) ? "media" : rel.includes("manifest") ? "manifest" : (rel.includes("canonical") || rel.includes("alternate") || rel.includes("amphtml")) ? "html" : typeFor($(el).attr("href"));
    const reason = hasRel(rel, "alternate") && languageTag($(el).attr("hreflang")) ? "locale-alternate"
      : rel.includes("preload") ? "preload" : rel.includes("modulepreload") ? "modulepreload" : rel.includes("canonical") ? "canonical" : "link";
    addLink(job, $(el).attr("href"), hint, effectiveBase, reason);
  });
  $("script[src]").each((_, el) => addLink(job, $(el).attr("src"), "js", effectiveBase, "script"));
  $("script:not([src])").each((_, el) => {
    const type = String($(el).attr("type") || "").toLowerCase();
    if (type.includes("ld+json") || type.includes("json")) discoverJsonUrls(job, $(el).text(), effectiveBase);
    else discoverJs(job, $(el).text(), effectiveBase);
  });
  $("iframe[src],frame[src]").each((_, el) => addLink(job, $(el).attr("src"), "html", effectiveBase, "frame"));
  $("iframe[srcdoc]").each((_, el) => { if (depth < 1) discoverHtml(job, $(el).attr("srcdoc"), effectiveBase, depth + 1); });
  $("img[src]").each((_, el) => addLink(job, $(el).attr("src"), "image", effectiveBase, "image"));
  $("img,source,video,audio,iframe,script,link,input,object,embed").each((_, el) => {
    const tag = String(el.tagName || "").toLowerCase();
    for (const attr of Object.keys(el.attribs || {})) {
      const value = $(el).attr(attr);
      if (!value || /^data:|^blob:/i.test(value)) continue;
      const name = attr.toLowerCase();
      const interesting = /^(?:href|src|action|poster|data|cite|background|longdesc|profile|manifest|formaction|content)$/.test(name) || /^(?:data-|ng-|v-).*(?:src|href|url|image|video|audio|poster|endpoint|api|route|manifest|file|media)/i.test(name);
      if (!interesting) continue;
      const isMeta = tag === "meta" || tag === "link";
      if (name === "content" && !isMeta) continue;
      const hint = /image|icon|poster|thumbnail/i.test(name) ? "image" : /video|audio|media/i.test(name) ? "media" : /css|style/i.test(name) ? "css" : /script|module|js/i.test(name) ? "js" : /api|endpoint|graphql|trpc/i.test(name) ? "data" : tag === "a" || tag === "area" || name === "action" || name === "formaction" ? "html" : typeFor(value);
      const reason = /api|endpoint|graphql|trpc/i.test(name) ? "api" : /lazy|data-src|data-original|data-lazy/i.test(name) ? "lazy" : "data-attribute";
      addLink(job, value, hint, effectiveBase, reason);
    }
  });
  $("picture source[src],picture source[srcset],source[src],source[srcset]").each((_, el) => {
    if ($(el).attr("src")) addLink(job, $(el).attr("src"), typeFor($(el).attr("src"), "image"), effectiveBase, "source");
    if ($(el).attr("srcset")) addSet($(el).attr("srcset"), "image", "srcset");
  });
  $("img[srcset],source[srcset]").each((_, el) => addSet($(el).attr("srcset"), "image", "srcset"));
  $("video[src]").each((_, el) => addLink(job, $(el).attr("src"), "media", effectiveBase, "media"));
  $("audio[src]").each((_, el) => addLink(job, $(el).attr("src"), "media", effectiveBase, "media"));
  $("video[poster]").each((_, el) => addLink(job, $(el).attr("poster"), "image", effectiveBase, "critical-image"));
  $("track[src]").each((_, el) => addLink(job, $(el).attr("src"), "data", effectiveBase, "track"));
  $("object[data]").each((_, el) => addLink(job, $(el).attr("data"), "asset", effectiveBase, "object"));
  $("object param[value]").each((_, el) => addLink(job, $(el).attr("value"), typeFor($(el).attr("value")), effectiveBase, "object-param"));
  $("embed[src]").each((_, el) => addLink(job, $(el).attr("src"), "asset", effectiveBase, "embed"));
  $("svg image,svg use").each((_, el) => {
    const raw = $(el).attr("href") || $(el).attr("xlink:href") || "";
    addLink(job, raw.split("#")[0], "image", effectiveBase, "svg-reference");
  });
  $("meta[property],meta[name],meta[itemprop]").each((_, el) => {
    const key = String($(el).attr("property") || $(el).attr("name") || $(el).attr("itemprop") || "").toLowerCase();
    const content = $(el).attr("content"); if (!content) return;
    if (/image|logo|thumbnail|icon/.test(key)) addLink(job, content, "image", effectiveBase, "metadata");
    else if (/video|audio|player|stream/.test(key)) addLink(job, content, "media", effectiveBase, "metadata");
    else if (/url|canonical|alternate/.test(key)) addLink(job, content, "html", effectiveBase, "metadata");
  });
  $("link[rel~='icon'],link[rel~='apple-touch-icon'],link[rel~='mask-icon']").each((_, el) => addLink(job, $(el).attr("href"), "image", effectiveBase, "icon"));
  $("form[action],form[formaction],button[formaction],input[formaction]").each((_, el) => addLink(job, $(el).attr("action") || $(el).attr("formaction"), "html", effectiveBase, "navigation"));
  $("meta[http-equiv]").each((_, el) => {
    const kind = String($(el).attr("http-equiv") || "").toLowerCase();
    if (kind === "refresh") { const m = String($(el).attr("content") || "").match(/url\s*=\s*(.+)$/i); if (m) addLink(job, m[1].trim().replace(/^['"]|['"]$/g, ""), "html", effectiveBase, "navigation"); }
  });
  $("template,noscript").each((_, el) => { if (depth < 1) { const inner = String($(el).html() || ""); if (inner) discoverHtml(job, inner, effectiveBase, depth + 1); } });
  $("style").each((_, el) => discoverCss(job, $(el).text(), effectiveBase));
  $(["[style]"].join(",")).each((_, el) => discoverCss(job, $(el).attr("style") || "", effectiveBase));
  
  
  
  $("[data-srcset],[data-lazy-srcset],[data-image-srcset]").each((_, el) => {
    for (const name of ["data-srcset", "data-lazy-srcset", "data-image-srcset"]) {
      const value = $(el).attr(name); if (value) addSet(value, "image", "lazy-srcset");
    }
  });
  $("[data-src],[data-lazy-src],[data-original],[data-original-src],[data-image],[data-image-src],[data-background],[data-background-image],[data-bg]").each((_, el) => {
    for (const name of ["data-src","data-lazy-src","data-original","data-original-src","data-image","data-image-src","data-background","data-background-image","data-bg"]) {
      const value = $(el).attr(name); if (value) {
        const hint = /background|image/i.test(name) ? "image" : /video|media/i.test(name) ? "media" : typeFor(value);
        addLink(job, value, hint, effectiveBase, "lazy-attribute");
      }
    }
  });
  $("link[as='fetch'],link[as='script'],link[as='style'],link[as='font'],link[as='image'],link[as='video'],link[as='audio']").each((_, el) => {
    const href = $(el).attr("href"); if (!href) return;
    const as = String($(el).attr("as") || "").toLowerCase();
    addLink(job, href, as === "script" ? "js" : as === "style" ? "css" : as === "font" ? "font" : as === "image" ? "image" : /video|audio/.test(as) ? "media" : "data", effectiveBase, "preload-runtime");
  });
  $("script[type='importmap'],script[type='application/importmap']").each((_, el) => discoverJsonUrls(job, $(el).text(), effectiveBase));

  
  
  
  const rawPage = String(text || "").slice(0, CFG.maxBroadScanChars);
  let broadFound = 0;
  const urlPattern = /(?:https?:\/\/[^\s<>"'`\\]+|\/\/(?:[^\s<>"'`\\]+)|\/(?:api|graphql|trpc|_next(?:\/data)?|wp-json|rest|rpc|search|v\d+)(?:[/?#][^\s<>"'`\\]*)?)/gi;
  for (const m of rawPage.matchAll(urlPattern)) {
    if (broadFound >= CFG.maxDiscoveryPerPage) break;
    const raw = String(m[0] || "").replace(/[),.;]+$/g, "");
    const hint = /\.(?:png|jpe?g|gif|webp|svg|avif|ico)(?:$|[?#])/i.test(raw) || /\/(?:images?|img|icons?)\//i.test(raw) ? "image"
      : /(?:\.m3u8|\.mpd|\.mp4|\.webm|\.mov|\.m4v)(?:$|[?#])/i.test(raw) ? "media"
      : /(?:api|graphql|trpc|wp-json|rest|rpc|_next\/data)/i.test(raw) ? "data"
      : typeFor(raw);
    const before = job.links.length;
    addLink(job, raw, hint, effectiveBase, "broad-scan");
    if (job.links.length !== before) broadFound += 1;
  }

  
  
  let attrCount = 0;
  $("*").each((_, el) => {
    if (attrCount >= CFG.maxDiscoveryPerPage) return false;
    for (const [name, value] of Object.entries(el.attribs || {})) {
      if (attrCount >= CFG.maxDiscoveryPerPage) break;
      const v = String(value || "").trim();
      if (!v || /^data:|^blob:/i.test(v) || v.length > 2000) continue;
      if (/^(?:https?:)?\/\//i.test(v) || /^\/?(?:\.\.?\/)/.test(v) || /^\/(?:api|graphql|trpc|_next|wp-json|rest|rpc)(?:\/|\?|$)/i.test(v)) {
        const hint = /image|img|icon|thumbnail/i.test(name) ? "image" : /video|audio|media/i.test(name) ? "media" : /api|graphql|trpc|endpoint/i.test(name) ? "data" : typeFor(v);
        const before = job.links.length; addLink(job, v, hint, effectiveBase, "attribute-scan"); if (job.links.length !== before) attrCount += 1;
      }
    }
  });
}

function discoverMediaManifest(job, text, base) {
  const src=String(text||'');
  const isHls=/^#EXTM3U/m.test(src)||/mpegurl|\.m3u8(?:$|[?#])/i.test(base);
  if(isHls){for(const line of src.split(/\r?\n/)){const raw=line.trim();if(!raw||raw.startsWith('#'))continue;const u=resolveResource(raw,base);if(u)addLink(job,u,'media',base,'media-manifest');}return;}
  if(/<MPD[\s>]/i.test(src)||/dash\+xml|\.mpd(?:$|[?#])/i.test(base)){for(const m of src.matchAll(/(?:media|initialization|sourceURL|href)\s*=\s*["']([^"']+)["']/gi)){const u=resolveResource(m[1],base);if(u)addLink(job,u,'media',base,'media-manifest');}for(const m of src.matchAll(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/gi)){const u=resolveResource(m[1].trim(),base);if(u)addLink(job,u,'media',base,'media-manifest');}}
}
function isHlsPlaylistType(contentType) {
  return /^(?:application|audio)\/(?:vnd\.apple\.|x-)?mpegurl(?:\s*;|$)/i.test(String(contentType || "").trim());
}
// Signed HLS playlists are handed out per page render, and some CDN hosts
// (phncdn's hv-h) answer 410/471 to a request even when the signature and the
// Referer are both correct: they only accept the signature they issued to a
// browser-shaped client on that page load, while the same media path with the
// older `validfrom`/`hash` scheme plays fine. When a playlist is refused, the
// proxy re-renders the embedding page and reuses a signature it accepts.
const MEDIA_TOKEN_REFRESH_TTL_MS = 10 * 60 * 1000;
const mediaTokenRefreshCache = new Map();
const mediaTokenRefreshInflight = new Map();

function mediaRefreshKey(sid, url) {
  try { return `${sid}:${new URL(url).pathname}`; } catch { return ""; }
}

// Collect playlist URLs from a rendered page that point at the same media path
// as `failingUrl`. Only the query string (the signature) may differ, so this
// can never redirect playback to unrelated media.
function harvestMediaCandidates(text, failingUrl, limit = 8) {
  const out = [];
  let targetPath = "";
  try { targetPath = new URL(String(failingUrl || "")).pathname; } catch { return out; }
  if (!targetPath) return out;
  const normalized = String(text || "").replace(/\\+\//g, "/").replace(/\\u002f/gi, "/");
  const seen = new Set();
  for (const raw of normalized.match(/https?:\/\/[^\s"'<>\\]+/g) || []) {
    const candidate = raw.replace(/&amp;/g, "&");
    let parsed;
    try { parsed = new URL(candidate); } catch { continue; }
    if (!/^https?:$/.test(parsed.protocol)) continue;
    if (!/\.m3u8$/i.test(parsed.pathname)) continue;
    if (parsed.pathname !== targetPath) continue;
    if (candidate === failingUrl || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= limit) break;
  }
  return out;
}

function rewriteMediaManifest(text, base, sid='', referrer='') {
  const src=String(text||'');
  // Child playlists and segments belong to the page that embedded the player,
  // not to the manifest. CDNs with hotlink protection (phncdn among them) 404 a
  // segment whose Referer is the manifest host, so keep the page's URL as the
  // referer while still resolving relative URIs against `base`.
  const ref = (() => { try { const u = new URL(String(referrer || "")); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; } })();
  if (/^\uFEFF?#EXTM3U(?:\r?\n|$)/.test(src)) {
    const proxyUri = raw => {
      if (/\{\$[A-Za-z0-9_-]+\}/.test(raw)) return raw;
      const url = resolveResource(raw, base);
      return url ? makeResourceUrl(url, ref || base, sid) : raw;
    };
    return src.split(/(\r?\n)/).map((line, i) => {
      if (i % 2) return line;
      const raw = line.trim();
      if (!raw) return line;
      if (!raw.startsWith("#")) return proxyUri(raw);
      // Some references are in attributes rather than on their own line
      // (alternate renditions, initialization maps, low-latency parts).
      // Consume whole quoted values so commas inside NAME, VALUE or URI
      // aren't mistaken for attribute separators.
      return line.replace(/^(\s*#EXT-X-[A-Z0-9-]+:)(.*)$/, (_, prefix, attributes) =>
        prefix + attributes.replace(/(^|,)([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, (attr, separator, name, value) =>
          name === "URI" && /^"[^"]*"$/.test(value) ? `${separator}URI="${proxyUri(value.slice(1, -1))}"` : attr));
    }).join("");
  }
  if(/<MPD[\s>]/i.test(src)||/dash\+xml|\.mpd(?:$|[?#])/i.test(base)){const $=cheerio.load(src,{decodeEntities:false,xmlMode:true});$('[media],[initialization],[sourceURL],[href],BaseURL').each((_,el)=>{if(String(el.tagName||'').toLowerCase()==='baseurl'){const raw=$(el).text().trim();const u=resolveResource(raw,base);if(u)$(el).text(makeResourceUrl(u,ref||base,sid));return;}for(const attr of ['media','initialization','sourceURL','href']){const raw=$(el).attr(attr);if(raw){const u=resolveResource(raw,base);if(u)$(el).attr(attr,makeResourceUrl(u,ref||base,sid));}}});return $.xml();}
  return src;
}

function createJob(root, options = {}) {
  const id = crypto.randomUUID();
  const pageAccelerator = !!options.pageAccelerator;
  const host = (() => { try { return new URL(root).hostname.toLowerCase(); } catch { return ""; } })();
  
  
  
  
  const youtubeAccelerator = pageAccelerator && /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host);
  const pageWarmMs = youtubeAccelerator ? Math.max(CFG.crawlerPageWarmMs, 9000) : CFG.crawlerPageWarmMs;
  const pageHardMs = youtubeAccelerator ? Math.max(CFG.crawlerPageHardMs, 16000) : CFG.crawlerPageHardMs;
  return {
    id, root, url: root, createdAt: now(), pageAccelerator, pageAcceleratorWarmMs: pageWarmMs, pageAcceleratorHardMs: pageHardMs, warmDeadlineAt: pageAccelerator ? Date.now() + pageWarmMs : 0, pageAcceleratorHardDeadlineAt: pageAccelerator ? Date.now() + pageHardMs : 0, fastPhaseComplete: false, finishedAt: null, done: false, stopRequested: false, status: "queued", statusText: "Queued",
    pageFrontier: new PriorityFrontier(CFG.maxPendingQueue), resourceFrontier: new PriorityFrontier(CFG.maxPendingQueue), criticalResourceFrontier: new PriorityFrontier(Math.min(CFG.maxPendingQueue, CFG.criticalResourceBudget * 4)), visited: new Set(), discovered: new Set(), retryCounts: new Map(),
    resources: [], links: [], logs: [], logSeq: 0, sourceDir: path.join(ROOT, id), sourceFiles: 0, textBytesStored: 0, pendingSourceFiles: 0, pendingSourceBytes: 0,
    activeWorkers: 0, activeHtmlWorkers: 0, activeAssetWorkers: 0, processed: 0, pagesDiscovered: 0, resourcesScheduled: 0, crossOriginResources: 0, sitemapLoading: false, browserDiscoveredCount: 0, browserDiscoveredHosts: new Set(),
    crawlOrigins: new Set([new URL(root).origin]),
    hostPolicy: new Map(),
    robots: null, robotsByOrigin: new Map(), robotsReady: false, sitemaps: new Set(), challengeHosts: new Set(), hostActive: new Map(), hostCooldowns: new Map(), hostLastRequested: new Map(), hostFailures: new Map(), stopReason: null, backgroundPaused: false,
    counts: { htmlPages: 0, renderedHtmlPages: 0, css: 0, js: 0, data: 0, assets: 0, links: 0, bytesScanned: 0, bytesStored: 0, bytesDiscarded: 0, requestCount: 0, retries: 0, challenges: 0, errors: 0 },
    controller: new AbortController(),
    dnsCache: new Map(),
    robotPool: null,
    finalRobotReport: null,
    robotEvents: []
  };
}
function publicJob(job) {
  const queued = job.criticalResourceFrontier.size + job.pageFrontier.size + job.resourceFrontier.size;
  return {
    id: job.id, url: job.url, createdAt: job.createdAt, finishedAt: job.finishedAt, done: job.done, pageAccelerator: !!job.pageAccelerator,
    status: job.status, statusText: job.statusText, stopRequested: job.stopRequested,
    scheduler: { started: !!job.started, queuePosition: job.queuePosition || 0, seed: !!job.seed, activeCrawlers: activeCrawlCount(), maxCrawlers: effectiveMaxActiveJobs(), queued: crawlQueue.length },
    maxUrls: CFG.maxResources, maxScanBytes: CFG.maxScanBytes, elapsedMs: Date.now() - Date.parse(job.createdAt),
    counts: { ...job.counts, processed: job.processed, queued, active: job.activeWorkers },
    workers: { html: { active: job.activeHtmlWorkers, max: CFG.maxActiveFetches, queued: job.pageFrontier.size }, asset: { active: job.activeAssetWorkers, max: CFG.maxActiveFetches, queued: job.resourceFrontier.size }, logicalRobots: job.robotFleet || CFG.logicalRobots, networkSlots: effectiveCrawlerConcurrency(), configuredNetworkSlots: CFG.maxActiveFetches, availableNetworkSlots: fetchSemaphore.available, queuedNetworkWaiters: fetchSemaphore.queued },
    limits: { globalConcurrency: CFG.maxActiveFetches, crawlerRobots: CFG.logicalRobots, logicalRobots: CFG.logicalRobots, maxActiveFetches: CFG.maxActiveFetches, perHostConcurrency: CFG.perHostConcurrency, maxPages: CFG.maxPages, maxResources: CFG.maxResources, maxLinks: CFG.maxLinks, maxScanBytes: CFG.maxScanBytes, maxCrossOriginResources: CFG.maxCrossOriginResources },
    searchIndex: searchIndexStats(),
    robotsLoaded: job.robotsReady, sitemapsFound: job.sitemaps.size, sourceFiles: job.sourceFiles, textBytesStored: job.textBytesStored,
    resourceCount: job.resources.length, linkCount: job.links.length, browserDiscovered: job.browserDiscoveredCount || 0, browserDiscoveredHosts: job.browserDiscoveredHosts?.size || 0, criticalQueue: job.criticalResourceFrontier.size, logs: job.logs.slice(-120),
    robotMesh: job.robotPool || job.finalRobotReport ? { summary: job.robotPool?.report(1).summary || job.finalRobotReport.summary } : null,
    queue: { critical: job.criticalResourceFrontier.snapshot().slice(0, 50), pages: job.pageFrontier.snapshot().slice(0, 50), resources: job.resourceFrontier.snapshot().slice(0, 50) }
  };
}
function crawlLimitForContentType(contentType) {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml") || type.includes("text/css") || /javascript|ecmascript|json|xml/.test(type)) return CFG.maxTextBytesPerResource;
  if (type.startsWith("image/") || type.includes("svg")) return CFG.maxProxyImageBytes;
  if (type.startsWith("video/") || type.startsWith("audio/") || type.includes("application/pdf")) return CFG.maxProxyMediaBytes;
  return CFG.maxProxyOtherBytes;
}

function hostConcurrencyLimit(job, host) {
  const ceiling = CFG.perHostConcurrency;
  if (!CFG.adaptiveHostConcurrency) return ceiling;
  const floor = job?.pageAccelerator ? Math.min(ceiling, CFG.crawlerPageMinPerHostConcurrency) : CFG.minPerHostConcurrency;
  const state = job.hostPolicy.get(host) || { limit: ceiling, successes: 0, errors: 0 };
  state.limit = Math.max(floor, Math.min(ceiling, Number(state.limit) || ceiling));
  job.hostPolicy.set(host, state);
  return state.limit;
}
function noteHostSuccess(job, host) {
  if (!CFG.adaptiveHostConcurrency) return;
  const floor = job?.pageAccelerator ? Math.min(CFG.perHostConcurrency, CFG.crawlerPageMinPerHostConcurrency) : CFG.minPerHostConcurrency;
  const state = job.hostPolicy.get(host) || { limit: CFG.perHostConcurrency, successes: 0, errors: 0 };
  state.successes += 1;
  state.errors = Math.max(0, state.errors - 1);
  if (state.successes % CFG.hostSuccessRamp === 0) state.limit = Math.min(CFG.perHostConcurrency, state.limit + 1);
  state.limit = Math.max(floor, state.limit);
  job.hostPolicy.set(host, state);
}
function noteHostError(job, host) {
  if (!CFG.adaptiveHostConcurrency) return;
  const state = job.hostPolicy.get(host) || { limit: CFG.perHostConcurrency, successes: 0, errors: 0 };
  state.errors += 1;
  state.successes = 0;
  const floor = job?.pageAccelerator ? Math.min(CFG.perHostConcurrency, CFG.crawlerPageMinPerHostConcurrency) : CFG.minPerHostConcurrency;
  if (state.errors % CFG.hostErrorPenalty === 0) state.limit = Math.max(floor, state.limit - 1);
  job.hostPolicy.set(host, state);
}

async function fetchResourceProbe(item, opts) {
  const binary = ["image","media","font","asset"].includes(item.type) && !item.critical;
  if (!binary) return fetchCached(item.url, opts);
  
  
  const headOpts = { ...opts, method: "HEAD", body: undefined, retries: Math.min(1, opts.retries ?? 0) };
  const head = await fetchCached(item.url, headOpts);
  if (head.status >= 200 && head.status < 400 && (head.contentType || head.contentLength)) return head;
  if (head.status === 429 || head.status >= 500) return head;
  await opts.beforeProbe?.(item.url);
  const rangeOpts = { ...opts, method: "GET", range: "bytes=0-65535", limit: 64 * 1024, limitForContentType: () => 64 * 1024, retries: Math.min(1, opts.retries ?? 0) };
  return fetchCached(item.url, rangeOpts);
}


function discoverInto(job, kind, text, base, contentType = "") {
  if (kind === "html") discoverHtml(job, text, base);
  else if (kind === "css") discoverCss(job, text, base);
  else if (kind === "js") discoverJs(job, text, base);
  else if (kind === "data") { discoverDataText(job, text, base); if (/json|xml|graphql|javascript|api|ld\+json/i.test(contentType)) discoverJs(job, text, base); }
}
function collectDiscovery(text, kind, base, contentType) {
  const collector = { collector: true, links: [], seen: new Set(), root: base };
  discoverInto(collector, kind, text, base, contentType);
  return { links: collector.links, meta: kind === "html" ? extractPageMeta(text, base) : null };
}
async function discoverContent(job, kind, text, base, contentType = "") {
  if (workerPool?.enabled && text.length >= CFG.parseWorkerMinBytes) {
    try {
      const out = await workerPool.run("discover", [kind, base, contentType], text);
      if (kind === "html") indexDocument(base, text, out.meta);
      for (const [raw, hint, src, reason] of out.links) { if (job.stopRequested) break; addLink(job, raw, hint, src, reason); }
      return;
    } catch (e) { if (workerPool) workerPool.stats.inlineFallbacks += 1; }
  }
  if (kind === "html") indexDocument(base, text);
  discoverInto(job, kind, text, base, contentType);
}
async function rewriteOffThread(op, text, args, inline) {
  if (workerPool?.enabled && text.length >= CFG.parseWorkerMinBytes) {
    try { return await workerPool.run(op, args, text); } catch (e) { if (workerPool) workerPool.stats.inlineFallbacks += 1; }
  }
  return inline(text, ...args);
}
async function processItem(job, item) {
  if (job.stopRequested) return;
  const key = linkKey(item.type, item.url); if (job.visited.has(key)) return;
  job.visited.add(key);
  if (item.type === "html" && !crawlOriginAllowed(job, item.url)) return;
  if (job.counts.bytesScanned >= CFG.maxScanBytes) { job.stopRequested = true; job.stopReason = "scan-byte-limit"; return; }
  const host = hostOf(item.url);
  if (job.challengeHosts.has(host)) return;
  const accept = item.type === "html" ? "text/html,application/xhtml+xml,application/xml,text/plain;q=0.4,*/*;q=0.05" : "text/css,application/javascript,text/javascript,application/json,image/avif,image/webp,image/apng,image/svg+xml,image/*,font/*,video/*,audio/*,*/*;q=0.05";
  try {
    const checkPolicy = url => assertCrawlAllowed(job, url, item.type === "html" ? item.url : "");
    const remainingCooldown = (job.hostCooldowns.get(host) || 0) - Date.now();
    if (remainingCooldown > 0) await wait(remainingCooldown, undefined, { signal: job.controller.signal });
    await checkPolicy(item.url);
    job.counts.requestCount += 1;
    const r = await fetchResourceProbe(item, { accept, limit: CFG.maxTextBytesPerResource, limitForContentType: crawlLimitForContentType, timeout: job.pageAccelerator ? Math.min(CFG.requestTimeoutMs, LEAN_MODE ? 3500 : 8000) : CFG.requestTimeoutMs, retries: job.pageAccelerator ? Math.min(1, CFG.maxRetries) : CFG.maxRetries, referrer: item.source || "", dnsCache: job.dnsCache, signal: job.controller.signal, beforeRedirect: checkPolicy, beforeProbe: checkPolicy, bodyTimeoutMs: job.pageAccelerator ? Math.min(CFG.bodyTimeoutMs, LEAN_MODE ? 4000 : 8000) : CFG.bodyTimeoutMs });
    if (job.controller.signal.aborted) return;
    job.counts.bytesScanned += r.bytes;
    if (r.retries) job.counts.retries += r.retries;
    if (r.truncated || r.tooLarge) { job.counts.bytesDiscarded += r.bytes; jobLog(job, "warn", `Response skipped after size limit: ${item.url}`); return; }
    if (job.counts.bytesScanned > CFG.maxScanBytes) { job.stopRequested = true; job.stopReason = "scan-byte-limit"; return; }
    const lower = r.contentType.toLowerCase();
    const finalUrl = r.finalUrl || item.url;
    // A permitted CDN asset can have its own origin. It must not make that
    // origin eligible for pages (including later sitemap alternates).
    if (item.type === "html" && finalUrl && sameRedirectHost(finalUrl, item.url)) {
      try { job.crawlOrigins.add(new URL(finalUrl).origin); } catch {}
    }
    if (r.linkHeader) discoverLinkHeader(job, r.linkHeader, finalUrl);
    const challenge = detectChallenge(r.body.toString("utf8"), r.contentType, r.status, { server: r.serverHeader, "cf-mitigated": r.cfMitigated });
    if (challenge) {
      job.counts.challenges += 1;
      job.challengeHosts.add(host);
      if (item.url === job.root) { job.status = "challenge"; job.stopRequested = true; }
      jobLog(job, "warn", `Security verification detected; crawl branch stopped: ${item.url}`);
      return;
    }
    if (!r.ok) {
      if ([400,401,403,404,405,410,422].includes(r.status)) {
        job.counts.errors += 1;
        const resourceLike = item.type !== "html";
        jobLog(job, resourceLike ? "debug" : "warn", resourceLike ? `HTTP ${r.status}; resource unavailable: ${item.url}` : `HTTP ${r.status}; page not indexed: ${item.url}`, { type: item.type, source: item.source || null });
        return;
      }
      const httpError = new Error(`HTTP ${r.status}`); httpError.status = r.status; throw httpError;
    }
    let type = item.type;
    if (lower.includes("text/html") || lower.includes("application/xhtml+xml")) type = "html";
    if (type === "html" && !crawlOriginAllowed(job, finalUrl)) return;
    else if (lower.includes("text/css")) type = "css";
    else if (lower.includes("javascript") || lower.includes("ecmascript")) type = "js";
    else if (/json|xml|text\/plain|graphql/.test(lower)) type = "data";
    else if (lower.startsWith("image/") || lower.includes("svg")) type = "image";
    else if (lower.startsWith("video/") || lower.startsWith("audio/") || /mpegurl/.test(lower)) type = "media";
    else if (/font\//.test(lower) || /woff|truetype|opentype/.test(lower)) type = "font";
    else type = type || "asset";
    if (!['html', 'css', 'js', 'data', 'asset', 'image', 'media', 'font'].includes(type)) return;
    if (job.resources.length >= CFG.maxResources) { job.stopRequested = true; job.stopReason = "resource-limit"; return; }
    const isTextType = type === "html" || type === "css" || type === "js" || type === "data";
    const text = isTextType ? r.body.toString("utf8") : "";
    const id = job.resources.length;
    const resource = {
      id, url: r.finalUrl || item.url, requestedUrl: item.url, type, status: r.status, contentType: r.contentType,
      bytes: r.bytes, bytesLabel: bytesLabel(r.bytes), truncated: r.truncated, sourceFile: null, inlinePreview: isTextType ? text.slice(0, 8000) : "", sourceId: item.source || null,
      redirectChain: r.redirectChain || [], revalidated: !!r.revalidated
    };
    // Reserve the array index synchronously. Reads of a published row wait only for its own write.
    job.resources.push(resource);
    if (isTextType) {
      resource.sourcePending = sourceStore.write(job, id, text).then(file => {
        resource.sourceFile = file;
        if (file) resource.inlinePreview = "";
      }).catch(error => {
        jobLog(job, "warn", `Could not store crawl source ${id}: ${error.code || error.message}`);
      });
      await resource.sourcePending;
      delete resource.sourcePending;
    }
    const link = job.links.find(x => x.url === item.url || x.url === resource.url); if (link) { link.captured = true; link.redirectChain = resource.redirectChain; link.url = resource.url; }
    job.hostFailures.set(host, 0); job.hostCooldowns.delete(host); noteHostSuccess(job, host);
    if (type === "html") {
      job.counts.htmlPages += 1;
      // Crawler upgrade (8.20.0): JS-heavy pages have an empty HTML shell — everything
      // is rendered client-side after fetch. When the real browser engine is available,
      // render the page in Chromium so the search index gets the real DOM text and
      // link discovery sees the actual navigation graph, not the raw un-executed source.
      const signals = browserCapabilitySignals(text, { "content-type": r.contentType });
      if (signals.heavy && canRenderHtmlWithBrowser(job)) {
        const rendered = await renderHtmlWithBrowser(job, resource.url, text);
        if (rendered) {
          jobLog(job, "info", `Rendered JS-heavy page with real browser engine (${rendered.textLen} chars of DOM text vs ${rendered.rawTextLen} in raw HTML, ${rendered.renderMs}ms): ${item.url}`);
          // Use the browser's final URL (after redirects) as the canonical page for indexing/discovery.
          const finalResourceUrl = sameOrigin(rendered.finalUrl || resource.url, resource.url) ? rendered.finalUrl : resource.url;
          // discoverContent indexes HTML internally — pass the rendered body through it exactly once.
          await discoverContent(job, "html", rendered.html, finalResourceUrl, r.contentType);
          job.counts.renderedHtmlPages += 1;
          job.counts.bytesStored += Math.min(rendered.html.length, CFG.maxTextBytesPerResource);
          return; // skip the raw-HTML path below.
        } else {
          jobLog(job, "debug", `Browser render unavailable/failed for JS-heavy page; falling back to raw HTML: ${item.url}`);
        }
      }
      await discoverContent(job, "html", text, resource.url, r.contentType);
      job.counts.bytesStored += Math.min(r.bytes, CFG.maxTextBytesPerResource);
    } else if (type === "css") {
      job.counts.css += 1; await discoverContent(job, "css", text, resource.url, r.contentType);
      job.counts.bytesStored += Math.min(r.bytes, CFG.maxTextBytesPerResource);
    } else if (type === "js") {
      job.counts.js += 1; await discoverContent(job, "js", text, resource.url, r.contentType);
      job.counts.bytesStored += Math.min(r.bytes, CFG.maxTextBytesPerResource);
    } else if (type === "data") {
      job.counts.data += 1;
      job.counts.bytesStored += Math.min(r.bytes, CFG.maxTextBytesPerResource);
      await discoverContent(job, "data", text, resource.url, r.contentType);
    } else if (type === "image" || type === "media" || type === "font" || type === "asset") {
      job.counts.assets += 1;
      job.counts.bytesStored += Math.min(r.bytes, CFG.maxCacheBodyBytes);
      if (type === "media" && /mpegurl|dash\+xml/i.test(r.contentType || "")) discoverMediaManifest(job, text, resource.url);
    }
    if (job.processed && job.processed % 100 === 0) jobLog(job, "debug", `Processed ${job.processed.toLocaleString()} resources; ${bytesLabel(job.counts.bytesScanned)} scanned.`);
  } catch (e) {
    if (job.controller.signal.aborted || e.code === "OPERATION_CANCELLED" || e.code === "CRAWL_POLICY") return;
    job.counts.errors += 1;
    const failures = (job.hostFailures.get(host) || 0) + 1;
    job.hostFailures.set(host, failures);
    noteHostError(job, host);
    const status = Number(e?.status || String(e?.message || "").match(/HTTP (\d+)/)?.[1] || 0);
    const backoff = Math.min(CFG.maxHostBackoffMs, CFG.hostBackoffMs * 2 ** Math.min(5, failures - 1));
    if (status === 429 || status === 503 || status === 502 || status === 504 || status === 500 || /timed out|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN/i.test(String(e?.message || ""))) {
      job.hostCooldowns.set(host, Date.now() + backoff);
      const retryKey = key;
      const retryCount = (job.retryCounts.get(retryKey) || 0) + 1;
      if (retryCount <= CFG.maxRetries && !job.stopRequested) {
        job.retryCounts.set(retryKey, retryCount);
        job.visited.delete(retryKey);
        const targetFrontier = item.critical ? job.criticalResourceFrontier : item.type === "html" ? job.pageFrontier : job.resourceFrontier;
        targetFrontier.requeue({ ...item }, Number(item.priority || crawlPriority(item.url, item.type, item.reason || "retry")) - retryCount * 4, retryKey, Date.now() + backoff);
        jobLog(job, "debug", `Transient failure; task requeued (${retryCount}/${CFG.maxRetries}): ${item.url}`, { status, retryAtMs: backoff });
      }
    }
    const noisyError = item.type === "html" || status >= 500 || status === 429;
    jobLog(job, status === 429 ? "warn" : (noisyError ? "error" : "debug"), `Fetch failed ${item.url} — ${e.name || "Error"}: ${e.message}`, { retryClass: statusRetryClass(status), type: item.type, source: item.source || null });
  } finally { job.processed += 1; }
}
/** Crawler upgrade: render a JS-heavy HTML page in a real Chromium session so we index actual DOM text. */
function canRenderHtmlWithBrowser(job) {
  // Test-injectable gate so a controlled test can force-enable without a real Chromium.
  try { if (app.locals && app.locals.veyraCrawlRenderHtml) return true; } catch {}
  if (!browserEngine) return false;
  try { if (browserEngine.cfg?.browserEnabled === false) return false; } catch {}
  if (job.pageAccelerator && CFG.leanMode) return false; // lean+accelerator: don't pay the render cost.
  // only when the engine is actually ready
  try {
    const st = browserEngine.status?.();
    if (st && typeof st.sessions === "number" && st.sessions > 0) return true;
  } catch {}
  // fall back to: browserEnabled is set AND browser engine has any sessions or is startable
  try {
    if (browserEngine.browser || browserEngine.startPromise) return true;
  } catch {}
  return CFG.browserEnabled === true;
}
async function renderHtmlWithBrowser(job, url, rawHtml) {
  if (job.stopRequested) return null;
  // Test-injectable render path: replace the real browser engine with a mock.
  const injectedRender = (typeof app !== "undefined" && app.locals && app.locals.veyraCrawlRenderHtml) || null;
  if (injectedRender) return injectedRender(job, url, rawHtml);
  if (!browserEngine) return null;
  if (job.stopRequested) return null;
  const startedAt = Date.now();
  const tabId = `crawl-${job.id}-${Date.now()}`;
  let sid = null;
  try {
    const created = await browserEngine.create(tabId, url, job.id, null, { fastStart: true });
    sid = created?.id || null;
    if (!sid) return null;
    // Never index a verification or error page as the page's real content.
    if (created?.verification || (created?.status && !["NORMAL", "LOADING"].includes(created.status))) return null;
    if (created?.error) return null;
    const rendered = await browserEngine.renderedContent(sid, 8000);
    const html = String(rendered?.html || "");
    const rawVisibleText = visibleTextOfHtml(rawHtml);
    const renderedVisibleText = visibleTextOfHtml(html);
    // Only use the render if JS actually added meaningful visible content beyond the raw shell.
    if (renderedVisibleText.length <= rawVisibleText.length + 100) return null;
    return {
      html, textLen: renderedVisibleText.length, rawTextLen: rawVisibleText.length,
      renderMs: Date.now() - startedAt, finalUrl: rendered.url, title: rendered.title,
    };
  } catch (e) {
    jobLog(job, "debug", `Browser render for ${url} errored: ${e?.message}`);
    return null;
  } finally {
    if (sid) { try { await browserEngine.stop(sid); } catch {} }
  }
}
function visibleTextOfHtml(html) {
  const $ = require("cheerio").load(String(html || ""), { decodeEntities: false });
  $("script,style,noscript,template").remove();
  return String($("body").text() || "").replace(/\s+/g, " ").trim();
}
class CooperativeRobotPool {
  constructor(job) {
    this.job = job;
    this.count = Math.max(1, job.robotFleet || CFG.logicalRobots);
    this.taskCapacity = Math.max(CFG.robotTaskCapacity, CFG.robotQueueCapacity);
    this.activeCapacity = Math.min(CFG.robotActiveTasks, this.taskCapacity);
    this.worksetSize = Math.min(this.count, CFG.robotWorksetSize);
    this.worksetCursor = 0;
    this.robots = Array.from({ length: this.count }, (_, index) => ({
      id: `robot-${String(index + 1).padStart(4, "0")}`,
      status: "idle",
      queue: [],
      activeTasks: 0,
      completed: 0,
      errors: 0,
      helpRequests: 0,
      helpAccepted: 0,
      helpDeclined: 0,
      helpGiven: 0,
      tasksTakenByHelp: 0,
      lastTask: null,
      lastActionAt: now(),
      lastHelpAt: 0,
      lastHelpDecision: null,
      currentHosts: new Set(),
      activeHelpTasks: 0,
      loadBucket: 0,
      countActive: false,
      countMulti: false,
      countIdle: true
    }));
    this.loadBuckets = Array.from({ length: this.taskCapacity + this.activeCapacity + 1 }, () => new Set());
    this.helpCandidates = new Set();
    for (const robot of this.robots) { robot.loadBucket = 0; this.loadBuckets[0].add(robot); }
    this.totalQueued = 0;
    this.activeRobotCount = 0;
    this.multitaskingRobotCount = 0;
    this.idleRobotCount = this.count;
    this.activePromises = new Set();
    this.running = false;
    this.eventSeq = 0;
    this.events = [];
  }
  event(type, data = {}) {
    const e = { id: ++this.eventSeq, time: now(), type, ...data };
    this.events.push(e);
    if (this.events.length > 250) this.events.splice(0, this.events.length - 250);
    return e;
  }
  load(robot) { return robot.activeTasks + robot.queue.length; }
  loadLimit() { return this.taskCapacity + this.activeCapacity; }
  updateLoadBucket(robot) {
    const old = robot.loadBucket ?? this.load(robot);
    const next = this.load(robot);
    if (old === next) return;
    this.loadBuckets[old]?.delete(robot);
    if (!this.loadBuckets[next]) this.loadBuckets[next] = new Set();
    this.loadBuckets[next].add(robot);
    robot.loadBucket = next;
  }
  markShareable(robot) {
    const should = robot.queue.length >= CFG.robotHelpThreshold;
    if (should) this.helpCandidates.add(robot);
    else this.helpCandidates.delete(robot);
  }
  idleRobots(limit = Infinity) {
    const out = [];
    const bucket = this.loadBuckets[0] || new Set();
    for (const r of bucket) { out.push(r); if (out.length >= limit) break; }
    return out;
  }
  availableHelpers(limit = Infinity) {
    const out = [];
    for (let load = 0; load < this.activeCapacity && out.length < limit; load++) {
      for (const robot of this.loadBuckets[load] || []) {
        if (robot.queue.length === 0 && robot.activeTasks < this.activeCapacity) out.push(robot);
        if (out.length >= limit) break;
      }
    }
    return out;
  }
  availableRobots() {
    const out = [];
    for (let load = 0; load < this.loadBuckets.length; load++) {
      for (const r of this.loadBuckets[load] || []) out.push(r);
      if (out.length >= this.count) break;
    }
    return out;
  }
  busyRobots() { return this.robots.filter(r => r.activeTasks > 0 || r.queue.length > 0); }
  pendingLocal() { return this.totalQueued; }
  totalPending() { return this.pendingLocal() + this.job.criticalResourceFrontier.size + this.job.pageFrontier.size + this.job.resourceFrontier.size + (this.job.sitemapLoading ? 1 : 0); }
  active() { return this.activePromises.size; }
  chooseFrontierTask() {
    if (this.job.criticalResourceFrontier.size) {
      const item = this.job.criticalResourceFrontier.takeNext(this.job.hostActive, host => hostConcurrencyLimit(this.job, host), this.job.hostCooldowns);
      if (item) return item;
    }
    if (this.job.pageFrontier.size) {
      const item = this.job.pageFrontier.takeNext(this.job.hostActive, host => hostConcurrencyLimit(this.job, host), this.job.hostCooldowns);
      if (item) return item;
    }
    return this.job.resourceFrontier.takeNext(this.job.hostActive, host => hostConcurrencyLimit(this.job, host), this.job.hostCooldowns) || null;
  }
  chooseReceiver() {
    
    
    const maxLoad = this.loadLimit();
    for (let load = 0; load <= maxLoad && load < this.taskCapacity; load++) {
      const bucket = this.loadBuckets[load];
      if (!bucket?.size) continue;
      
      
      return bucket.values().next().value || null;
    }
    return null;
  }
  nextReceiver() {
    
    
    for (let load = 0; load < this.taskCapacity; load++) {
      const bucket = this.loadBuckets[load];
      if (!bucket?.size) continue;
      for (const robot of bucket) {
        if (robot.activeTasks < this.activeCapacity && robot.queue.length < this.taskCapacity) return robot;
      }
    }
    return null;
  }
  assignGlobalTasks() {
    let assigned = 0;
    const runtimeLimit = effectiveCrawlerConcurrency(this.job);
    const target = Math.min(CFG.robotDispatchBatch, Math.max(runtimeLimit * 4, 32));
    while (assigned < target) {
      const robot = this.nextReceiver();
      if (!robot) break;
      let bundled = 0;
      const bundleTarget = Math.min(CFG.robotBundleSize, this.taskCapacity - robot.queue.length);
      while (bundled < bundleTarget && assigned < target) {
        const item = this.chooseFrontierTask();
        if (!item) break;
        robot.queue.push(item);
        this.totalQueued += 1;
        robot.lastActionAt = now();
        bundled += 1;
        assigned += 1;
      }
      this.updateLoadBucket(robot);
      this.markShareable(robot);
      this.updateStatus(robot);
      if (!bundled) break;
    }
    return assigned;
  }

  decideHelp(target, requester) {
    const backlog = target.queue.length;
    const healthy = target.errors < Math.max(3, target.completed / 25 + 1);
    const cooldownOk = Date.now() - target.lastHelpAt >= CFG.robotHelpCooldownMs;
    const hasShareableWork = backlog >= CFG.robotHelpThreshold;
    const minimumKeep = 1;
    const maximumTransfer = Math.min(CFG.robotStealBatch, Math.max(0, backlog - minimumKeep));
    const accept = CFG.robotHelpEnabled && healthy && cooldownOk && hasShareableWork && maximumTransfer > 0;
    target.lastHelpDecision = { from: requester.id, accepted: accept, backlog, at: now(), keep: minimumKeep, transfer: accept ? maximumTransfer : 0 };
    return accept ? maximumTransfer : 0;
  }
  async requestHelp(requester) {
    if (!CFG.robotHelpEnabled || !CFG.robotStealOnIdle || requester.helpRequests >= 1000 || requester.activeTasks >= this.activeCapacity || requester.queue.length > 0) return false;
    const candidates = [];
    for (const r of this.helpCandidates) {
      if (r.id === requester.id || r.queue.length < CFG.robotHelpThreshold) continue;
      candidates.push(r);
      if (candidates.length >= CFG.robotHelpScanLimit) break;
    }
    candidates.sort((a, b) => b.queue.length - a.queue.length || b.activeTasks - a.activeTasks || a.errors - b.errors);
    if (!candidates.length) return false;
    requester.helpRequests += 1;
    this.event("help-requested", { requester: requester.id, candidates: candidates.map(r => ({ id: r.id, queuedTasks: r.queue.length })) });
    for (const target of candidates) {
      const accepted = this.decideHelp(target, requester);
      if (accepted) {
        let moved = 0; const tasks = [];
        while (moved < accepted) {
          const item = target.queue.pop();
          if (!item) break;
          this.totalQueued = Math.max(0, this.totalQueued - 1);
          item._helped = true;
          item._helpFrom = target.id;
          requester.queue.push(item);
          tasks.push({ url: item.url, type: item.type, reason: item.reason || "discovered" });
          moved += 1;
        }
        if (!moved) continue;
        this.updateLoadBucket(target);
        this.updateLoadBucket(requester);
        this.markShareable(target);
        this.markShareable(requester);
        requester.helpAccepted += 1;
        requester.tasksTakenByHelp += moved;
        target.helpGiven += moved;
        target.lastHelpAt = Date.now();
        this.event("help-accepted", { requester: requester.id, target: target.id, count: moved, tasks });
        this.updateStatus(target); this.updateStatus(requester);
        return true;
      }
      requester.helpDeclined += 1;
      this.event("help-declined", { requester: requester.id, target: target.id, backlog: target.queue.length, reason: target.lastHelpDecision });
    }
    return false;
  }
  sweepHelpRequests() {
    if (!CFG.robotHelpEnabled || Date.now() - this.lastHelpSweep < CFG.robotHelpCooldownMs) return 0;
    this.lastHelpSweep = Date.now();
    const requests = this.availableHelpers(CFG.robotHelpScanLimit);
    let accepted = 0;
    if (!requests.length || !this.helpCandidates.size) return 0;
    for (const robot of requests) {
      if (!this.helpCandidates.size) break;
      if (this.requestHelp(robot)) accepted += 1;
    }
    return accepted;
  }
  updateStatus(robot) {
    if (robot.activeTasks > 1) robot.status = robot.activeHelpTasks > 0 ? "multitasking-help" : "multitasking";
    else if (robot.activeTasks === 1) robot.status = robot.activeHelpTasks > 0 ? "helping" : "working";
    else if (robot.queue.length) robot.status = "queued";
    else robot.status = "idle";
    const isActive = robot.activeTasks > 0;
    const isMulti = robot.activeTasks > 1;
    const isIdle = robot.activeTasks === 0 && robot.queue.length === 0;
    this.activeRobotCount += Number(isActive) - Number(robot.countActive);
    this.multitaskingRobotCount += Number(isMulti) - Number(robot.countMulti);
    this.idleRobotCount += Number(isIdle) - Number(robot.countIdle);
    robot.countActive = isActive;
    robot.countMulti = isMulti;
    robot.countIdle = isIdle;
  }
  startTask(robot, item) {
    if (!item || robot.activeTasks >= this.activeCapacity) return false;
    const taskHost = hostOf(item.url);
    if ((this.job.hostActive.get(taskHost) || 0) >= hostConcurrencyLimit(this.job, taskHost)) return false;
    const cooldownUntil = this.job.hostCooldowns.get(taskHost) || 0;
    if (cooldownUntil > Date.now()) return false;
    const helped = !!item._helped;
    robot.activeTasks += 1;
    if (helped) robot.activeHelpTasks += 1;
    robot.lastTask = { url: item.url, type: item.type, reason: item.reason || "discovered", startedAt: now(), helped, helpedBy: item._helpFrom || null };
    delete item._helped; delete item._helpFrom;
    robot.lastActionAt = now();
    const host = taskHost;
    robot.currentHosts.add(host);
    this.updateLoadBucket(robot);
    this.markShareable(robot);
    this.updateStatus(robot);
    const run = (async () => {
      this.job.activeWorkers += 1;
      this.job.hostActive.set(host, (this.job.hostActive.get(host) || 0) + 1);
      if (item.type === "html") this.job.activeHtmlWorkers += 1; else this.job.activeAssetWorkers += 1;
      let release = null;
      try {
        release = await fetchSemaphore.acquire(this.job.controller.signal);
        await processItem(this.job, item);
        robot.completed += 1;
      } catch (e) {
        robot.errors += 1;
        if (!this.job.stopRequested && e?.message !== "Operation cancelled.") {
          jobLog(this.job, "debug", `${robot.id} could not process ${item.url}: ${e.message}`);
        }
      } finally {
        if (release) release();
        this.job.activeWorkers = Math.max(0, this.job.activeWorkers - 1);
        this.job.hostActive.set(host, Math.max(0, (this.job.hostActive.get(host) || 1) - 1));
        if (item.type === "html") this.job.activeHtmlWorkers = Math.max(0, this.job.activeHtmlWorkers - 1);
        else this.job.activeAssetWorkers = Math.max(0, this.job.activeAssetWorkers - 1);
        robot.activeTasks = Math.max(0, robot.activeTasks - 1);
        if (helped && robot.activeHelpTasks > 0) robot.activeHelpTasks -= 1;
        robot.currentHosts.delete(host);
        robot.lastActionAt = now();
        robot.lastTask = { ...(robot.lastTask || {}), finishedAt: now() };
        this.updateLoadBucket(robot);
        this.markShareable(robot);
        this.updateStatus(robot);
        
        
        if (robot.queue.length <= 1 && robot.activeTasks < this.activeCapacity && !this.job.stopRequested) void this.requestHelp(robot);
      }
    })();
    this.activePromises.add(run);
    run.finally(() => this.activePromises.delete(run)).catch(() => {});
    return true;
  }
  startAvailable() {
    let started = 0;
    
    for (let load = 0; load < this.loadBuckets.length && this.activePromises.size < CFG.maxActiveFetches; load++) {
      const robots = [...(this.loadBuckets[load] || [])];
      for (const robot of robots) {
        while (robot.activeTasks < this.activeCapacity && robot.queue.length && this.activePromises.size < effectiveCrawlerConcurrency(this.job)) {
          const item = robot.queue.shift();
          this.totalQueued = Math.max(0, this.totalQueued - 1);
          this.updateLoadBucket(robot); this.markShareable(robot);
          if (this.startTask(robot, item)) started += 1;
          else { robot.queue.unshift(item); this.totalQueued += 1; this.updateLoadBucket(robot); this.markShareable(robot); break; }
        }
        this.updateStatus(robot);
        if (this.activePromises.size >= effectiveCrawlerConcurrency(this.job)) break;
      }
    }
    return started;
  }
  rebalanceLocals() {
    if (!CFG.robotHelpEnabled) return;
    this.sweepHelpRequests();
    if (this.helpCandidates.size) {
      for (const robot of this.availableHelpers(CFG.robotHelpScanLimit)) void this.requestHelp(robot);
    }
  }
  report(limit = 48) {
    const rows = this.robots
      .filter(r => r.activeTasks || r.queue.length || r.completed || r.helpRequests)
      .sort((a,b) => this.load(b) - this.load(a) || b.completed - a.completed)
      .slice(0, Math.max(1, Math.min(limit, this.count)))
      .map(r => ({
        id: r.id, status: r.status, activeTasks: r.activeTasks, queuedTasks: r.queue.length,
        completed: r.completed, errors: r.errors, helpRequests: r.helpRequests,
        helpAccepted: r.helpAccepted, helpDeclined: r.helpDeclined, helpGiven: r.helpGiven,
        tasksTakenByHelp: r.tasksTakenByHelp, lastTask: r.lastTask, lastHelpDecision: r.lastHelpDecision,
        hosts: [...r.currentHosts]
      }));
    const summary = {
      logicalRobots: this.count, worksetSize: this.worksetSize, taskCapacity: this.taskCapacity, activeTaskCapacityPerRobot: this.activeCapacity,
      activeRobots: this.activeRobotCount,
      multitaskingRobots: this.multitaskingRobotCount,
      idleRobots: this.idleRobotCount,
      queuedRobotTasks: this.pendingLocal(), globalPageQueue: this.job.pageFrontier.size, globalResourceQueue: this.job.resourceFrontier.size,
      networkActive: this.active(), networkLimit: CFG.maxActiveFetches, perHostCeiling: CFG.perHostConcurrency, adaptiveHostConcurrency: CFG.adaptiveHostConcurrency,
      helpRequests: this.robots.reduce((n,r) => n + r.helpRequests, 0), helpAccepted: this.robots.reduce((n,r) => n + r.helpAccepted, 0),
      helpDeclined: this.robots.reduce((n,r) => n + r.helpDeclined, 0), helpGiven: this.robots.reduce((n,r) => n + r.helpGiven, 0)
    };
    return { summary, robots: rows, events: this.events.slice(-80) };
  }
  async run() {
    this.running = true;
    while (!this.job.stopRequested) {
      if (this.job.pageAccelerator && this.job.pageAcceleratorHardDeadlineAt && Date.now() >= this.job.pageAcceleratorHardDeadlineAt) {
        this.job.fastPhaseComplete = true;
        this.job.stopRequested = true;
        this.job.stopReason = "page-accelerator-budget";
        this.job.warmDeadlineAt = 0;
        try { this.job.controller.abort(); } catch {}
        this.job.statusText = "Page accelerator time budget reached; stopping background work.";
        this.event("page-accelerator-hard-stop", { hardMs: this.job.pageAcceleratorHardMs || CFG.crawlerPageHardMs });
        break;
      }
      if (this.job.pageAccelerator && this.job.warmDeadlineAt && Date.now() >= this.job.warmDeadlineAt) {
        this.job.fastPhaseComplete = true;
        this.job.warmDeadlineAt = 0;
        if (!this.job.pageAcceleratorHardDeadlineAt || Date.now() >= this.job.pageAcceleratorHardDeadlineAt) {
          this.job.stopRequested = true;
          this.job.stopReason = "page-accelerator-budget";
          try { this.job.controller.abort(); } catch {}
          this.job.statusText = "Page accelerator time budget reached; stopping background work.";
          this.event("page-accelerator-stopped", { warmMs: this.job.pageAcceleratorWarmMs || CFG.crawlerPageWarmMs, hardMs: this.job.pageAcceleratorHardMs || CFG.crawlerPageHardMs });
          break;
        }
        
        
        
        this.job.statusText = "Critical page resources warmed; finishing required assets in the background";
      }
      if (!this.job.robotsReady) { await sleep(5); continue; }
      if (this.job.counts.bytesScanned >= CFG.maxScanBytes) { this.job.stopRequested = true; this.job.stopReason = "scan-byte-limit"; break; }
      this.assignGlobalTasks();
      this.rebalanceLocals();
      this.startAvailable();
      if (runtimeGuard.critical || this.job.backgroundPaused) {
        if (!this.activePromises.size) { await sleep(250); continue; }
        await Promise.race(this.activePromises);
        continue;
      }
      if (!this.activePromises.size) {
        if (!this.totalPending()) break;
        await sleep(8);
        continue;
      }
      await Promise.race(this.activePromises);
    }
    await Promise.allSettled([...this.activePromises]);
    this.running = false;
  }
}

async function runCrawl(job) {
  job.status = "starting"; job.statusText = "Preparing cooperative robot mesh…";
  await fsp.mkdir(job.sourceDir, { recursive: true });
  addLink(job, job.root, "html", null, "root");
  job.robotFleet = CFG.logicalRobots;
  job.networkSlots = CFG.maxActiveFetches;
  job.robotPool = new CooperativeRobotPool(job);
  let sitemapPass;
  try {
    await loadRobots(job);
    if (!job.stopRequested && !job.pageAccelerator && !job.robots.unreachable) {
      job.sitemapLoading = true;
      sitemapPass = loadSitemaps(job).catch(e => jobLog(job, "debug", `Sitemap pass failed: ${e.message}`)).finally(() => { job.sitemapLoading = false; });
    }
    job.status = "crawling";
    job.statusText = job.pageAccelerator
      ? `Fast page warm-up with ${effectiveCrawlerConcurrency(job)} network workers…`
      : `Exhaustive same-origin crawl with ${CFG.logicalRobots.toLocaleString()} cooperative robots…`;
    await job.robotPool.run();
    if (job.status === "challenge") job.statusText = "Security verification required; crawl stopped.";
    else if (job.stopRequested && job.stopReason === "scan-byte-limit") { job.status = "done"; job.statusText = `Scan budget reached (${bytesLabel(CFG.maxScanBytes)}).`; }
    else if (job.stopRequested && job.stopReason === "resource-limit") { job.status = "done"; job.statusText = `Resource safety limit reached (${CFG.maxResources.toLocaleString()}).`; }
    else if (job.pageAccelerator && job.stopReason === "page-accelerator-budget") { job.status = "done"; job.statusText = `Page accelerator budget reached — ${job.processed.toLocaleString()} resources processed.`; }
    else if (job.pageAccelerator && job.fastPhaseComplete) { job.status = "done"; job.statusText = `Required page assets finished — ${job.processed.toLocaleString()} resources scanned.`; }
    else if (job.stopRequested && job.stopReason === "abandoned") { job.status = "stopped"; job.statusText = "Stopped automatically — nobody has checked this crawl for a while (CRAWL_ABANDON_MS)."; }
    else if (job.stopRequested && job.stopReason === "shutdown") { job.status = "stopped"; job.statusText = "Stopped — server is shutting down."; }
    else if (job.stopRequested) { job.status = "stopped"; job.statusText = "Stopped by user."; }
    else if (job.robots.unreachable) { job.status = "deferred"; job.statusText = "Crawl deferred: robots.txt was unreachable."; }
    else { job.status = "done"; job.statusText = `Complete — ${job.processed.toLocaleString()} resources scanned.`; }
  } catch (e) {
    job.stopRequested = true;
    job.status = "error"; job.statusText = e.message || "Crawler error"; jobLog(job, "error", e.stack || e.message);
  } finally {
    if (job.stopRequested) job.controller.abort();
    if (sitemapPass) await sitemapPass;
    if (job.robotPool.activePromises.size) await Promise.allSettled([...job.robotPool.activePromises]);
    job.finalRobotReport = job.robotPool.report(100);
    job.robotPool = null;
    job.robotsByOrigin.clear();
    job.done = true; job.finishedAt = now();
    jobLog(job, job.status === "done" ? "info" : "warn", job.statusText, { robots: job.finalRobotReport.summary });
    void mongoStore.saveCrawlSummary(job);
  }
}


function selectedSearchProvider() {
  if (CFG.searchProvider === "auto") {
    if (searchIndex.size) return "local";
    if (process.env.BRAVE_SEARCH_API_KEY || (CFG.searchApiKey && /brave/i.test(CFG.searchEndpoint))) return "brave";
    if (process.env.BING_SEARCH_API_KEY || (CFG.searchApiKey && /bing/i.test(CFG.searchEndpoint))) return "bing";
    return "local";
  }
  return CFG.searchProvider;
}
function searchFavicon(url) { return ""; }
async function externalSearch(provider, query, offset, limit) {
  let endpoint; const headers = { accept: "application/json" };
  const key = provider === "brave" ? (process.env.BRAVE_SEARCH_API_KEY || CFG.searchApiKey) : provider === "bing" ? (process.env.BING_SEARCH_API_KEY || CFG.searchApiKey) : CFG.searchApiKey;
  if (provider === "brave") {
    endpoint = CFG.searchEndpoint || "https://api.search.brave.com/res/v1/web/search";
    headers["X-Subscription-Token"] = key;
  } else if (provider === "bing") {
    endpoint = CFG.searchEndpoint || "https://api.bing.microsoft.com/v7.0/search";
    headers["Ocp-Apim-Subscription-Key"] = key;
  } else {
    if (!CFG.searchEndpoint) throw new Error("SEARCH_ENDPOINT is not configured.");
    endpoint = CFG.searchEndpoint;
    if (key) headers[CFG.customSearchAuth || "X-API-Key"] = key;
  }
  if (!key && provider !== "custom") throw new Error(`${provider} search provider is not configured.`);
  const u = new URL(endpoint); u.searchParams.set("q", query); u.searchParams.set("count", String(limit)); u.searchParams.set("offset", String(offset));
  const r = await fetchBuffer(u.href, { headers, limit: 2 * 1024 * 1024, timeout: 12000, retries: 1, accept: "application/json" });
  if (!r.ok) throw new Error(`Search provider HTTP ${r.status}.`);
  const data = JSON.parse(r.body.toString("utf8"));
  let items = [], total = null;
  if (provider === "brave") { items = data.web?.results || []; total = data.web?.total ?? null; }
  else if (provider === "bing") { items = data.webPages?.value || []; total = data.webPages?.totalEstimatedMatches ?? null; }
  else { items = Array.isArray(data) ? data : data.results || []; total = data.total ?? null; }
  return { total, results: items.map((item, i) => ({ title: String(item.title || item.name || item.heading || "Untitled").slice(0, 300), url: normalizeUrl(item.url || item.link || ""), snippet: String(item.description || item.snippet || item.summary || "").slice(0, 700), displayUrl: String(item.displayUrl || item.url || item.link || "").slice(0, 500), favicon: item.favicon || item.profile?.img || searchFavicon(item.url || item.link || ""), source: provider, score: Number(item.score ?? (limit - i)) })).filter(x => x.url) };
}
async function searchService(query, offset, limit) {
  const provider = selectedSearchProvider();
  const key = `${provider}|${offset}|${limit}|${query.toLowerCase()}`;
  const hit = cacheGet(searchCache, key, CFG.searchCacheMs);
  if (hit) return { ...hit.value, cached: true };
  let result;
  if (provider === "local") result = localSearch(query, offset, limit);
  else if (provider === "none") result = { total: 0, results: [], indexSize: searchIndex.size, terms: [], filters: {}, disabled: true };
  else result = await externalSearch(provider, query, offset, limit);
  const value = { provider, ...result, indexStats: searchIndexStats() };
  cacheSet(searchCache, key, { value }, CFG.maxSearchCacheEntries);
  return value;
}
const indexSeedState = new Map();
function effectiveMaxActiveJobs() {
  let n = CFG.maxActiveJobs;
  
  if (runtimeGuard.pressure) n = Math.min(n, Math.max(1, Math.floor(n / 2)));
  if (runtimeGuard.critical) n = 1;
  return n;
}



const crawlQueue = [];
function activeCrawlCount() { let n = 0; for (const j of jobs.values()) if (j.started && !j.done) n += 1; return n; }
function refreshQueuePositions() { crawlQueue.forEach((j, i) => { j.queuePosition = i + 1; j.statusText = `Queued — ${i + 1} ahead in line (${activeCrawlCount()}/${effectiveMaxActiveJobs()} crawlers busy).`; }); }
function startCrawl(job) {
  job.started = true; job.startedAt = now(); job.queuePosition = 0;
  runCrawl(job)
    .catch(e => { job.done = true; job.finishedAt = now(); job.status = "error"; job.statusText = e.message; jobLog(job, "error", e.stack || e.message); })
    .finally(() => { if (!job.done) { job.done = true; job.finishedAt = now(); } pumpCrawlQueue(); });
}
function pumpCrawlQueue() {
  while (crawlQueue.length && activeCrawlCount() < effectiveMaxActiveJobs()) {
    const job = crawlQueue.shift();
    if (job.done || job.stopRequested) continue;
    jobLog(job, "info", "Crawler slot free — starting.");
    startCrawl(job);
  }
  refreshQueuePositions();
}
function scheduleCrawl(job, { seed = false } = {}) {
  job.seed = seed; job.lastPolledAt = Date.now();
  if (activeCrawlCount() < effectiveMaxActiveJobs() && !crawlQueue.some(j => !j.seed || seed)) { startCrawl(job); return "running"; }
  if (crawlQueue.length >= CFG.crawlQueueMax) throw Object.assign(new Error(`All ${effectiveMaxActiveJobs()} crawlers are busy and the queue is full (${CFG.crawlQueueMax}); try again shortly.`), { code: "CRAWLER_CAPACITY_BUSY" });
  job.status = "queued"; job.queuedAt = now();
  if (seed) crawlQueue.push(job);
  else { const firstSeed = crawlQueue.findIndex(j => j.seed); if (firstSeed < 0) crawlQueue.push(job); else crawlQueue.splice(firstSeed, 0, job); }
  refreshQueuePositions();
  return "queued";
}
function dequeueCrawl(job) {
  const i = crawlQueue.indexOf(job);
  if (i >= 0) crawlQueue.splice(i, 1);
  refreshQueuePositions();
  return i >= 0;
}
function sweepAbandonedCrawls() {
  if (!CFG.crawlAbandonMs) return;
  const cutoff = Date.now() - CFG.crawlAbandonMs;
  for (const job of jobs.values()) {
    if (job.done || job.seed || job.stopRequested || (job.lastPolledAt || 0) > cutoff) continue;
    job.stopRequested = true; job.stopReason = "abandoned";
    try { job.controller.abort(); } catch {}
    if (!job.started) { dequeueCrawl(job); job.done = true; job.finishedAt = now(); job.status = "stopped"; job.statusText = "Removed from queue — nobody was waiting for it."; }
    jobLog(job, "warn", `No client has polled this crawl for ${Math.round(CFG.crawlAbandonMs / 60000)} min; stopping it to free Render resources.`);
  }
}
async function pumpIndexSeeds() {
  if (!CFG.indexSeedCrawl || !CFG.indexSeeds.length || sessionManager.sleeping) return;
  const maxActive = effectiveMaxActiveJobs();
  const activeCount = [...jobs.values()].filter(j => !j.done && !j.stopRequested).length;
  if (activeCount >= maxActive) return;
  for (const raw of CFG.indexSeeds.slice(0, 50)) {
    if ([...jobs.values()].some(j => !j.done && j.root === normalizeUrl(raw))) continue;
    const lastRun = indexSeedState.get(raw) || 0;
    if (lastRun && CFG.indexRefreshMs > 0 && Date.now() - lastRun < CFG.indexRefreshMs) continue;
    if ([...jobs.values()].filter(j => !j.done && !j.stopRequested).length >= maxActive) break;
    try {
      const root = normalizeUrl(raw); if (!root) continue;
      await assertPublicUrl(root);
      const job = createJob(root, { pageAccelerator: CFG.crawlerPageAccelerator }); jobs.set(job.id, job); activeByRoot.set(root, job.id); indexSeedState.set(raw, Date.now());
      jobLog(job, "info", "Index seed crawl queued.", { source: "INDEX", seed: raw });
      scheduleCrawl(job, { seed: true });
    } catch (e) { indexSeedState.set(raw, Date.now()); serverLog("warn", "SEARCH", `Index seed rejected: ${raw} — ${e.message}`); }
  }
}



function browserCapabilitySignals(html = "", headers = {}) {
  const text = String(html || "");
  const lower = text.toLowerCase();
  const scriptCount = (text.match(/<script\b/gi) || []).length;
  const moduleCount = (text.match(/type\s*=\s*["']module["']/gi) || []).length;
  const fetchSignals = (text.match(/fetch\s*\(|xmlhttprequest|websocket|eventsource|indexeddb|localstorage|sessionstorage|serviceworker|history\.pushstate|history\.replacestate/gi) || []).length;
  const shellSignals = /<div[^>]+(?:id|class)=["'][^"']*(?:root|app|__next|__nuxt|svelte)[^"']*["'][^>]*>\s*<\/div>/i.test(text) || ((scriptCount + moduleCount) > 0 && text.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').trim().length < 500);
  const spa = /__next|__nuxt|webpack|vite|react|angular|vue|svelte|ng-version|roblox|rbxcdn|rbx\.com/i.test(text);
  
  
  const gameOrRemoteBrowser = /roblox\.com|rbxcdn\.com|browser\.lol|now\.gg|play\.google\.com\/store|geforce\.com\/games|msn\.com\/[a-z-]+\/play\/games|\/play\/games\/cg-|casualgamesgameplay|poki\.com\/[a-z-]+\/g\/|crazygames\.com\/[a-z0-9-]+\/|miniclip\.com\/game|kongregate\.com\/games|itch\.io\/embed|gamepix\.com\/play/i.test(lower);
  const scriptHeavy = scriptCount >= CFG.proxyJsHeavyThreshold && (fetchSignals >= 1 || moduleCount > 0 || shellSignals);
  const spaHeavy = spa && (fetchSignals >= 2 || shellSignals || moduleCount > 0);
  const heavy = shellSignals || fetchSignals >= 4 || scriptHeavy || spaHeavy || gameOrRemoteBrowser;
  return { scriptCount, moduleCount, fetchSignals, spa, shellSignals, heavy, gameOrRemoteBrowser, contentType: headers['content-type'] || headers['Content-Type'] || '' };
}




const FORCE_BROWSER_HOSTS = new Set([
  "roblox.com", "www.roblox.com", "web.roblox.com", "create.roblox.com",
  "browser.lol", "www.browser.lol",
  "now.gg", "www.now.gg",
  "geforce.com", "play.geforce.com",
  "poxel.io", "www.poxel.io"
]);
function hostNeedsRealBrowser(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase().replace(/^www\./, "");
    if (FORCE_BROWSER_HOSTS.has(h) || FORCE_BROWSER_HOSTS.has("www." + h)) return true;
    if (/(^|\.)roblox\.com$/.test(h) || /(^|\.)rbxcdn\.com$/.test(h)) return true;
    if (/(^|\.)browser\.lol$/.test(h)) return true;
    // MSN casual games (PolyTrack etc.) are MSAL-authenticated WebGL apps that
    // refuse to hydrate through the fast proxy — they need real Chromium.
    if (/(^|\.)msn\.com$/.test(h) && /^\/[a-z-]+\/play\/games\//i.test(u.pathname)) return true;
  } catch {}
  return false;
}





async function fetchOfficialJson(url, { timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
    return res;
  } finally { clearTimeout(t); }
}

app.post('/api/browser/capability', async (req, res) => {
  const raw = normalizeUrl(String(req.body?.url || ''));
  if (!raw) return respondError(res, 400, 'Invalid URL.', 'INVALID_URL');
  const proxySessionId = String(req.body?.proxySessionId || req.body?.sessionId || "");
  const youtubeHome = youtubeCompat.isYoutubeHomePage(raw);

  
  
  
  
  if (youtubeCompat.isYoutubeUrl(raw)) {
    if (CFG.youtubeFastProxyOnly) {
      return res.json({ ok: true, url: raw, mode: 'FAST_PROXY', lean: CFG.leanMode, youtubeFastProxyOnly: true });
    }
    const parsed = youtubeCompat.parseYoutubeUrl(raw);
    if (parsed) {
      return res.json({
        ok: true,
        url: raw,
        mode: 'OFFICIAL_EMBED',
        lean: CFG.leanMode,
        youtube: { videoId: parsed.videoId, kind: parsed.kind, embedUrl: youtubeCompat.buildEmbedUrl(parsed, req.get('origin') || undefined) },
      });
    }
    
    
    
  }

  try {
    await assertPublicUrl(raw);
    const result = await fetchCached(raw, { private: !canCacheSession(sessionManager.peek(proxySessionId)), sessionId: proxySessionId, accept: 'text/html,application/xhtml+xml', limit: Math.min(CFG.maxProxyTextBytes, 1024 * 1024), timeout: CFG.requestTimeoutMs, retries: 0, referrer: '' });
    const signals = browserCapabilitySignals(result.body?.toString('utf8') || '', { 'content-type': result.contentType });
    const challenge = detectChallenge(result.body?.toString('utf8') || '', result.contentType, result.status, { server: result.serverHeader, 'cf-mitigated': result.cfMitigated, 'cf-ray': result.cfRay, finalUrl: result.finalUrl });
    
    
    
    
    const lean = CFG.leanMode && !CFG.leanAutoBrowser;
    // When the browser engine is disabled (free plan / lean mode), never tell
    // the client to use the browser engine — it does not exist. Fall back to
    // FAST_PROXY so the fast proxy iframe is used directly instead of waiting
    // for a Chromium session that will never start.
    const browserAvailable = CFG.browserEnabled === true;
    const forceBrowser = browserAvailable && (hostNeedsRealBrowser(result.finalUrl || raw) || youtubeHome);
    
    
    
    
    signals.fullPage = fullPage.hasFullPageState(result.body?.toString('utf8') || '');
    let mode = 'FAST_PROXY';
    // Only a positively identified Cloudflare challenge or a must-have-Chromium host leaves the fast proxy.
    if (browserAvailable && ((challenge && challenge.provider === 'cloudflare') || forceBrowser)) mode = 'BROWSER_ENGINE';
    // Heavy/JS-rich pages (video sites etc.) run fine through the proxy; Chromium is
    // reserved for real challenges and hosts that cannot work without it.
    else if (signals.heavy) mode = 'ACCELERATED_PROXY';
    
    const failoverInfo = failoverController ? failoverController.breakerStatus(proxySessionId) : null;
    if (mode === 'BROWSER_ENGINE' && failoverInfo && failoverInfo.state === 'open') {
      mode = 'FAST_PROXY';
    }
    const hasSnapshot = snapshotStore && CFG.sessionCacheEnabled && canCacheSession(sessionManager.peek(proxySessionId))
      ? await snapshotStore.has(proxySessionId, result.finalUrl || raw) : false;
    res.json({ ok: true, url: result.finalUrl || raw, mode, lean: CFG.leanMode, challenge: challenge ? challenge.type : null, cloudflareChallenge: challenge?.provider === 'cloudflare', forceBrowser: !!forceBrowser, signals, fullPage: signals.fullPage, status: result.status, contentType: result.contentType, failover: failoverInfo, snapshot: hasSnapshot });
  } catch (e) {
    // When the browser engine is disabled, never fall back to BROWSER_ENGINE;
    // the client would wait for a Chromium session that will never start.
    const forceBrowser = CFG.browserEnabled === true && (hostNeedsRealBrowser(raw) || youtubeHome);
    // When Chromium is disabled, fall back to ACCELERATED_PROXY regardless of
    // lean mode — the browser engine is not running on this server.
    const mode = forceBrowser ? 'BROWSER_ENGINE' : 'ACCELERATED_PROXY';
    res.json({ ok: true, url: raw, mode, lean: CFG.leanMode, forceBrowser, reason: 'capability_probe_failed', error: e.message });
  }
});





app.post('/api/youtube/resolve', async (req, res) => {
  const raw = normalizeUrl(String(req.body?.url || ''));
  if (!raw || !youtubeCompat.isYoutubeUrl(raw)) return respondError(res, 400, 'Not a YouTube URL.', 'INVALID_URL');
  const parsed = youtubeCompat.parseYoutubeUrl(raw);
  if (!parsed) return respondError(res, 400, 'No playable video ID found in this URL.', 'YOUTUBE_NO_VIDEO_ID');
  let check;
  try { check = await youtubeCompat.checkEmbeddable(parsed.videoId, app.locals.veyraYoutubeFetch || fetchOfficialJson); }
  catch { check = { ok: false, code: 'YOUTUBE_UNAVAILABLE' }; }
  if (!check?.ok) return res.json({ ok: false, code: check?.code || 'YOUTUBE_UNAVAILABLE', videoId: parsed.videoId, kind: parsed.kind, isShortsUrl: parsed.kind === 'shorts', metadataSource: 'youtube-oembed', playbackVerified: false });
  res.json({
    ok: true,
    videoId: parsed.videoId,
    kind: parsed.kind,
    isShortsUrl: parsed.kind === 'shorts',
    startSeconds: parsed.startSeconds,
    list: parsed.list,
    index: parsed.index,
    canonicalUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(parsed.videoId)}`,
    title: check.title,
    authorName: check.authorName,
    thumbnailUrl: check.thumbnailUrl,
    metadataSource: 'youtube-oembed',
    playbackVerified: false,
    embedUrl: youtubeCompat.buildEmbedUrl(parsed, req.get('origin') || undefined),
  });
});







const EXT_STORE_FILE = path.join(__dirname, "..", "extension-store.json");
function safeExtensionCss(css) {
  const v = String(css || "");
  if (!v.trim() || v.length > 120000) throw new Error("Extension CSS is empty or exceeds 120 KB.");
  if (/@import\b|url\s*\(|javascript\s*:|expression\s*\(|-moz-binding|behavior\s*:|@font-face|@namespace\b/i.test(v)) throw new Error("Extension CSS may not import, fetch, execute scripts, or load external resources.");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v)) throw new Error("Extension CSS contains control characters.");
  let depth = 0; for (let i = 0; i < v.length; i++) { if (v[i] === "{") depth++; else if (v[i] === "}") { depth--; if (depth < 0) throw new Error("Extension CSS braces are unbalanced."); } }
  if (depth !== 0) throw new Error("Extension CSS braces are unbalanced.");
  return v;
}
function validateExtensionPackage(pkg) {
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("Extension package must be an object.");
  const id = String(pkg.id || "").trim(); if (!/^[a-z0-9][a-z0-9-_.]{1,63}$/i.test(id)) throw new Error("Invalid extension id.");
  const name = String(pkg.name || "").trim(); if (!name || name.length > 80) throw new Error("Invalid extension name.");
  const perms = Array.isArray(pkg.permissions) ? pkg.permissions.map(String) : []; if (perms.some(x => x !== "styles")) throw new Error("Only the styles permission is supported.");
  for (const k of ["js","script","scripts","content_scripts","background","service_worker","web_accessible_resources","externally_connectable"]) if (pkg[k]) throw new Error(`Unsupported extension capability: ${k}`);
  const files = pkg.files && typeof pkg.files === "object" ? pkg.files : {}; const css = safeExtensionCss(pkg.css ?? files["style.css"] ?? "");
  const matches = pkg.matches == null ? [] : Array.isArray(pkg.matches) ? pkg.matches.map(String).slice(0, 30) : [];
  if (matches.some(x => x.length > 120 || /[\r\n]/.test(x))) throw new Error("Invalid extension match pattern.");
  const integrity = crypto.createHash("sha256").update(JSON.stringify({ id, version: String(pkg.version || "1.0.0"), matches, css })).digest("hex");
  return { schema: "veyra-extension/v1", id, name, version: String(pkg.version || "1.0.0").slice(0, 20), description: String(pkg.description || "").slice(0, 300), author: String(pkg.author || "").slice(0, 100), publisher: String(pkg.publisher || "").slice(0, 100), permissions: ["styles"], matches, files: { "style.css": css }, published: !!pkg.published, verified: true, integrity,
    // Preserve the store catalog metadata (category, tags, rating, install
    // count, updated date) that the frontend uses to group the store list.
    category: String(pkg.category || "other").slice(0, 40),
    tags: Array.isArray(pkg.tags) ? pkg.tags.map(String).slice(0, 8) : [],
    rating: Number(pkg.rating) >= 0 && Number(pkg.rating) <= 5 ? Number(pkg.rating) : 0,
    installs: Number(pkg.installs) >= 0 ? Number(pkg.installs) : 0,
    updated: String(pkg.updated || "").slice(0, 20) };
}
function readExtensionStore() {
  let raw = []; try { raw = JSON.parse(fs.readFileSync(EXT_STORE_FILE, "utf8")); } catch { raw = []; }
  const out = []; for (const pkg of Array.isArray(raw) ? raw : []) { try { out.push(validateExtensionPackage(pkg)); } catch (e) { serverLog("warn", "STORE", `Rejected invalid published extension ${String(pkg?.id || "unknown")}: ${e.message}`); } }
  return out;
}
app.get("/api/extensions/store", (req, res) => res.json({ ok: true, extensions: readExtensionStore() }));
app.get("/api/extensions/store/:id", (req, res) => { const ext = readExtensionStore().find(x => x.id === req.params.id); if (!ext) return respondError(res, 404, "Extension not found.", "EXTENSION_NOT_FOUND"); res.json({ ok: true, extension: ext }); });
app.post("/api/extensions/verify", (req, res) => { try { const extension = validateExtensionPackage(req.body || {}); res.json({ ok: true, safe: true, extension, policy: { scripts: false, cookieAccess: false, networkImports: false, permissions: ["styles"] } }); } catch (e) { res.status(400).json({ ok: false, safe: false, reason: e.message, code: "EXTENSION_SECURITY_REJECTED" }); } });

const vpnErrStatus = code => ({ VPN_DISABLED: 503, VPN_NOT_CONFIGURED: 404, VPN_ALL_DOWN: 503, VPN_KILL_SWITCH: 503, VPN_TEST_FAILED: 502, VPN_NOT_CONNECTED: 409 })[code] || 400;




const { ServerRegistry } = require("./core/server-registry");
const serverRegistry = new ServerRegistry({ dataDir: CFG.authDataDir, persistence: mongoStore });
// Public rotation list: the browser merges this into its server pool after reaching any healthy origin.
app.get('/api/servers', async (req, res) => {
  await serverRegistry.ready();
  res.set("Cache-Control", "no-store").json(serverRegistry.publicView());
});
app.get('/api/admin/servers', requireAdmin, async (req, res) => {
  await serverRegistry.ready();
  res.set("Cache-Control", "no-store").json({ ok: true, ...serverRegistry.state });
});
app.put('/api/admin/servers', requireAdmin, express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const state = await serverRegistry.update(req.body || {});
    serverLog('info', 'SERVERS', `Admin updated server rotation: ${state.servers.length} server(s), strategy=${state.strategy}.`);
    res.json({ ok: true, ...state });
  } catch (e) { respondError(res, e.status || 500, e.message || "Could not save servers.", e.code || "SERVERS_SAVE_FAILED"); }
});

const deployRevision = /^[a-f0-9]{40}$/i.test(process.env.RENDER_GIT_COMMIT || "") ? process.env.RENDER_GIT_COMMIT : "";
app.get(['/health', '/api/health'], (req, res) => res.set("Cache-Control", "no-store")
  .json({ ok: true, api: "veyra", service: "VeyraServer", version: VEYRA_VERSION,
    uptime: Math.round(process.uptime()), plan: VEYRA_CONFIG.plan.label, time: new Date().toISOString(),
    persistence: { mode: mongoStore.connected ? "mongodb" : "local", mongoConfigured: mongoStore.enabled, mongoConnected: mongoStore.connected, relayStore: relayIdentities.report().backing },
    ...(deployRevision ? { revision: deployRevision } : {}) }));

let vpnProfileHydration, vpnProfileRefreshAt = 0;
function loadConfiguredVpnProfiles() {
  if (!mongoStore.enabled || Date.now() < vpnProfileRefreshAt) return Promise.resolve();
  if (vpnProfileHydration) return vpnProfileHydration;
  vpnProfileHydration = (async () => {
    for (const row of await mongoStore.loadVpnProfiles()) {
      const profile = vpnManager.parseProfile(row);
      if (profile && !vpnManager.get(profile.id)) vpnManager.addProfile(profile);
    }
    vpnProfileRefreshAt = Date.now() + 30_000;
  })().finally(() => { vpnProfileHydration = null; });
  return vpnProfileHydration;
}
app.get('/api/vpn/status', async (req, res) => {
  await loadConfiguredVpnProfiles().catch(() => {});
  res.set("Cache-Control", "no-store").json({ ok: true, ...vpnManager.status() });
});
app.get('/api/vpn/profiles', async (req, res) => {
  // Public catalog: the guest VPN picker needs it, so expose only what the
  // picker shows — never the exit address or credentials.
  const publicCatalog = () => vpnManager.list().map(p => ({ id: p.id, name: p.name, type: p.type, region: p.region, group: p.group, source: p.source }));
  await loadConfiguredVpnProfiles().catch(() => {});
  res.set("Cache-Control", "no-store").json({ ok: true, enabled: vpnManager.enabled, profiles: publicCatalog(), defaultProfile: vpnManager.defaultProfileId || null });
});
app.post('/api/vpn/test', async (req, res, next) => {
  if (!requireUserGuard(req, res, next)) return;
  try {
    const result = await vpnManager.test(String(req.body?.profileId || ''));
    res.json({ ok:true, ...result });
  } catch (e) { respondError(res, vpnErrStatus(e.code), e.message, e.code || 'VPN_TEST_ERROR', { profile: e.profile }); }
});
app.post('/api/vpn/health', async (req, res, next) => {
  if (!requireUserGuard(req, res, next)) return;
  if (!vpnManager.enabled) return respondError(res, 503, 'Veyra VPN is disabled on this server.', 'VPN_DISABLED');
  res.json({ ok: true, results: await vpnManager.checkAll(), profiles: vpnManager.list() });
});
app.post('/api/vpn/connect', async (req, res) => {
  try {
    const sid = normalizeSessionId(req.body?.sessionId || req.body?.sid);
    if (!requireSessionOwnership(req, res, sid)) return;
    if (sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
    const record = sessionRecord(sid);
    const requested = String(req.body?.profileId || '');
    
    
    
    
    const candidate = vpnManager.get(requested);
    if (candidate) await vpnManager.test(candidate.id);
    if (record.abort.signal.aborted || sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
    const result = vpnManager.connect(sid, requested, { region: String(req.body?.region || ''), group: String(req.body?.group || '') });
    record.vpnProfileId = result.profile?.id || null;
    res.json({ ok:true, ...result, note:'Every request from this Veyra session (proxy, crawler and Chromium) now leaves through the VPN exit. If the tunnel drops, the kill switch blocks traffic instead of falling back to the server IP.' });
  } catch (e) { respondError(res, vpnErrStatus(e.code), e.message, e.code || 'VPN_CONNECT_ERROR'); }
});
app.post('/api/vpn/disconnect', (req, res) => {
  try {
    const sid = normalizeSessionId(req.body?.sessionId || req.body?.sid);
    if (!requireSessionOwnership(req, res, sid)) return;
    vpnManager.disconnect(sid);
    const ps = sessionRecord(sid); ps.vpnProfileId = null;
    res.json({ ok:true, connected:false });
  } catch (e) { respondError(res, 400, e.message, e.code || 'VPN_DISCONNECT_ERROR'); }
});
app.post('/api/vpn/rotate', (req, res) => {
  try {
    const sid = normalizeSessionId(req.body?.sessionId || req.body?.sid);
    if (!requireSessionOwnership(req, res, sid)) return;
    const result = vpnManager.rotate(sid);
    sessionRecord(sid).vpnProfileId = result.profile?.id || null;
    res.json({ ok: true, ...result });
  } catch (e) { respondError(res, vpnErrStatus(e.code), e.message, e.code || 'VPN_ROTATE_ERROR'); }
});
app.get('/api/vpn/session', (req, res) => {
  const sid = String(req.query.sid || req.query.sessionId || '');
  if (!requireSessionOwnership(req, res, sid)) return;
  res.json({ ok: true, ...vpnManager.sessionInfo(sid) });
});
app.get('/api/vpn/ip', async (req, res) => {
  const sid = String(req.query.sid || req.query.sessionId || '');
  if (!requireSessionOwnership(req, res, sid)) return;
  try { res.json({ ok: true, ...(await vpnManager.exitIpForSession(sid)) }); }
  catch (e) { respondError(res, vpnErrStatus(e.code) === 400 ? 502 : vpnErrStatus(e.code), e.message, e.code || 'VPN_IP_ERROR'); }
});

// ── Veyra VPN, from the relay app's side ───────────────────────────────────
// The relay app is the one program that holds a pairing and can also ask about
// exits, so the desktop window lists them and asks a plain yes-or-no question
// before pointing a session anywhere. Every route below answers for the session
// behind the relay code rather than for a cookie, because the machine holding
// the tunnel is not the machine holding the browser session.
app.get('/api/relay/vpn', async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  await loadConfiguredVpnProfiles().catch(() => {});
  const sid = verdict.sid || '';
  const info = sid ? vpnManager.sessionInfo(sid) : null;
  const connected = Boolean(info && info.connected);
  res.json({
    ok: true,
    enabled: vpnManager.enabled !== false,
    profiles: vpnManager.list(),
    connected,
    profile: connected ? info.profile : null,
    session: info,
    defaultProfile: vpnManager.defaultProfileId || null,
    note: connected
      ? 'This session already leaves through an exit. Pick another to move it, or disconnect to go back to the relay computer\'s own connection.'
      : 'Every exit this server offers. Nothing connects until the relay app asks on this computer.'
  });
});

app.post('/api/relay/vpn/connect', express.json({ limit: '8kb' }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  // A durable relay identity can answer for a code with no session open behind
  // it. There is then nothing to point at an exit, and saying so beats
  // connecting a session the visitor cannot see.
  if (!verdict.sid) {
    return respondError(res, 409, 'This relay code has no live session right now. Open Veyra and start a session, then connect the exit again.', 'RELAY_NO_SESSION');
  }
  await loadConfiguredVpnProfiles().catch(() => {});
  try {
    const profileId = String(req.body?.profileId || '');
    if (!profileId) return respondError(res, 400, 'Choose an exit first.', 'VPN_PROFILE_REQUIRED');
    if (!vpnManager.get(profileId)) return respondError(res, 404, 'That exit is no longer offered by this server.', 'VPN_NOT_CONFIGURED');
    const result = vpnManager.connect(verdict.sid, profileId, {
      region: String(req.body?.region || ''),
      group: String(req.body?.group || '')
    });
    sessionRecord(verdict.sid).vpnProfileId = result.profile?.id || null;
    console.log(`[relay] session ${verdict.sid} now leaves through ${result.profile?.name || profileId}`);
    res.json({
      ok: true,
      profile: result.profile,
      session: vpnManager.sessionInfo(verdict.sid),
      note: 'Every request from this Veyra session now leaves through that exit. If the tunnel drops, the kill switch blocks traffic instead of falling back to this server\'s own address.'
    });
  } catch (e) {
    respondError(res, vpnErrStatus(e.code), e.message, e.code || 'VPN_CONNECT_ERROR', { profile: e.profile });
  }
});

app.post('/api/relay/vpn/disconnect', express.json({ limit: '2kb' }), async (req, res) => {
  const verdict = await relayAccessFor(req.query.code, req);
  if (!verdict.ok) return refuseRelay(res, verdict);
  noteRelayLiveness(verdict);
  res.setHeader('cache-control', 'no-store');
  if (!verdict.sid) return res.json({ ok: true, connected: false, note: 'No live session was using an exit.' });
  try {
    vpnManager.disconnect(verdict.sid);
    sessionRecord(verdict.sid).vpnProfileId = null;
    console.log(`[relay] session ${verdict.sid} left its VPN exit`);
    res.json({ ok: true, connected: false, session: vpnManager.sessionInfo(verdict.sid) });
  } catch (e) {
    respondError(res, 400, e.message, e.code || 'VPN_DISCONNECT_ERROR');
  }
});




app.get('/api/vpn/list', async (req, res) => {
  try {
    const dbProfiles = mongoStore.enabled ? (await mongoStore.loadVpnProfiles()) : [];
    const envProfiles = vpnManager.list().map(p => ({ id: p.id, name: p.name, type: p.type, region: p.region, group: p.group, source: 'env' }));
    const envIds = new Set(envProfiles.map(p => p.id));
    
    const db = dbProfiles.filter(p => !envIds.has(p.id)).map(p => {
      const profile = vpnManager.parseProfile(p);
      return profile ? { ...vpnManager.publicProfile(profile), source: 'db' } : null;
    }).filter(Boolean);
    res.json({ ok: true, profiles: [...envProfiles, ...db], envCount: envProfiles.length, dbCount: db.length });
  } catch (e) { respondError(res, 500, e.message, 'VPN_LIST_ERROR'); }
});

app.post('/api/vpn/custom', async (req, res, next) => {
  if (!requireUserGuard(req, res, next)) return;
  const { name, type, server, username, password, region, config, id } = req.body || {};
  if (!name) return respondError(res, 400, 'VPN name is required', 'VPN_NAME_REQUIRED');
  const validTypes = ['socks5', 'http', 'https', 'wireguard'];
  if (!validTypes.includes(type)) return respondError(res, 400, `Invalid VPN type. Supported: ${validTypes.join(', ')}`, 'VPN_INVALID_TYPE');
  
  if (type === 'wireguard' && config) {
    if (!/\[Interface\]/i.test(config) || !/\[Peer\]/i.test(config)) {
      return respondError(res, 400, 'WireGuard config needs [Interface] and [Peer] sections', 'VPN_INVALID_WG_CONFIG');
    }
  }
  if (type !== 'wireguard' && !server) {
    return respondError(res, 400, 'Server address is required for proxy-type VPNs', 'VPN_SERVER_REQUIRED');
  }
  const profileId = id || `custom_${Date.now().toString(36)}`;
  try {
    if (type !== 'wireguard') {
      await assertPublicVpnServer(server);
    } else {
      const endpoint = (String(config || '').match(/^\s*Endpoint\s*=\s*([^\s]+)/mi) || [])[1] || '';
      if (!endpoint) return respondError(res, 400, 'WireGuard config needs a Peer Endpoint', 'VPN_INVALID_WG_CONFIG');
      const ep = endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '');
      const hostPart = ep.startsWith('[') ? ep.slice(1, ep.indexOf(']')) : ep.split(':')[0];
      if (!hostPart || /^(localhost|\.local)$/i.test(hostPart)) return respondError(res, 400, 'Private/local VPN endpoints are blocked.', 'VPN_PRIVATE_ENDPOINT');
      if (net.isIP(hostPart) && !assertIpPublic(hostPart)) return respondError(res, 400, 'Private/local VPN endpoints are blocked.', 'VPN_PRIVATE_ENDPOINT');
    }
    const profileData = {
      id: profileId,
      name: String(name).slice(0, 100),
      type,
      server: server || '',
      username: username || '',
      password: password || '',
      region: region || '',
      config: type === 'wireguard' ? config : '',
      provider: 'User Custom',
      source: 'db',
      createdAt: new Date().toISOString(),
    };
    const profile = vpnManager.addProfile(profileData);
    if (!profile) return respondError(res, 400, 'Invalid VPN configuration', 'VPN_INVALID_CONFIG');
    
    if (mongoStore.enabled) await mongoStore.saveVpnProfile(profileData);
    serverLog('info', 'VPN', `VPN profile saved: ${name} (${type}) [${mongoStore.enabled ? 'persisted' : 'in-memory only'}]`);
    res.json({ ok: true, profileId, profile: vpnManager.publicProfile(profile), persisted: mongoStore.enabled });
  } catch (e) {
    respondError(res, 400, e.message, 'VPN_ADD_FAILED');
  }
});

app.delete('/api/vpn/custom/:profileId', async (req, res, next) => {
  if (!requireUserGuard(req, res, next)) return;
  const pid = String(req.params.profileId || '');
  if (!pid) return respondError(res, 400, 'Profile ID is required', 'VPN_ID_REQUIRED');
  vpnManager.removeProfile(pid);
  if (mongoStore.enabled) await mongoStore.deleteVpnProfile(pid);
  serverLog('info', 'VPN', `VPN profile deleted: ${pid}`);
  res.json({ ok: true, deleted: pid });
});



function sessionInfo(sid, rec) {
  const expiresAt = sessionManager.expiresAt(rec);
  // A session the visitor's relay is carrying has no expiry and no countdown:
  // its work runs on their own computer, so the plan's minutes are untouched.
  // `unlimited` says so explicitly, because a missing countdown otherwise looks
  // like a status the app has not received yet.
  return { sessionId: sid, active: true, createdAt: new Date(rec.createdAt).toISOString(), lastUsed: new Date(rec.lastUsed).toISOString(),
    timeLimitMs: sessionManager.relayHeld(rec) ? null : ((rec.timeLimitMs ?? sessionManager.timeLimitMs) || null),
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null, remainingMs: sessionManager.remainingMs(rec), unlimited: expiresAt == null, relayHeld: sessionManager.relayHeld(rec),
    idleExpiresInMs: Math.max(0, sessionManager.idleTtlMs - (Date.now() - rec.lastUsed)), cookies: rec.cookies.size, requests: rec.requests,
    serverTime: new Date().toISOString(), guest: !rec.userId, incognito: !!rec.incognito, vpn: vpnManager.sessionInfo?.(sid) || null };
}
app.get('/api/sessions', requireAdmin, (req, res) => res.json({ ok: true, ...sessionManager.report(), vpnConnections: vpnManager.status().connections, browser: browserEngine.status(), failover: failoverController ? failoverController.report() : null, snapshots: snapshotStore ? snapshotStore.report() : null }));
// ---------- Session capability credentials ----------
// The session id names a session; it must not authorize one. Every reading or
// mutating route also needs either the per-session secret (v1/v2), a request
// signature derived from it (v3), or a short-lived scoped token (v4).
const CAPABILITY_KEY = crypto.randomBytes(32);
const CAPABILITY_TTL_MS = 10 * 60 * 1000;
const SESSION_CAPABILITY_SCOPES = Object.freeze(["session:read", "session:write", "vpn:control", "cast:control", "browser:control"]);
const seenSignatures = new Map();

function requestSessionSid(req) {
  // Express routes case-insensitively, so these patterns must be too: a
  // mixed-case /api/SESSION/<sid>/cookies otherwise reached the handler with no
  // secret check at all.
  const m = String(req.path || "").match(/^\/(?:api\/)?session\/([^/?#]+)/i);
  if (m) return normalizeSessionId(decodeURIComponent(m[1]));
  // Only these surfaces take a session id in the body or query. A proxied
  // page carries ?sid= so it can use the session's cookie jar; requiring a
  // secret there would break ordinary browsing, and a frame cannot send one.
  if (!/^\/(?:api\/)?(?:vpn|cast|browser)\//i.test(String(req.path || ""))) return "";
  const candidate = req.body?.sessionId || req.body?.sid || req.query?.sid || req.query?.sessionId || req.get?.("x-veyra-proxy-session") || "";
  return normalizeSessionId(candidate);
}
function sessionSecretMatches(req, rec) {
  const got = String(req.get("x-veyra-session-secret") || "");
  const want = String(rec?.secret || "");
  return !!want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
function bodyDigest(req) {
  return crypto.createHash("sha256").update(req.rawBody || Buffer.alloc(0)).digest("hex");
}
function signedRequestProblem(req, rec) {
  const ts = Number(req.get("x-veyra-timestamp") || 0);
  const nonce = String(req.get("x-veyra-nonce") || "");
  const signature = String(req.get("x-veyra-signature") || "");
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return ["This signed request is outside the five-minute window.", "SIGNATURE_EXPIRED"];
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(nonce)) return ["This signed request is missing a nonce.", "SIGNATURE_NONCE_REQUIRED"];
  if (!signature) return ["This version needs a signed request.", "SIGNATURE_REQUIRED"];
  const path = req.apiOriginalPath || req.path;
  const canonical = `${req.method}\n${path}\n${ts}\n${nonce}\n${bodyDigest(req)}`;
  const want = crypto.createHmac("sha256", String(rec.secret || "")).update(canonical).digest("base64url");
  if (signature.length !== want.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(want))) return ["This request signature is not valid for this session.", "SIGNATURE_INVALID"];
  const now = Date.now();
  for (const [key, expiresAt] of seenSignatures) if (expiresAt <= now) seenSignatures.delete(key);
  const replayKey = `${rec.id}:${nonce}`;
  if (seenSignatures.has(replayKey)) return ["This signed request was already used.", "SIGNATURE_REPLAYED"];
  seenSignatures.set(replayKey, now + 10 * 60 * 1000);
  while (seenSignatures.size > 5000) seenSignatures.delete(seenSignatures.keys().next().value);
  return null;
}
function capabilityScopeFor(req) {
  const path = String(req.path || "").replace(/^\/api/, "");
  if (/^\/vpn(\/|$)/.test(path)) return "vpn:control";
  if (/^\/cast(\/|$)/.test(path)) return "cast:control";
  if (/^\/browser(\/|$)/.test(path)) return "browser:control";
  if (/^\/session(\/|$)/.test(path)) return (req.method === "GET" || req.method === "HEAD") ? "session:read" : "session:write";
  return "session:read";
}
function issueSessionCapability(rec) {
  const exp = Date.now() + CAPABILITY_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ v: 4, sid: rec.id, scopes: SESSION_CAPABILITY_SCOPES, iat: Date.now(), exp, jti: crypto.randomBytes(9).toString("base64url") })).toString("base64url");
  const sig = crypto.createHmac("sha256", CAPABILITY_KEY).update(payload).digest("base64url");
  return { token: `v4.${payload}.${sig}`, scopes: [...SESSION_CAPABILITY_SCOPES], expiresAt: new Date(exp).toISOString() };
}
function capabilityProblem(req, rec) {
  const token = String(req.get("x-veyra-capability") || "");
  if (!token) return ["This version needs a scoped capability token.", "CAPABILITY_REQUIRED"];
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v4") return ["This capability token is not valid.", "CAPABILITY_INVALID"];
  const want = crypto.createHmac("sha256", CAPABILITY_KEY).update(parts[1]).digest("base64url");
  if (parts[2].length !== want.length || !crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(want))) return ["This capability token is not valid.", "CAPABILITY_INVALID"];
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); } catch { return ["This capability token is not valid.", "CAPABILITY_INVALID"]; }
  if (payload.sid !== rec.id) return ["This capability token belongs to another session.", "CAPABILITY_WRONG_SESSION"];
  if (!(Number(payload.exp) > Date.now())) return ["This capability token expired. Ask Veyra for a fresh one.", "CAPABILITY_EXPIRED"];
  const needed = capabilityScopeFor(req);
  if (!Array.isArray(payload.scopes) || !payload.scopes.includes(needed)) return [`This capability token does not grant ${needed}.`, "CAPABILITY_SCOPE"];
  return null;
}
function enforceVersionAuth(req, res, next) {
  const sid = requestSessionSid(req);
  if (!sid) return next();
  const rec = sessionManager.peek(sid);
  if (!rec) return next();
  const version = req.apiVersion;
  if (version === 2) {
    if (sessionSecretMatches(req, rec)) return next();
    return respondError(res, 403, "This Veyra session needs its session secret.", "SESSION_SECRET_REQUIRED");
  }
  if (version === 3) {
    const problem = signedRequestProblem(req, rec);
    if (!problem) return next();
    return respondError(res, 403, problem[0], problem[1]);
  }
  if (version === 4) {
    const problem = capabilityProblem(req, rec);
    if (!problem) return next();
    return respondError(res, 403, problem[0], problem[1]);
  }
  return next();
}

function sessionPolicySummary() {
  return {
    ...runtimeSessionPolicy,
    activeSessions: sessionManager.size,
    note: 'Changes apply immediately to new sessions. Active-session duration changes require applyExisting=true.'
  };
}
app.get('/api/admin/session-policy', requireAdmin, (req, res) => res.json({ ok: true, policy: sessionPolicySummary() }));
app.put('/api/admin/session-policy', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const clamp = (value, min, max, label) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw Object.assign(new Error(`${label} must be between ${min} and ${max}.`), { code: 'SESSION_POLICY_INVALID', status: 400 });
    return Math.round(n);
  };
  try {
    // Inputs are milliseconds so the API remains unambiguous; the panel uses minutes.
    const guest = clamp(body.guestTimeLimitMs, 0, 7 * 24 * 60 * 60 * 1000, 'Guest session limit');
    // 0 already means "no time limit" to a session, so an administrator can hold
    // one forever; finite values are bounded generously rather than at a week.
    const admin = clamp(body.adminTimeLimitMs, 0, 10 * 365 * 24 * 60 * 60 * 1000, 'Admin session limit');
    const idle = clamp(body.idleTtlMs, 60 * 1000, 24 * 60 * 60 * 1000, 'Idle timeout');
    const age = clamp(body.maxAgeMs, 10 * 60 * 1000, 7 * 24 * 60 * 60 * 1000, 'Maximum age');
    const max = clamp(body.maxSessions, 10, 5000, 'Maximum sessions');
    Object.assign(runtimeSessionPolicy, { guestTimeLimitMs: guest, adminTimeLimitMs: admin, idleTtlMs: idle, maxAgeMs: age, maxSessions: max });
    sessionManager.timeLimitMs = guest;
    sessionManager.idleTtlMs = idle;
    sessionManager.hardTtlMs = age;
    sessionManager.maxSessions = max;
    sessionManager.enforceCap();
    let applied = 0;
    if (body.applyExisting === true) {
      for (const rec of sessionManager.sessions.values()) {
        rec.timeLimitMs = rec.role === 'admin' ? admin : guest;
        rec.renewedMs = 0;
        applied += 1;
      }
      // Do not leave sessions usable until the next sweep after shortening a policy.
      void sessionManager.sweep();
    }
    await sessionPolicyFile.save({ guestTimeLimitMs: guest, adminTimeLimitMs: admin, idleTtlMs: idle, maxAgeMs: age, maxSessions: max, savedBy: 'admin-api' });
    serverLog('info', 'SESSION', `Admin updated session policy: guest=${guest}ms admin=${admin}ms idle=${idle}ms age=${age}ms max=${max}${body.applyExisting === true ? `; applied to ${applied} active session(s)` : ''}. Saved for the next restart.`);
    res.json({ ok: true, policy: sessionPolicySummary(), appliedExisting: applied });
  } catch (e) { respondError(res, e.status || 400, e.message, e.code || 'SESSION_POLICY_INVALID'); }
});
// ----- Subscriptions: what a plan includes -----------------------------------
// Assigning a plan is an administrator action. The account may be named by id
// or by the email used to sign in, because that is what an administrator has.
function accountIdFor(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const direct = authStore.userById(raw);
  if (direct) return direct.id;
  const byEmail = authStore.users.get(authStore.byEmail.get(raw.toLowerCase()));
  return byEmail?.id || "";
}
app.get('/api/admin/subscriptions', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true, ...subscriptions.report(),
    sessionPolicy: { adminTimeLimitMs: runtimeSessionPolicy.adminTimeLimitMs, guestTimeLimitMs: runtimeSessionPolicy.guestTimeLimitMs }
  });
});
app.put('/api/admin/subscriptions/:account', requireAdmin, async (req, res) => {
  await subscriptions.ready;
  const accountId = accountIdFor(req.params.account);
  if (!accountId) return respondError(res, 404, 'No account matches that id or email.', 'SUBSCRIPTION_ACCOUNT_UNKNOWN');
  try {
    const entry = subscriptions.assign(accountId, req.body?.plan, {
      sessionMinutes: req.body?.sessionMinutes ?? null,
      by: req.veyraUser?.email || 'admin-api',
      note: req.body?.note || ''
    });
    res.json({ ok: true, accountId, ...entry });
  } catch (error) {
    respondError(res, error.status || 400, error.message, error.code || 'SUBSCRIPTION_INVALID');
  }
});
app.delete('/api/admin/subscriptions/:account', requireAdmin, async (req, res) => {
  await subscriptions.ready;
  const accountId = accountIdFor(req.params.account);
  if (!accountId) return respondError(res, 404, 'No account matches that id or email.', 'SUBSCRIPTION_ACCOUNT_UNKNOWN');
  const cleared = subscriptions.clear(accountId);
  res.json({ ok: true, accountId, cleared, plan: subscriptions.planKeyFor(accountId) });
});
app.post('/api/session', async (req, res) => {
  await subscriptions.ready;
  // A test session is deliberately not tied to a visitor account even if the
  // caller also happens to send a cookie: the token only reviews relay access.
  const agentTest = agentTestTokenMatches(req);
  const user = agentTest ? null : authStore.userFromRequest(req);
  const sid = crypto.randomUUID().replaceAll("-", "");
  const isAdmin = !!(user && authStore.roleFor(user.email) === "admin");
  const role = isAdmin ? "admin" : "user";
  // The subscription decides how long a session may live: an administrator's
  // duration comes from the session policy, a paid plan from its own minutes,
  // and a free account keeps the configured guest limit.
  const limitInfo = agentTest
    ? { limitMs: AGENT_TEST_SESSION_MS, source: "agent-test", plan: AGENT_TEST_ACCESS.plan }
    : subscriptions.sessionLimitMsFor({ userId: user?.id || "", role, policy: runtimeSessionPolicy });
  const rec = sessionManager.create(sid, { timeLimitMs: limitInfo.limitMs });
  rec.userId = user?.id || null;
  rec.role = role;
  rec.plan = limitInfo.plan;
  rec.limitSource = limitInfo.source;
  rec.agentTest = agentTest;

  rec.incognito = agentTest ? false : req.body?.incognito === true;
  // Relay pairing identity is separate from the session id: the code is what
  // the relay program uses, the secret proves this caller created the session.
  // A signed-in visitor gets the account's durable relay identity, so the
  // command already running on their computer keeps answering across sessions.
  // Guests and incognito still get a per-session identity, because there is no
  // account to attach a permanent one to.
  if (rec.userId && !rec.incognito) await relayIdentities.ready;
  const durableRelay = rec.userId && !rec.incognito
    ? relayIdentities.forUser(rec.userId, { role, origin: String(req.get('origin') || '') })
    : null;
  rec.relayCode = durableRelay?.code || crypto.randomBytes(12).toString('base64url');
  rec.relaySecret = durableRelay?.secret || crypto.randomBytes(24).toString('base64url');
  rec.relayPermanent = !!durableRelay;
  if (durableRelay) deviceEgress.pairSession(sid, durableRelay.code);
  if (rec.userId && !rec.incognito && mongoStore.enabled) {
    try {
      const cookies = await mongoStore.getUserSessionCookies(rec.userId);
      if (cookies) sessionManager.importPlaywrightCookies(sid, cookies);
    } catch {}
  }
  res.status(201).json({
    ok: true, ...sessionInfo(sid, rec), user: user ? authStore.publicUser(user) : null,
    relay: { code: rec.relayCode, secret: rec.relaySecret, permanent: !!rec.relayPermanent, expiresAt: rec.relayPermanent || !rec.timeLimitMs ? null : new Date((rec.createdAt || Date.now()) + rec.timeLimitMs).toISOString() },
    sessionSecret: rec.secret,
    capabilities: issueSessionCapability(rec),
    api: { current: 2, versions: ["1 (legacy, secret required)", "2 (session secret)", "3 (signed request)", "4 (scoped capability)"] },
    plan: agentTest ? AGENT_TEST_ACCESS : subscriptions.describe({ userId: user?.id || "", role }), sessionLimitSource: limitInfo.source
  });
});
// (Removed) /api/handoff/login, /api/handoff/return and
// /api/handoff/cookies (bookmarklet + paste cookie import). Sign-in and
// verification happen inside the fast proxy in the session's own cookie
// jar; no cookie ever crosses between the user's browser and a Veyra
// session, or between two Veyra sessions. The session-cookie endpoints
// below remain: the app uses them to display and clear the session's own
// jar (devtools cookie panel), never to import foreign cookies.
app.get('/api/session/:sid', (req, res) => {
  const sid = String(req.params.sid);
  if (sessionManager.checkLimit(sid)) return res.json({ ok: true, sessionId: sid, active: false, expired: true, reason: "SESSION_EXPIRED" });
  const rec = sessionManager.peek(sid);
  if (!rec) return res.json({ ok: true, sessionId: sid, active: false });
  res.json({ ok: true, ...sessionInfo(sid, rec) });
});
app.post('/api/session/:sid/heartbeat', (req, res) => {
  const sid = String(req.params.sid);
  if (sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired due to inactivity or its time limit.", "SESSION_EXPIRED");
  let rec; try { rec = sessionManager.touch(sid); } catch (e) { return respondError(res, e.status || 400, e.message, e.code || "SESSION_ERROR"); }
  for (const browserSid of rec.browserSessions || []) {
    try { browserEngine.renewLease(browserSid, 'heartbeat'); } catch {}
  }
  res.json({ ok: true, ...sessionInfo(sid, rec), browserLeaseRenewed: (rec.browserSessions || []).length });
});

app.get('/api/session/:sid/cookies', (req, res) => {
  const sid = String(req.params.sid);
  if (sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
  const rec = sessionManager.peek(sid);
  if (!rec) return res.json({ ok: true, cookies: [] });
  const host = String(req.query.host || "").toLowerCase();
  const cookies = [...rec.cookies.values()].filter(c => !host || (c.hostOnly ? c.domain === host : cookieDomainMatches(host, c.domain)))
    .map(c => ({ name: c.name, value: c.value, domain: (c.hostOnly ? "" : ".") + c.domain.replace(/^\./, ""), path: c.path, secure: c.secure, expires: c.expiresAt ? new Date(c.expiresAt).toISOString() : "Session", size: c.name.length + String(c.value).length }));
  res.json({ ok: true, cookies });
});
app.delete('/api/session/:sid/cookies', (req, res) => {
  const rec = sessionManager.peek(String(req.params.sid));
  if (!rec) return res.json({ ok: true, deleted: 0 });
  const name = String(req.query.name || ""), domain = String(req.query.domain || "").replace(/^\./, "").toLowerCase();
  let n = 0;
  for (const [k, c] of [...rec.cookies]) if ((!name || c.name === name) && (!domain || c.domain.replace(/^\./, "") === domain)) { rec.cookies.delete(k); n += 1; }
  if (rec.userId && mongoStore.enabled) void mongoStore.putUserSessionCookies(rec.userId, sessionManager.exportPlaywrightCookies(rec.id));
  res.json({ ok: true, deleted: n });
});
// Relay credentials for a live session, so the browser can show the command in
// Settings instead of only on the page that a site refused. The session secret
// is required (the versioned and legacy guards both enforce it), because the
// code plus secret lets its holder answer requests for this session.
app.get('/api/session/:sid/relay', async (req, res) => {
  const sid = String(req.params.sid);
  if (sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
  const rec = sessionManager.peek(sid);
  if (!rec) return respondError(res, 404, "Session not found.", "SESSION_NOT_FOUND");
  // A signed-in visitor's relay is permanent: attach the account identity on
  // first look, so sessions created before this existed are upgraded in place.
  if (rec.userId && !rec.incognito && !rec.relayPermanent && !rec.relayOff && !rec.relayExplicit) await relayIdentities.ready;
  if (rec.userId && !rec.incognito && !rec.relayPermanent && !rec.relayOff && !rec.relayExplicit) {
    const identity = relayIdentities.forUser(rec.userId, { role: rec.role || 'user' });
    if (identity) {
      rec.relayCode = identity.code;
      rec.relaySecret = identity.secret;
      rec.relayPermanent = true;
      deviceEgress.pairSession(sid, identity.code);
    }
  }
  if (!rec.relayCode || !rec.relaySecret) {
    return respondError(res, 409,
      rec.relayOff ? "You disconnected this session's relay. Connect one to carry this session again." : "This session has no relay identity.",
      rec.relayOff ? "RELAY_DISCONNECTED" : "RELAY_NOT_ISSUED");
  }
  res.json({
    ok: true,
    code: rec.relayCode,
    secret: rec.relaySecret,
    connected: deviceEgress.connected(rec.relayCode),
    permanent: !!rec.relayPermanent,
    // While a relay is connected it carries every request for this session, so
    // the app must not offer a Chromium or proxy escape for a page that is
    // already loading from the visitor's own computer.
    mode: RELAY_MODE,
    only: RELAY_MODE !== "fallback" && deviceEgress.connected(rec.relayCode),
    // Permanent relays have no expiry: they stop when the program stops.
    expiresAt: rec.relayPermanent || !rec.timeLimitMs ? null : new Date(rec.createdAt + rec.timeLimitMs).toISOString(),
    scriptUrl: RELAY_SCRIPT_URL
  });
});
// Turning a relay off is the visitor's decision, not a timeout. Revoking ends
// the identity for good; the next Settings visit mints a fresh one.
app.post('/api/relay/revoke', (req, res) => {
  const code = normalizeRelayCode(req.body?.code);
  const secret = String(req.body?.secret || '');
  const identity = code ? relayIdentities.verify(code, secret) : null;
  if (!identity) return respondError(res, 404, "That relay identity is not active.", "RELAY_NOT_FOUND");
  relayIdentities.revoke(code);
  for (const [id, rec] of sessionManager.sessions) {
    if (rec.relayCode === code) { rec.relayPermanent = false; rec.relayExplicit = false; rec.relayCode = ''; rec.relaySecret = ''; deviceEgress.unpairSession?.(id); }
  }
  res.json({ ok: true, revoked: true });
});
app.post('/api/session/:sid/prefs', (req, res) => {
  const sid = String(req.params.sid);
  if (sessionManager.checkLimit(sid)) return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
  let rec; try { rec = sessionManager.touch(sid); } catch (e) { return respondError(res, e.status || 400, e.message, e.code || "SESSION_ERROR"); }
  const prefs = { ...(rec.prefs || {}) };
  if (typeof req.body?.blockTrackers === "boolean") prefs.blockTrackers = req.body.blockTrackers;
  // The page engine chosen in Settings. `relayOnly: true` pins every request to
  // the paired relay (nothing escalates to Chromium), `false` is the legacy
  // opt-out, and absence means "use the relay whenever it is connected".
  if (typeof req.body?.relayOnly === "boolean") prefs.relayOnly = req.body.relayOnly;
  if (typeof req.body?.pageEngine === "string" && ["relay", "relay-chromium", "relay-both", "proxy", "browser", "auto"].includes(req.body.pageEngine)) prefs.pageEngine = req.body.pageEngine;
  rec.prefs = prefs;
  res.json({ ok: true, prefs: rec.prefs, blocked: rec.blocked || 0 });
});
const closeSession = (req, res) => { const closed = sessionManager.close(String(req.params.sid)); res.json({ ok: true, closed }); };
app.delete('/api/session/:sid', closeSession);
app.post('/api/session/:sid/close', express.text({ type: () => true, limit: '4kb' }), closeSession);




function authFail(res, e) { respondError(res, e.status || 400, e.message, e.code || "AUTH_ERROR"); }
function clientIp(req) { return String(req.ip || req.socket?.remoteAddress || ""); }
function requireUser(req, res, next) {
  const user = authStore.userFromRequest(req);
  if (!user) return respondError(res, 401, "Sign in to continue.", "AUTH_REQUIRED");
  req.veyraUser = user; next();
}
function requireUserGuard(req, res) {
  const user = authStore.userFromRequest(req);
  if (!user) { respondError(res, 401, "Sign in to continue. VPN profiles are tied to an account.", "AUTH_REQUIRED"); return false; }
  req.veyraUser = user; return true;
}
function isAdminRequest(req) {
  const user = authStore.userFromRequest(req);
  if (user && authStore.roleFor(user.email) === "admin") return true;
  return configEditAllowed(req);
}
function requireAdmin(req, res, next) {
  if (!CFG.adminGate || isAdminRequest(req)) return next();
  respondError(res, 403, "This area is for Veyra administrators only.", "ADMIN_REQUIRED");
}
function isGateStaffRequest(req) {
  if (accessGate?.isAdminRequest(req)) return true;
  const user = authStore.userFromRequest(req);
  return !!(user && user.email !== authStore.testAdminEmail && authStore.roleFor(user.email) === "admin");
}
function requireGateStaff(req, res, next) {
  res.set("Cache-Control", "no-store");
  if (isGateStaffRequest(req)) return next();
  return respondError(res, 403, "This area is for Veyra administrators only.", "ADMIN_REQUIRED");
}
app.post("/api/gate/admin/login", (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json({ ok: true, ...authStore.login(req.body || {}, clientIp(req), { staffOnly: true }) }); }
  catch (e) { authFail(res, e); }
});
app.post('/api/auth/signup', (req, res) => { try { res.status(201).json({ ok: true, ...authStore.signup(req.body || {}, clientIp(req), { allowAdminEnrollment: accessGate.isAdminRequest(req) }) }); } catch (e) { authFail(res, e); } });
app.post('/api/auth/login', (req, res) => { try { res.json({ ok: true, ...authStore.login(req.body || {}, clientIp(req)) }); } catch (e) { authFail(res, e); } });
app.get('/api/auth/me', requireUser, async (req, res) => {
  await subscriptions.ready;
  const user = req.veyraUser;
  const role = authStore.roleFor(user.email) === "admin" ? "admin" : "user";
  const limit = subscriptions.sessionLimitMsFor({ userId: user.id, role, policy: runtimeSessionPolicy });
  res.json({
    ok: true, user: authStore.publicUser(user), sessionTimeLimitMs: limit.limitMs,
    plan: subscriptions.describe({ userId: user.id, role }), sessionLimitSource: limit.source
  });
});
app.patch('/api/auth/me', requireUser, (req, res) => { try { res.json({ ok: true, ...authStore.update(req.veyraUser, req.body || {}) }); } catch (e) { authFail(res, e); } });
app.delete('/api/auth/me', requireUser, (req, res) => { try { authStore.remove(req.veyraUser, req.body?.password); res.json({ ok: true }); } catch (e) { authFail(res, e); } });
app.post('/api/auth/logout', (req, res) => { const user = authStore.userFromRequest(req); if (user && req.body?.everywhere) authStore.logoutEverywhere(user); res.json({ ok: true }); });
app.get('/api/auth/data', requireUser, (req, res) => res.json({ ok: true, data: authStore.getData(req.veyraUser), updatedAt: req.veyraUser.dataUpdatedAt || null }));
app.put('/api/auth/data', requireUser, (req, res) => { try { res.json({ ok: true, ...authStore.setData(req.veyraUser, req.body?.data) }); } catch (e) { authFail(res, e); } });
// ---------- Veyra Access Gate routes ----------
function gateRedirectTarget(token) {
  const base = String(CFG.frontendUrl || "/").replace(/\/$/, "");
  const sep = base.includes("?") ? "&" : "?";
  return base === "/" || base === "." ? `/?gate=${encodeURIComponent(token)}` : `${base}${sep}gate=${encodeURIComponent(token)}`;
}
app.get("/gate", (req, res) => res.set("Cache-Control", "no-store").status(403).type("html").send(accessGate.enabled ? accessGate.screenHtml() : "<!doctype html><title>Veyra</title>"));
app.get("/gate/:token", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (accessGate.staffOnly) return res.status(403).type("html").send(accessGate.screenHtml());
  if (!accessGate.enabled) return res.redirect("/");
  const token = String(req.params.token || "");
  if (!accessGate.validateEntryToken(token)) {
    res.setHeader("X-Veyra-Gate", "invalid-token");
    return res.status(403).type("html").send(accessGate.screenHtml().replace("<title>Veyra — Invite only</title>", "<title>Veyra — Link expired</title>").replace("<h1>Veyra is in early access</h1>", "<h1>This invite link has expired</h1>"));
  }
  const sessionToken = accessGate.createSession({ email: "invite-link", origin: "invite-link" });
  res.setHeader("Set-Cookie", `${accessGate.cookieName}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${Math.floor(accessGate.sessionTtlMs / 1000)}`);
  res.redirect(gateRedirectTarget(sessionToken));
});
app.get("/api/gate/status", (req, res) => {
  const unlocked = accessGate.canBrowse(req);
  const session = unlocked && accessGate.enabled && !accessGate.staffOnly ? accessGate.sessionFromRequest(req) : null;
  res.set("Cache-Control", "no-store").json({ ok: true, mode: accessPolicy.state.mode, gated: accessGate.enabled, unlocked, waitlistOpen: accessGate.waitlistOpen, email: session?.email || null });
});
app.get("/api/gate/config", (req, res) => res.set("Cache-Control", "no-store").json({ ok: true, mode: accessPolicy.state.mode, gated: accessGate.enabled, waitlistOpen: accessGate.waitlistOpen }));
app.post("/api/gate/waitlist", async (req, res) => {
  const ip = clientIp(req);
  if (accessGate.limited(`join:${ip}`, 10, 10 * 60 * 1000)) return respondError(res, 429, "Too many waitlist signups from this network. Try again later.", "GATE_RATE_LIMITED");
  try {
    const result = accessGate.joinWaitlist(req.body?.email);
    if (result.alreadyJoined) return res.json({ ok: true, alreadyJoined: true, entry: result.entry });
    // Best-effort confirmation email; the queue still works without Resend.
    await sendGateWaitlistEmail(result.entry);
    res.status(201).json({ ok: true, entry: result.entry, message: "You're on the list." });
  } catch (e) { authFail(res, e); }
});
app.post("/api/gate/unlock", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (accessGate.staffOnly) return respondError(res, 403, "Invites cannot be redeemed while Veyra is locked.", "GATE_LOCKED");
  const ip = clientIp(req);
  if (accessGate.limited(`unlock:${ip}`, 20, 10 * 60 * 1000)) return respondError(res, 429, "Too many unlock attempts from this network. Try again later.", "GATE_RATE_LIMITED");
  try {
    const { email, sessionToken } = accessGate.unlockWithKey(req.body?.key);
    res.setHeader("Set-Cookie", `${accessGate.cookieName}=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${Math.floor(accessGate.sessionTtlMs / 1000)}`);
    res.json({ ok: true, token: sessionToken, email, redirect: gateRedirectTarget(sessionToken) });
  } catch (e) { authFail(res, e); }
});
app.get("/api/gate/session", (req, res) => {
  const session = accessGate.sessionFromRequest(req);
  if (!session) return res.status(403).json({ ok: false, error: "Not unlocked.", code: "GATE_REQUIRED" });
  res.json({ ok: true, email: session.email, createdAt: session.createdAt, expiresAt: new Date(session.expiresAt).toISOString() });
});
app.post("/api/gate/logout", (req, res) => {
  const header = String(req.get("x-veyra-gate") || "");
  const cookie = String(req.headers.cookie || "").match(new RegExp(`(?:^|;\s*)${accessGate.cookieName}=([^;]+)`));
  accessGate.revokeSession(header || (cookie ? decodeURIComponent(cookie[1]) : ""));
  res.setHeader("Set-Cookie", `${accessGate.cookieName}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0`);
  res.json({ ok: true });
});
app.get("/api/gate/admin/policy", requireGateStaff, (req, res) => res.json({ ok: true, policy: accessPolicy.state, report: accessGate.report() }));
app.put("/api/gate/admin/policy", requireGateStaff, async (req, res) => {
  const before = accessPolicy.state;
  try {
    const policy = await accessPolicy.update(req.body);
    if (before !== policy) {
      if (policy.mode === "staff" && before.mode !== "staff") {
        for (const socket of castServer?.wss?.clients || []) socket.terminate();
        for (const socket of wsRelay?.wss?.clients || []) socket.terminate();
      }
      serverLog("info", "GATE", `Access policy #${policy.revision}: ${policy.mode}; waitlist ${policy.waitlistOpen ? "open" : "closed"}; test mode ${policy.testMode ? "on" : "off"}.`);
    }
    res.json({ ok: true, policy, report: accessGate.report() });
  } catch (e) { authFail(res, e); }
});
app.get("/api/gate/admin/checks", requireGateStaff, (req, res) => {
  if (!accessPolicy.state.testMode) return respondError(res, 403, "Enable access test mode to run checks.", "ACCESS_TEST_MODE_OFF");
  const cases = [["Public visitor", {}], ["Invite holder", { invited: true }], ["Administrator", { staff: true }]];
  res.json({ ok: true, revision: accessPolicy.state.revision, checks: cases.map(([label, role]) => ({ label, ...accessPolicy.decision(role) })) });
});
app.get("/api/gate/admin/link", requireGateStaff, (req, res) => {
  const token = accessGate.currentToken();
  const origin = `${req.protocol}://${req.get("host")}`;
  res.json({ ok: true, link: `${origin}/gate/${token}`, token, history: accessGate.tokenHistory(), rotatesEveryMs: accessGate.rotateMs, graceMs: accessGate.graceMs, ownerLinks: [...accessGate.ownerTokens].map(t => `${origin}/gate/${t}`) });
});
app.post("/api/gate/admin/rotate", requireGateStaff, (req, res) => {
  const rotated = accessGate.rotate(true);
  const origin = `${req.protocol}://${req.get("host")}`;
  res.json({ ok: true, link: `${origin}/gate/${rotated.current}`, previousLinkStillValid: !!rotated.previous });
});
app.get("/api/gate/admin/report", requireGateStaff, (req, res) => res.json({ ok: true, ...accessGate.report() }));
app.get("/api/gate/admin/waitlist", requireGateStaff, (req, res) => {
  let entries = accessGate.listWaitlist();
  const total = entries.length;
  if (req.query.limit !== undefined) {
    const offset = Math.max(0, Math.trunc(Number(req.query.offset) || 0));
    entries = entries.slice(offset, offset + Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit) || 30))));
  }
  res.json({ ok: true, total, entries });
});
app.post("/api/gate/admin/waitlist/:id/accept", requireGateStaff, async (req, res) => {
  try {
    const result = accessGate.acceptEntry(req.params.id);
    if (result.alreadyAccepted) return res.json({ ok: true, alreadyAccepted: true, entry: result.entry });
    // Email the access key to the user so the promise on the waitlist screen
    // ("we will email you an access key") is kept. Best-effort: the key is
    // still shown to the owner below when email delivery is not configured.
    const email = result.key && result.entry?.email ? await sendGateKeyEmail(result.entry, result.key, "accepted") : null;
    res.json({ ok: true, entry: result.entry, accessKey: result.key, email, message: result.key ? "Share this key with the user — it is shown only once." + (email?.sent ? " It has also been emailed to them." : "") : "" });
  } catch (e) { authFail(res, e); }
});
app.post("/api/gate/admin/waitlist/:id/reject", requireGateStaff, (req, res) => { try { const r = accessGate.rejectEntry(req.params.id); res.json({ ok: true, entry: r.entry }); } catch (e) { authFail(res, e); } });
app.post("/api/gate/admin/waitlist/:id/reissue-key", requireGateStaff, async (req, res) => {
  try {
    const r = accessGate.reissueKey(req.params.id);
    const email = r.key && r.entry?.email ? await sendGateKeyEmail(r.entry, r.key, "reissued") : null;
    res.json({ ok: true, entry: r.entry, accessKey: r.key, email });
  } catch (e) { authFail(res, e); }
});
app.get('/api/auth/config', (req, res) => {
  const user = authStore.userFromRequest(req);
  const admin = !!(user && authStore.roleFor(user.email) === "admin");
  res.set("Cache-Control", "no-store").json({ ok: true, signupEnabled: CFG.authAllowSignup, signupKeyRequired: !!CFG.authSignupKey, sessionTimeLimitMs: admin ? runtimeSessionPolicy.adminTimeLimitMs : runtimeSessionPolicy.guestTimeLimitMs, admin: admin || configEditAllowed(req), testMode: CFG.testMode && isGateStaffRequest(req) });
});




function platformData(user) {
  const data = authStore.getData(user) || {};
  const p = data.platform && typeof data.platform === "object" ? data.platform : {};
  if (!Array.isArray(p.workspaces)) p.workspaces = [];
  if (!p.billing || typeof p.billing !== "object") p.billing = { status: "required" };
  // Migration: keys created before hashing stored a 16-char plaintext prefix.
  // Drop it — only the sha256 hash and last-4 are kept at rest from now on.
  for (const w of p.workspaces) for (const k of w.keys || []) { if (k && k.prefix) delete k.prefix; }
  return { ...data, platform: p };
}
function savePlatformData(user, data) { platformResetKeyIndex(); authStore.setData(user, data); return data.platform; }
function platformOwner(user) { return authStore.roleFor(user.email) === "admin"; }
/* ---------- platform API keys: hashed at rest, secret shown exactly once ----------
   Only a sha256 hash and the last 4 characters of the raw key are persisted; the
   raw `vyr_live_…` secret is returned once on create/rotate and never stored. */
function platformHashKey(raw) { return crypto.createHash("sha256").update(String(raw || "")).digest("hex"); }
function platformPublicKey(k) {
  // Hourly request buckets for the rolling 24h window — powers the usage
  // chart in the developer platform without exposing the raw timestamps.
  const byHour = {};
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const t of (k.usage?.window || [])) {
    if (Number(t) <= cutoff) continue;
    const hour = new Date(Number(t)).toISOString().slice(0, 13) + ":00:00Z";
    byHour[hour] = (byHour[hour] || 0) + 1;
  }
  return { id: k.id, name: k.name, last4: k.last4 || k.prefix || null, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null, revokedAt: k.revokedAt || null, usage: { requests: k.usage?.requests || 0, last24h: k.usage?.last24h || 0, byHour } };
}
function platformPublicWorkspace(w) { return { id: w.id, name: w.name, slug: w.slug, description: w.description || "", createdAt: w.createdAt, keys: (w.keys || []).filter(k => !k.revokedAt).map(platformPublicKey) }; }
function platformFindWorkspace(data, id) { return data.platform.workspaces.find(x => x.id === String(id || "")); }
function platformFindKey(workspace, id) { return workspace?.keys?.find(x => x.id === String(id || "")); }
function platformNewKey(name) {
  const raw = `vyr_live_${crypto.randomBytes(24).toString("base64url")}`;
  const now = new Date().toISOString();
  const key = { id: crypto.randomUUID(), name, hash: platformHashKey(raw), last4: raw.slice(-4), createdAt: now, lastUsedAt: null, revokedAt: null, usage: { requests: 0, last24h: 0, window: [] } };
  return { raw, key };
}
function platformCheckName(value, { min = 2, max = 80 } = {}) {
  const name = String(value || "").replace(/\s+/g, " ").trim();
  if (name.length < min || name.length > max) return null;
  if (!/[a-z0-9]/i.test(name)) return null;
  return name;
}
function platformSlug(name) { return String(name || "workspace").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "workspace"; }
/* ---------- key lookup index (hash -> owner), rebuilt lazily and on every save ---------- */
let platformKeyIndex = null, platformKeyIndexAt = 0;
function platformResetKeyIndex() { platformKeyIndex = null; }
function platformFindKeyByHash(hash) {
  if (!platformKeyIndex || Date.now() - platformKeyIndexAt > 30000) {
    platformKeyIndex = new Map();
    for (const user of authStore.users.values()) {
      const workspaces = user.data?.platform?.workspaces;
      if (!Array.isArray(workspaces)) continue;
      for (const w of workspaces) for (const k of w.keys || []) {
        if (k?.hash && !k.revokedAt) platformKeyIndex.set(k.hash, { user, workspace: w, key: k });
      }
    }
    platformKeyIndexAt = Date.now();
  }
  return platformKeyIndex.get(String(hash || "")) || null;
}
/* ---------- in-memory rate limiting for platform routes ---------- */
const PLATFORM_RATE_BUCKETS = new Map();
function platformRateLimited(bucket, max, windowMs) {
  const now = Date.now();
  let b = PLATFORM_RATE_BUCKETS.get(bucket);
  if (!b || now - b.start >= windowMs) { b = { start: now, count: 0 }; PLATFORM_RATE_BUCKETS.set(bucket, b); }
  b.count += 1;
  if (PLATFORM_RATE_BUCKETS.size > 20000) {
    for (const [k, v] of PLATFORM_RATE_BUCKETS) if (now - v.start >= windowMs) PLATFORM_RATE_BUCKETS.delete(k);
  }
  return { limited: b.count > max, retryAfterMs: Math.max(1000, windowMs - (now - b.start)) };
}
function platformRateLimit({ max, windowMs, scope = "ip" } = {}) {
  return (req, res, next) => {
    const id = scope === "key" ? String(req.veyraKey?.id || clientIp(req)) : clientIp(req);
    // The bucket key carries the budget itself so overlapping limiters (the
    // platform-wide 120/min plus the stricter per-route waitlist budget) never
    // share or pollute each other's counters.
    const r = platformRateLimited(`${scope}:${id}:${max}/${windowMs}`, max, windowMs);
    if (r.limited) {
      res.setHeader("Retry-After", String(Math.ceil(r.retryAfterMs / 1000)));
      return respondError(res, 429, "Too many requests. Slow down and try again shortly.", "PLATFORM_RATE_LIMITED", { retryAfterMs: r.retryAfterMs });
    }
    next();
  };
}
/* ---------- API-key auth + usage tracking for the public platform API (/api/v1) ---------- */
function requirePlatformKey(req, res, next) {
  const h = String(req.get?.("authorization") || "");
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  const raw = m ? m[1] : "";
  if (!raw.startsWith("vyr_live_")) return respondError(res, 401, "Provide an API key: Authorization: Bearer vyr_live_…", "PLATFORM_KEY_REQUIRED");
  const found = platformFindKeyByHash(platformHashKey(raw));
  if (!found) return respondError(res, 401, "That API key is not valid on this server. Keys are issued per deployment, so a key created on another Veyra host will not work here unless the deployments share a database.", "PLATFORM_KEY_INVALID");
  const k = found.key, u = k.usage || (k.usage = { requests: 0, last24h: 0, window: [] });
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  u.window = (Array.isArray(u.window) ? u.window : []).filter(t => Number(t) > cutoff);
  u.window.push(Date.now());
  if (u.window.length > 5000) u.window = u.window.slice(-5000);
  u.requests = (Number(u.requests) || 0) + 1;
  u.last24h = u.window.length;
  u.lastUsedAt = new Date().toISOString();
  k.lastUsedAt = u.lastUsedAt;
  req.veyraKeyOwner = found.user;
  req.veyraKeyWorkspace = found.workspace;
  req.veyraKey = k;
  try { savePlatformData(found.user, found.user.data || {}); } catch {}
  next();
}
const PLATFORM_PRICING = [
  { id: "owner", name: "Owner", price: 0, unit: "forever", description: "Included for Veyra owners and administrators.", features: ["Unlimited workspaces", "API keys", "Platform documentation"] },
  { id: "developer", name: "Developer", price: 0, unit: "during beta", description: "Free while the API platform is in beta. Billing profile required.", features: ["3 workspaces", "10 API keys per workspace", "Usage dashboard"] },
  { id: "early_access", name: "Early access", price: 2.99, unit: "per month", description: "Priority access while the platform opens in waves.", features: ["Priority queue placement", "Early platform access", "Founder feedback channel"] },
  { id: "team", name: "Team", price: 19, unit: "per month", description: "For small teams shipping on Veyra.", features: ["10 workspaces", "50 API keys per workspace", "Team support"] }
];
const PLATFORM_WAITLIST_FILE = path.join(CFG.authDataDir, "platform-waitlist.json");
function readPlatformWaitlist() { try { const rows = JSON.parse(fs.readFileSync(PLATFORM_WAITLIST_FILE, "utf8")); return Array.isArray(rows) ? rows : []; } catch { return []; } }
function writePlatformWaitlist(rows) { fs.mkdirSync(path.dirname(PLATFORM_WAITLIST_FILE), { recursive: true }); const tmp = `${PLATFORM_WAITLIST_FILE}.tmp`; fs.writeFileSync(tmp, JSON.stringify(rows, null, 2)); fs.renameSync(tmp, PLATFORM_WAITLIST_FILE); if (mongoStore.enabled) void mongoStore.replacePlatformWaitlist(rows); }
if (mongoStore.enabled) void mongoStore.loadPlatformWaitlist().then(rows => { const local = readPlatformWaitlist(); if (rows.length) writePlatformWaitlist(rows); else if (local.length) void mongoStore.replacePlatformWaitlist(local); }).catch(() => {});
function publicWaitlistEntry(x) { return { id: x.id, email: x.email, name: x.name || "", plan: x.plan, status: x.status, position: x.position || null, createdAt: x.createdAt, acceptedAt: x.acceptedAt || null, emailStatus: x.emailStatus || "pending" }; }
/* ---------- gate waitlist emails (Resend-compatible, best-effort) ---------- */
function gateEmailAppUrl() {
  return String(process.env.PLATFORM_URL || "https://homekidchud.github.io/VeyraBrowser").replace(/\/$/, "");
}
function recordGateEmailStatus(email, status, sent) {
  try {
    const entry = accessGate.waitlist.find(x => x.email === email);
    if (!entry) return;
    entry.emailStatus = status;
    entry.emailSentAt = sent ? new Date().toISOString() : (entry.emailSentAt || null);
    accessGate.save();
  } catch {}
}
async function sendGateWaitlistEmail(entry) {
  if (!entry?.email) return null;
  const r = await sendPlatformEmail({
    to: entry.email,
    subject: "You're on the Veyra waitlist",
    html: `<p>Hi there,</p><p>You're in the queue for Veyra early access. We'll email you an access key when a spot opens — no need to do anything else.</p><p><a href="${escapeHtml(gateEmailAppUrl())}">Veyra</a></p><p>— The Veyra team</p>`
  });
  recordGateEmailStatus(entry.email, r.status, r.sent);
  return r;
}
async function sendGateKeyEmail(entry, key, reason) {
  if (!entry?.email || !key) return null;
  const reissued = reason === "reissued";
  const r = await sendPlatformEmail({
    to: entry.email,
    subject: reissued ? "Your new Veyra access key" : "Your Veyra access key",
    html: `<p>Hi there,</p><p>${reissued ? "Here is your new Veyra access key:" : "A spot just opened up — your Veyra access key is:"}</p><p><strong style="font-family:ui-monospace,monospace;font-size:16px">${escapeHtml(key)}</strong></p><p>Open <a href="${escapeHtml(gateEmailAppUrl())}">Veyra</a> and paste this key on the invite screen to unlock it. Keep the key private; it is linked to your email address.</p><p>— The Veyra team</p>`
  });
  recordGateEmailStatus(entry.email, r.status, r.sent);
  return r;
}
async function sendPlatformEmail({ to, subject, html }) {
  const key = String(process.env.RESEND_API_KEY || "").trim(), from = String(process.env.PLATFORM_EMAIL_FROM || "").trim();
  if (!key || !from) { serverLog("info", "PLATFORM_EMAIL", `Email delivery not configured; would send ${subject} to ${to}`); return { sent: false, status: "not_configured" }; }
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ from, to: [to], subject, html }) });
    if (!r.ok) throw new Error(`Resend returned ${r.status}`);
    return { sent: true, status: "sent" };
  } catch (e) { serverLog("warn", "PLATFORM_EMAIL", `Could not send email to ${to}: ${e.message}`); return { sent: false, status: "failed", error: e.message }; }
}
const { createYouTubeEligibility } = require("./services/youtube-eligibility");
const youtubeEligibility = createYouTubeEligibility({ key: String(process.env.YOUTUBE_DATA_API_KEY || "").trim(), request: undiciFetch });
const { resolveTikTokShare } = require("./services/tiktok-share");
app.post("/api/media/tiktok/share", platformRateLimit({ max: 12, windowMs: 60_000, scope: "ip" }), async (req, res) => {
  req.veyraPrivateTraffic = true;
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (req.query.incognito === "1") return res.status(403).json({ state: "unavailable" });
  const operation = requestAbortSignal(req, res);
  try {
    const result = await resolveTikTokShare(req.body?.url, { request: undiciFetch, signal: operation.signal });
    if (!operation.signal.aborted) res.status(result.state === "invalid" ? 400 : 200).json(result);
  } finally { operation.dispose(); }
});
app.get("/api/media/youtube/:id", platformRateLimit({ max: 30, windowMs: 60_000 }), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const check = app.locals.veyraYoutubeWatchEligibility || youtubeEligibility;
  const state = await check(req.params.id);
  if (state === "invalid") return respondError(res, 400, "Invalid YouTube video ID.", "INVALID_YOUTUBE_ID");
  res.json({ state, inlineWatch: true });
});
/* Rate limits for every developer-platform route: 120 requests/minute per IP for
   session-authenticated management calls, and a much tighter budget for the public
   waitlist form so it cannot be used to spam confirmation emails. */
app.use('/api/platform', platformRateLimit({ max: 120, windowMs: 60 * 1000, scope: "ip" }));
app.post('/api/platform/waitlist', platformRateLimit({ max: 5, windowMs: 60 * 60 * 1000, scope: "ip" }), async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase(), name = String(req.body?.name || "").trim().slice(0, 100), plan = req.body?.plan === "early_access" ? "early_access" : "developer";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return respondError(res, 400, "Enter a valid email address.", "WAITLIST_EMAIL_INVALID");
  const rows = readPlatformWaitlist(), existing = rows.find(x => x.email === email);
  if (existing) return res.json({ ok: true, alreadyJoined: true, entry: publicWaitlistEntry(existing), earlyAccessPrice: 2.99 });
  const active = rows.filter(x => x.status === "pending").length;
  const entry = { id: crypto.randomUUID(), email, name, plan, status: "pending", position: active + 1, createdAt: new Date().toISOString(), emailStatus: "pending" };
  rows.push(entry); writePlatformWaitlist(rows);
  const emailResult = await sendPlatformEmail({ to: email, subject: "You’re on the Veyra platform waitlist", html: `<p>Hi ${escapeHtml(name || "there")},</p><p>You’re in the queue for the Veyra Developer Platform. We’ll email you when your access is ready.</p>${plan === "early_access" ? `<p>You selected early access at <strong>$2.99/month</strong>. We’ll include the secure checkout link when your place is ready.</p>` : ""}<p>— The Veyra team</p>` });
  entry.emailStatus = emailResult.status; writePlatformWaitlist(rows);
  res.status(201).json({ ok: true, entry: publicWaitlistEntry(entry), earlyAccessPrice: 2.99, message: "You’re on the list." });
});
app.get('/api/platform/waitlist/status', (req, res) => { const email = String(req.query.email || "").trim().toLowerCase(); const x = readPlatformWaitlist().find(v => v.email === email); res.json({ ok: true, entry: x ? publicWaitlistEntry(x) : null }); });
app.get('/api/platform/waitlist', requireAdmin, (req, res) => { const rows = readPlatformWaitlist(); res.json({ ok: true, total: rows.length, pending: rows.filter(x => x.status === "pending").length, entries: rows.map(publicWaitlistEntry) }); });
app.post('/api/platform/waitlist/:id/accept', requireAdmin, async (req, res) => {
  const rows = readPlatformWaitlist(), x = rows.find(v => v.id === req.params.id); if (!x) return respondError(res, 404, "Waitlist entry not found.", "WAITLIST_NOT_FOUND");
  x.status = "accepted"; x.acceptedAt = new Date().toISOString(); x.emailStatus = "pending"; writePlatformWaitlist(rows);
  const base = String(process.env.PLATFORM_URL || "https://homekidchud.github.io/VeyraBrowser/web/dev/platform").replace(/\/$/, ""), checkout = String(process.env.PLATFORM_EARLY_ACCESS_URL || "").trim();
  const result = await sendPlatformEmail({ to: x.email, subject: "Your Veyra platform access is ready", html: `<p>Hi ${escapeHtml(x.name || "there")},</p><p>Your Veyra Developer Platform access is ready.</p><p><a href="${escapeHtml(base)}">Open the Veyra platform</a> and sign in to create your workspace.</p>${x.plan === "early_access" ? `<p>Early access is <strong>$2.99/month</strong>. ${checkout ? `<a href="${escapeHtml(checkout)}">Continue to secure checkout</a>.` : "A checkout link will be added by the Veyra team."}</p>` : ""}<p>Keep your API keys private and rotate them regularly.</p>` });
  x.emailStatus = result.status; writePlatformWaitlist(rows); res.json({ ok: true, entry: publicWaitlistEntry(x), email: result });
});
/* Billing on the platform is a profile form, not a payment: it exists so the
   hosted service knows who to invoice. A server someone runs on their own machine
   has nobody to invoice, so key creation there does not ask for one. The test is
   the socket peer address, never a header, so a forwarded or proxied request
   cannot claim to be local; VEYRA_BILLING_OPTIONAL=1 waives it for other setups. */
function platformBillingWaived(req) {
  if (/^(1|true|yes|on)$/i.test(String(process.env.VEYRA_BILLING_OPTIONAL || ""))) return true;
  const peer = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  return peer === "127.0.0.1" || peer === "::1";
}

app.get('/api/platform/pricing', (req, res) => res.json({ ok: true, currency: "USD", plans: PLATFORM_PRICING }));
app.get('/api/platform/overview', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), owner = platformOwner(req.veyraUser);
  const waitlist = owner ? readPlatformWaitlist() : [];
  const billing = owner ? { status: "owner_free", provider: null }
    : (platformBillingWaived(req) && d.platform.billing.status !== "configured" ? { status: "not_required", provider: null } : d.platform.billing);
  res.json({ ok: true, owner, billing, workspaces: d.platform.workspaces.map(platformPublicWorkspace), limits: owner ? { workspaces: 999, keysPerWorkspace: 999 } : { workspaces: 3, keysPerWorkspace: 10 }, pricing: PLATFORM_PRICING, waitlist: owner ? { total: waitlist.length, pending: waitlist.filter(x => x.status === "pending").length, entries: waitlist.map(publicWaitlistEntry) } : null });
});
app.post('/api/platform/billing/setup', requireUser, (req, res) => {
  if (platformOwner(req.veyraUser)) return res.json({ ok: true, billing: { status: "owner_free", provider: null } });
  const email = String(req.body?.billingEmail || req.veyraUser.email).trim().toLowerCase();
  const company = String(req.body?.company || "").trim().slice(0, 100);
  if (!email.includes("@")) return respondError(res, 400, "Enter a valid billing email.", "BILLING_EMAIL_INVALID");
  const d = platformData(req.veyraUser); d.platform.billing = { status: "configured", provider: "manual-profile", billingEmail: email, company, updatedAt: new Date().toISOString() }; savePlatformData(req.veyraUser, d);
  res.json({ ok: true, billing: d.platform.billing, note: "Billing profile saved. No payment method was collected." });
});
app.post('/api/platform/workspaces', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), owner = platformOwner(req.veyraUser);
  if (!owner && d.platform.workspaces.length >= 3) return respondError(res, 402, "Your Developer plan allows 3 workspaces. Upgrade to create more.", "PLATFORM_PLAN_LIMIT");
  const name = platformCheckName(req.body?.name, { min: 2, max: 80 });
  if (!name) return respondError(res, 400, "Workspace name must be 2–80 characters and include a letter or digit.", "WORKSPACE_NAME_INVALID");
  const base = platformSlug(name); let slug = base, n = 2; while (d.platform.workspaces.some(w => w.slug === slug)) slug = `${base}-${n++}`;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(slug)) return respondError(res, 400, "Workspace name cannot be turned into a valid slug. Try a different name.", "WORKSPACE_SLUG_INVALID");
  const w = { id: crypto.randomUUID(), name, slug, description: String(req.body?.description || "").trim().slice(0, 240), createdAt: new Date().toISOString(), keys: [] };
  d.platform.workspaces.push(w); savePlatformData(req.veyraUser, d); res.status(201).json({ ok: true, workspace: platformPublicWorkspace(w) });
});
app.patch('/api/platform/workspaces/:id', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = d.platform.workspaces.find(x => x.id === req.params.id); if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  if (req.body?.name != null) { const name = platformCheckName(req.body.name, { min: 2, max: 80 }); if (!name) return respondError(res, 400, "Workspace name must be 2–80 characters and include a letter or digit.", "WORKSPACE_NAME_INVALID"); w.name = name; }
  if (req.body?.description != null) w.description = String(req.body.description).trim().slice(0, 240);
  savePlatformData(req.veyraUser, d); res.json({ ok: true, workspace: platformPublicWorkspace(w) });
});
app.delete('/api/platform/workspaces/:id', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), before = d.platform.workspaces.length; d.platform.workspaces = d.platform.workspaces.filter(x => x.id !== req.params.id); if (before === d.platform.workspaces.length) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND"); savePlatformData(req.veyraUser, d); res.json({ ok: true, deleted: true });
});
app.get('/api/platform/workspaces/:id', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = platformFindWorkspace(d, req.params.id);
  if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  res.json({ ok: true, workspace: platformPublicWorkspace(w), limits: { keysPerWorkspace: platformOwner(req.veyraUser) ? 999 : 10 } });
});
app.get('/api/platform/workspaces/:id/keys', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = platformFindWorkspace(d, req.params.id);
  if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  const keys = (w.keys || []).filter(k => !k.revokedAt);
  res.json({ ok: true, workspaceId: w.id, keys: keys.map(platformPublicKey), total: keys.length });
});
app.post('/api/platform/workspaces/:id/keys', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = d.platform.workspaces.find(x => x.id === req.params.id); if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  const owner = platformOwner(req.veyraUser); if (!owner && !platformBillingWaived(req) && d.platform.billing.status !== "configured") return respondError(res, 402, "Set up billing before creating API keys.", "BILLING_REQUIRED");
  if (!owner && w.keys.filter(k => !k.revokedAt).length >= 10) return respondError(res, 402, "This workspace reached its API key limit.", "PLATFORM_KEY_LIMIT");
  const name = req.body?.name != null ? platformCheckName(req.body.name, { min: 2, max: 80 }) : "Default key";
  if (!name) return respondError(res, 400, "API key name must be 2–80 characters and include a letter or digit.", "API_KEY_NAME_INVALID");
  const created = platformNewKey(name); w.keys.push(created.key); savePlatformData(req.veyraUser, d); res.status(201).json({ ok: true, key: created.raw, keyInfo: platformPublicKey(created.key), warning: "Copy this key now. Veyra will not show it again." });
});
app.get('/api/platform/workspaces/:workspaceId/keys/:keyId', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = platformFindWorkspace(d, req.params.workspaceId), k = platformFindKey(w, req.params.keyId);
  if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  if (!k) return respondError(res, 404, "API key not found.", "API_KEY_NOT_FOUND");
  res.json({ ok: true, key: platformPublicKey(k), usage: k.usage || { requests: 0, last24h: 0 } });
});
app.patch('/api/platform/workspaces/:workspaceId/keys/:keyId', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = platformFindWorkspace(d, req.params.workspaceId), k = platformFindKey(w, req.params.keyId);
  if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  if (!k || k.revokedAt) return respondError(res, 404, "API key not found.", "API_KEY_NOT_FOUND");
  if (req.body?.name != null) { const name = platformCheckName(req.body.name, { min: 2, max: 80 }); if (!name) return respondError(res, 400, "API key name must be 2–80 characters and include a letter or digit.", "API_KEY_NAME_INVALID"); k.name = name; }
  savePlatformData(req.veyraUser, d); res.json({ ok: true, key: platformPublicKey(k) });
});
app.post('/api/platform/workspaces/:workspaceId/keys/:keyId/rotate', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = platformFindWorkspace(d, req.params.workspaceId), old = platformFindKey(w, req.params.keyId);
  if (!w) return respondError(res, 404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
  if (!old || old.revokedAt) return respondError(res, 404, "API key not found.", "API_KEY_NOT_FOUND");
  const name = req.body?.name != null ? platformCheckName(req.body.name, { min: 2, max: 80 }) : old.name;
  if (!name) return respondError(res, 400, "API key name must be 2–80 characters and include a letter or digit.", "API_KEY_NAME_INVALID");
  old.revokedAt = new Date().toISOString();
  const created = platformNewKey(name); w.keys.push(created.key); savePlatformData(req.veyraUser, d);
  res.status(201).json({ ok: true, key: created.raw, keyInfo: platformPublicKey(created.key), replacedKeyId: old.id, warning: "The previous key was revoked. Copy this replacement now; it will not be shown again." });
});
app.delete('/api/platform/workspaces/:workspaceId/keys/:keyId', requireUser, (req, res) => {
  const d = platformData(req.veyraUser), w = d.platform.workspaces.find(x => x.id === req.params.workspaceId), k = w?.keys?.find(x => x.id === req.params.keyId); if (!k) return respondError(res, 404, "API key not found.", "API_KEY_NOT_FOUND"); k.revokedAt = new Date().toISOString(); savePlatformData(req.veyraUser, d); res.json({ ok: true, revoked: true });
});

/* ---------- public platform API (/api/v1): authenticated with API keys ----------
   These are the endpoints developers call from their own code with
   `Authorization: Bearer vyr_live_…`. Every call is rate limited per key and
   counted towards that key's usage (requests total + rolling 24h window). The
   limiter is IP-scoped because it runs before the key is verified. */
app.use('/api/v1', platformRateLimit({ max: 120, windowMs: 60 * 1000, scope: "ip" }));
app.get('/api/v1/me', requirePlatformKey, (req, res) => {
  const k = req.veyraKey, w = req.veyraKeyWorkspace;
  res.json({ ok: true, workspace: { id: w.id, name: w.name, slug: w.slug }, key: { id: k.id, name: k.name, last4: k.last4, createdAt: k.createdAt }, usage: { requests: k.usage?.requests || 0, last24h: k.usage?.last24h || 0, lastUsedAt: k.lastUsedAt || null } });
});
app.get('/api/v1/usage', requirePlatformKey, (req, res) => {
  const k = req.veyraKey;
  const buckets = {};
  for (const t of (k.usage?.window || [])) {
    const hour = new Date(Number(t)).toISOString().slice(0, 13) + ":00:00Z";
    buckets[hour] = (buckets[hour] || 0) + 1;
  }
  res.json({ ok: true, keyId: k.id, usage: { requests: k.usage?.requests || 0, last24h: k.usage?.last24h || 0, lastUsedAt: k.lastUsedAt || null }, byHour: buckets });
});

/* ---------- the expanded public API (/api/v1) ----------
   Every endpoint below is authenticated with an API key
   (`Authorization: Bearer vyr_live_…`) unless noted otherwise, rate limited
   to 120 requests/minute, and counted towards that key's usage. */

// GET /api/v1/status — public (no key): API liveness, version and limits.
app.get('/api/v1/status', (req, res) => {
  res.json({ ok: true, api: "veyra", version: VEYRA_VERSION, uptimeSeconds: Math.floor(process.uptime()), rateLimit: { max: 120, windowMs: 60000 }, docs: `${CFG.frontendUrl.replace(/\/+$/, "")}/dev/platform/` });
});

// GET /api/v1/verify — lightweight key check: identity + usage snapshot.
app.get('/api/v1/verify', requirePlatformKey, (req, res) => {
  const k = req.veyraKey, w = req.veyraKeyWorkspace;
  res.json({ ok: true, valid: true, key: { id: k.id, name: k.name, last4: k.last4, createdAt: k.createdAt }, workspace: { id: w.id, name: w.name, slug: w.slug }, usage: { requests: k.usage?.requests || 0, last24h: k.usage?.last24h || 0 } });
});

// GET /api/v1/keys — the keys in this key's workspace (public info only).
app.get('/api/v1/keys', requirePlatformKey, (req, res) => {
  const w = req.veyraKeyWorkspace;
  const keys = (w.keys || []).filter(k => !k.revokedAt);
  res.json({ ok: true, workspace: { id: w.id, slug: w.slug }, total: keys.length, keys: keys.map(platformPublicKey) });
});

// GET /api/v1/keys/:id — one key's metadata + usage counters.
app.get('/api/v1/keys/:id', requirePlatformKey, (req, res) => {
  const w = req.veyraKeyWorkspace, k = platformFindKey(w, String(req.params.id || ""));
  if (!k) return respondError(res, 404, "API key not found.", "API_KEY_NOT_FOUND");
  res.json({ ok: true, key: platformPublicKey(k), usage: k.usage || { requests: 0, last24h: 0 } });
});

// GET /api/v1/usage/hours — hourly request buckets for the rolling window.
app.get('/api/v1/usage/hours', requirePlatformKey, (req, res) => {
  const k = req.veyraKey;
  const buckets = {};
  for (const t of (k.usage?.window || [])) {
    const hour = new Date(Number(t)).toISOString().slice(0, 13) + ":00:00Z";
    buckets[hour] = (buckets[hour] || 0) + 1;
  }
  const hours = {};
  const now = Date.now();
  for (let i = 23; i >= 0; i--) {
    const key = new Date(now - i * 3600000).toISOString().slice(0, 13) + ":00:00Z";
    hours[key] = buckets[key] || 0;
  }
  res.json({ ok: true, keyId: k.id, hours, windowHours: 24 });
});

// Platform API searches through the caller's own relay.
//
// The Programmable Search API needs a key and a quota. A paired relay is the
// visitor's own computer, where Google answers a real browser with no key, so a
// key-authenticated search may name its relay (x-veyra-relay-code plus
// x-veyra-relay-secret, or ?relay_code=&secret=) and the query is run by that
// relay and read from the page its Chrome built. Returns {lane} when the relay
// carries the query, {error} when one was asked for but cannot, and {} when none
// was asked for. A named relay never silently falls back to Veyra's address.
async function platformRelayLane(req) {
  const raw = String(req.get("x-veyra-relay-code") || req.query.relay_code || "").trim();
  if (!raw) return {};
  const verdict = await relayAccessFor(raw, req);
  if (!verdict.ok) return { error: { status: verdict.status, code: verdict.code, message: verdict.error } };
  const lane = relaySearchLaneFor(verdict.code);
  if (!lane) return { error: { status: 503, code: "RELAY_NOT_CONNECTED", message: "That relay is not running. Start the Veyra relay on your computer, then search again." } };
  noteRelayLiveness(verdict);
  return { lane };
}

// GET /api/v1/search?q= — search with an API key. The local index only holds
// what this deployment has crawled, so a fresh or self-hosted install answers
// every query with nothing. When the index has no match this falls through to
// the same live engines the browser uses, which is what makes search useful on
// localhost; ?index=1 pins it to the local index instead.
app.get('/api/v1/search', requirePlatformKey, async (req, res) => {
  const query = String(req.query.q || "").trim().slice(0, CFG.maxSearchQueryChars);
  if (!query) return respondError(res, 400, "Provide a search term: ?q=…", "SEARCH_QUERY_REQUIRED");
  const offset = Math.max(0, Number(req.query.offset || 0) || 0);
  const limit = Math.min(CFG.maxSearchResults, Math.max(1, Number(req.query.limit || 10) || 10));
  let indexed;
  try {
    const started = Date.now();
    indexed = localSearch(query, offset, limit);
    const wantsRelay = !!(req.get("x-veyra-relay-code") || req.query.relay_code);
    if ((indexed.results.length && !wantsRelay) || String(req.query.index || "") === "1") {
      return res.json({ ok: true, query, ...indexed, provider: "veyra-index", responseTimeMs: Date.now() - started });
    }
  } catch (e) { return respondError(res, 500, e.message, "SEARCH_ERROR"); }
  const relay = await platformRelayLane(req);
  if (relay.error) return respondError(res, relay.error.status, relay.error.message, relay.error.code);
  try {
    const started = Date.now();
    const result = await (relay.lane?.web || app.locals.veyraWebSearch || webSearch).search(query, {
      offset, limit, lang: "en", feed: false, reference: true,
      engine: typeof req.query.engine === "string" ? req.query.engine.slice(0, 32) : "",
      signal: AbortSignal.timeout(12000),
    });
    const results = (Array.isArray(result?.results) ? result.results : []).filter(row => canonicalKey(row?.url)).slice(0, limit);
    // The engines that were skipped or failed travel with the answer: without
    // them a caller cannot tell "this engine has nothing" from "this engine was
    // never asked, because it needs a key".
    const attempts = Array.isArray(result?.attempts) ? result.attempts : [];
    res.json({ ok: true, query, total: results.length, results, offset, limit, indexSize: indexed.indexSize, terms: indexed.terms, filters: indexed.filters, provider: result?.provider || "web", live: true, viaRelay: !!relay.lane, attempts, responseTimeMs: Date.now() - started });
  } catch (e) { respondError(res, 502, "Search is temporarily unavailable.", "SEARCH_UNAVAILABLE"); }
});

/* ---------- seed discovery ----------
   A crawl should not need a hand-written list of URLs. This turns a topic
   ("shop", "ai pricing") into the sites worth starting from: it runs Veyra's
   own web search and keeps the best URL per site, dropping the pages that are
   never useful as a starting point (sign-in, carts, checkouts, legal pages). */
const DISCOVER_DEAD_PATH = /\/(?:log-?in|sign-?in|signup|register|create-account|account|accounts|cart|basket|checkout|orders?|wishlist|help|support|faq|privacy|terms|cookies?|legal|contact|about)(?:\/|$)/i;
const DISCOVER_DEAD_HOST = /^(?:help|support|status|docs|cdn|static|api|assets|img)\./i;
function discoverSites(rows, limit) {
  const byHost = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const url = canonicalKey(row?.url);
    if (!url) continue;
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (!/^https?:$/.test(parsed.protocol)) continue;
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (!host || !host.includes(".") || DISCOVER_DEAD_HOST.test(host)) continue;
    if (parsed.search) continue;
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    if (DISCOVER_DEAD_PATH.test(path)) continue;
    const depth = path === "/" ? 0 : path.split("/").filter(Boolean).length;
    const existing = byHost.get(host);
    // Search order is relevance order, so the first hit for a host wins unless a
    // later one sits shallower in the same site, which is a better way in.
    if (existing && existing.depth <= depth) continue;
    byHost.set(host, {
      url, host, depth,
      title: String(row.title || "").replace(/\s+/g, " ").trim().slice(0, 200),
      snippet: String(row.snippet || "").replace(/\s+/g, " ").trim().slice(0, 300),
      provider: String(row.provider || row.source || ""),
    });
  }
  return [...byHost.values()].slice(0, limit).map(({ depth, ...site }) => site);
}

// GET /api/v1/discover?q= — turn a topic into starting sites for a crawl.
// ?format=text returns one URL per line so it can be appended straight to a
// seed file without any parsing.
app.get('/api/v1/discover', requirePlatformKey, platformRateLimit({ max: 20, windowMs: 60000, scope: "key" }), async (req, res) => {
  const query = String(req.query.q || "").trim().slice(0, CFG.maxSearchQueryChars);
  if (!query) return respondError(res, 400, "Provide a topic to find sites for: ?q=shop", "DISCOVER_QUERY_REQUIRED");
  const limit = Math.min(25, Math.max(1, Number(req.query.limit || 10) || 10));
  const started = Date.now();
  const relay = await platformRelayLane(req);
  if (relay.error) return respondError(res, relay.error.status, relay.error.message, relay.error.code);
  let result;
  try {
    result = await (relay.lane?.web || app.locals.veyraWebSearch || webSearch).search(query, {
      // Ask for plenty of rows regardless of how few sites are wanted: sign-in
      // pages, query-string URLs and scaffolding subdomains are thrown away
      // below, so a small limit against a small pool can filter down to nothing
      // and look like the topic has no sites at all.
      limit: Math.min(40, Math.max(20, limit * 4)), lang: "en",
      region: typeof req.query.region === "string" ? req.query.region.slice(0, 8) : "",
      feed: false, reference: true, signal: AbortSignal.timeout(12000),
    }).catch(error => ({ error }));
  } catch (error) { result = { error }; }
  if (result?.error) return respondError(res, 502, "Site discovery is temporarily unavailable.", "DISCOVER_UNAVAILABLE");
  const sites = discoverSites(result?.results, limit);
  if (!sites.length) return respondError(res, 404, "No sites were found for that topic. Try a broader term.", "DISCOVER_NO_SITES", { query });
  if (String(req.query.format || "").toLowerCase() === "text") {
    return res.type("text/plain; charset=utf-8").send(sites.map(site => site.url).join("\n") + "\n");
  }
  res.json({ ok: true, query, total: sites.length, sites, provider: result?.provider || "none", viaRelay: !!relay.lane, responseTimeMs: Date.now() - started });
});

// GET /api/v1/suggest?q= — search suggestions from the Veyra index.
app.get('/api/v1/suggest', requirePlatformKey, (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, CFG.maxSearchQueryChars);
  const prefix = q.toLocaleLowerCase().split(/\s+/).pop() || "";
  const source = [...termCounts.keys()].filter(term => term.startsWith(prefix));
  res.json({ ok: true, suggestions: source.sort((a, b) => (termCounts.get(b) || 0) - (termCounts.get(a) || 0) || a.localeCompare(b)).slice(0, 8) });
});

// POST /api/v1/fetch — fetch any public URL through Veyra's proxy
// infrastructure (same SSRF guards, DNS checks and caching as the fast
// proxy) and return the response body as text. Body is capped at 256KB.
app.post('/api/v1/fetch', requirePlatformKey, async (req, res) => {
  const url = normalizeUrl(String(req.body?.url || ""));
  if (!url) return respondError(res, 400, "Provide a public http(s) URL: {\"url\":\"https://example.com\"}", "FETCH_URL_INVALID");
  if (String(req.body?.format || "text") === "json") {
    try {
      const result = await fetchBuffer(url, { sessionId: "", retries: 0, timeout: Math.min(CFG.requestTimeoutMs, 20000), limit: CFG.maxTextBytesPerResource });
      if (result.truncated) return respondError(res, 422, "The JSON response exceeds the configured size limit.", "FETCH_NOT_JSON");
      let parsed;
      try { parsed = JSON.parse(result.body.toString("utf8")); }
      catch { return respondError(res, 422, "The URL did not return valid JSON.", "FETCH_NOT_JSON"); }
      return res.json({ ok: true, status: result.status, url, finalUrl: result.finalUrl, contentType: result.contentType, json: parsed });
    } catch (e) { return respondError(res, 502, `Veyra could not fetch that URL: ${e.message}`, "FETCH_FAILED", { requestId: req.veyraRequestId }); }
  }
  try {
    const result = await fetchBuffer(url, { sessionId: "", retries: 0, timeout: Math.min(CFG.requestTimeoutMs, 20000), limit: 256 * 1024 });
    const body = result.body ? result.body.toString("utf8") : "";
    res.json({ ok: true, status: result.status, url, finalUrl: result.finalUrl, contentType: result.contentType, truncated: !!result.truncated, body });
  } catch (e) { respondError(res, 502, `Veyra could not fetch that URL: ${e.message}`, "FETCH_FAILED", { requestId: req.veyraRequestId }); }
});

/* ---------- agent reading: a public page as text an AI can use ----------
   /api/v1/fetch returns raw bytes, which an agent has to parse and which does
   not strip navigation chrome. These routes reuse the bounded HTTP reader, so
   a key can work through many pages with robots rules, SSRF checks and size
   caps applied exactly as they are for the reader UI. There is no server-side
   conversation state: the API key itself is the long-lived identity, so a
   crawl survives restarts and does not need a heartbeat to stay alive. */
async function platformReadPage(url, maxChars, req) {
  const assertPublic = app.locals.veyraReaderAssertPublic || acquisitionManager.assertPublicUrl;
  try { await assertPublic(url); }
  catch (e) {
    // The reader's own check reports a generic extraction failure, which reads
    // like a retryable network problem. An agent should be told plainly that
    // the address is refused, so it stops rather than hammering private hosts.
    throw Object.assign(new Error("The target did not pass public-address safety checks."), { code: "SSRF_BLOCKED" });
  }
  const payload = await acquireHttpReaderPayload(url, req);
  const full = String(payload?.text || "");
  const limit = Math.max(1000, Math.min(200000, Number(maxChars) || 20000));
  const text = full.slice(0, limit);
  return {
    url: payload?.url || url,
    title: payload?.title || "",
    description: payload?.description || "",
    author: payload?.author || "",
    publishedAt: payload?.publishedAt || "",
    language: payload?.language || "",
    headings: Array.isArray(payload?.headings) ? payload.headings.slice(0, 40) : [],
    text,
    textLength: full.length,
    truncated: full.length > text.length,
    links: Array.isArray(payload?.links) ? payload.links.slice(0, 60) : [],
    extractionStatus: payload?.extractionStatus || "",
    httpStatus: Number(payload?.httpStatus) || 200,
    contentType: payload?.contentType || ""
  };
}
function platformReadUrl(raw) {
  const url = normalizeUrl(String(raw || ""));
  if (!url) return { error: ["READ_URL_INVALID", "Provide a public http(s) URL: {\"url\":\"https://example.com\"}", 400] };
  if (url.length > 2048) return { error: ["URL_TOO_LONG", "URLs are limited to 2,048 characters.", 400] };
  if (viewSourceUrlHasSecrets(url)) return { error: ["SENSITIVE_URL", "URLs containing credentials or sensitive query parameters cannot be read.", 400] };
  return { url };
}

// POST /api/v1/read — read one public page as readable text, headings and links.
app.post('/api/v1/read', requirePlatformKey, platformRateLimit({ max: 60, windowMs: 60000, scope: "key" }), async (req, res) => {
  const check = platformReadUrl(req.body?.url);
  if (check.error) return respondError(res, check.error[2], check.error[1], check.error[0]);
  try {
    const page = await platformReadPage(check.url, req.body?.maxChars, req);
    res.json({ ok: true, ...page });
  } catch (error) {
    const failure = httpReaderError(error);
    respondError(res, failure.status, failure.message, failure.code, statusDetail(failure));
  }
});

// POST /api/v1/read/batch — up to 10 pages at once, four in flight. This is
// the "many tabs" shape: an agent sends the next set of URLs it wants to see.
app.post('/api/v1/read/batch', requirePlatformKey, platformRateLimit({ max: 20, windowMs: 60000, scope: "key" }), async (req, res) => {
  const list = Array.isArray(req.body?.urls) ? req.body.urls : [];
  const urls = [];
  for (const raw of list) {
    const check = platformReadUrl(raw);
    if (check.url && !urls.includes(check.url)) urls.push(check.url);
    if (urls.length >= 10) break;
  }
  if (!urls.length) return respondError(res, 400, 'Provide between 1 and 10 public http(s) URLs as {"urls":["https://example.com"]}.', "READ_URLS_REQUIRED");
  const results = new Array(urls.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length) {
      const index = cursor++;
      const url = urls[index];
      try {
        results[index] = { ok: true, ...(await platformReadPage(url, req.body?.maxChars, req)) };
      } catch (error) {
        const failure = httpReaderError(error);
        results[index] = { ok: false, url, code: failure.code, error: failure.message, ...statusDetail(failure) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, worker));
  res.json({ ok: true, count: results.length, results });
});



app.post('/api/auth/test-login', (req, res) => {
  res.set("Cache-Control", "no-store");
  const localFixture = /^test$/i.test(String(process.env.VEYRA_ENV || "")) && /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || "");
  if (!CFG.testMode || (!isGateStaffRequest(req) && !localFixture)) return res.status(403).json({ error: 'Test mode is disabled', ok: false });
  const creds = authStore.getTestAdminCredentials();
  if (!creds) return res.status(403).json({ error: 'Test admin not available', ok: false });
  try {
    const result = authStore.login({ email: creds.email, password: creds.password }, req.ip);
    res.json({ ok: true, ...result });
  } catch (e) { res.status(e.status || 500).json({ error: e.message, ok: false }); }
});



function configEditAllowed(req) {
  if (CFG.adminToken) {
    const got = String(req.get('x-veyra-admin-token') || '').trim();
    return got.length === CFG.adminToken.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(CFG.adminToken));
  }
  const ip = String(req.socket?.remoteAddress || '');
  return CFG.devConfigApi && /^(::1|127\.|::ffff:127\.)/.test(ip);
}
function runtimeConfigSummary() {
  return {
    plan: CFG.plan, leanMode: CFG.leanMode, resourceProfile: CFG.resourceProfile, memoryLimitMb: CFG.memoryLimitMb,
    shield: shield.status(),
    crawlers: { maxActiveJobs: CFG.maxActiveJobs, effectiveMaxActiveJobs: effectiveMaxActiveJobs(), running: activeCrawlCount(), queued: crawlQueue.length, queueMax: CFG.crawlQueueMax, abandonMs: CFG.crawlAbandonMs, robotsPerCrawl: CFG.logicalRobots, maxActiveFetches: CFG.maxActiveFetches, perHostConcurrency: CFG.perHostConcurrency, pageAccelerator: CFG.crawlerPageAccelerator, exhaustiveModeAvailable: true, pageWarmMs: CFG.crawlerPageWarmMs, pageWarmMaxResources: CFG.crawlerPageMaxResources, proxyWarmLimit: CFG.proxyWarmLimit, proxyWarmConcurrency: CFG.proxyWarmConcurrency, proxyWarmPerHost: CFG.proxyWarmPerHost, proxyCriticalPreloadLimit: CFG.proxyCriticalPreloadLimit },
    workers: workerPool ? workerPool.report() : { size: 0, mode: 'inline', configured: CFG.parseWorkers },
    sessions: { maxSessions: CFG.maxProxySessions, idleTtlMs: CFG.sessionIdleTtlMs, maxAgeMs: CFG.sessionMaxAgeMs, maxCookieBytes: CFG.sessionMaxCookieBytes, serverIdleSleepMs: CFG.serverIdleSleepMs },
    browser: { maxSessions: CFG.maxBrowserSessions, maxPages: CFG.maxBrowserPages, keepWarm: CFG.browserKeepWarm, warmIdleMs: CFG.browserWarmIdleMs },
    mongo: mongoStore.status(),
    vpn: { enabled: CFG.vpnEnabled, killSwitch: CFG.vpnKillSwitch, failover: CFG.vpnFailover, alwaysOn: CFG.vpnAlwaysOn }
  };
}
app.get('/api/config', (req, res) => res.json({ ok: true, config: veyraConfigModule.publicSummary(VEYRA_CONFIG), runtime: runtimeConfigSummary(), editable: configEditAllowed(req) }));
app.get('/api/config/plans', (req, res) => res.json({ ok: true, current: CFG.plan, plans: Object.entries(veyraConfigModule.RENDER_PLANS).map(([key, p]) => ({ key, label: p.label, ramMb: p.ramMb, cpu: p.cpu, renderYaml: p.renderYaml, caps: veyraConfigModule.capsFor(p.ramMb, p.cpu) })) }));
app.post('/api/config/validate', (req, res) => { const v = veyraConfigModule.validateConfig(req.body || {}); res.json({ ok: !v.errors.length, ...v }); });
app.put('/api/config', (req, res) => {
  if (!configEditAllowed(req)) return respondError(res, 403, 'Config editing is only available in development from localhost, or with the X-Veyra-Admin-Token header when VEYRA_ADMIN_TOKEN is set. In production, change veyra.config.json in the repo (npm run config -- plan <name>) and redeploy.', 'CONFIG_READ_ONLY');
  try {
    const current = veyraConfigModule.loadRawFile();
    const body = req.body || {};
    const next = { ...current };
    if (body.plan !== undefined) next.plan = body.plan;
    if (body.env && typeof body.env === 'object') next.env = { ...(current.env || {}), ...body.env };
    if (body.caps && typeof body.caps === 'object') next.caps = { ...(current.caps || {}), ...body.caps };
    for (const k of Object.keys(next.env || {})) if (next.env[k] === null) delete next.env[k];
    for (const k of Object.keys(next.caps || {})) if (next.caps[k] === null) delete next.caps[k];
    const validation = veyraConfigModule.saveRawFile(next);
    const yaml = body.plan && body.plan !== 'auto' && body.updateRenderYaml !== false ? veyraConfigModule.setPlanInRenderYaml(veyraConfigModule.resolvePlanName(body.plan) || body.plan) : false;
    const preview = veyraConfigModule.publicSummary(veyraConfigModule.loadConfig());
    res.json({ ok: true, saved: true, renderYamlUpdated: yaml, validation, preview, note: 'Saved. `npm run dev` restarts automatically; otherwise restart the server. On Render, commit + push to redeploy.' });
  } catch (e) { respondError(res, 400, e.message, e.code || 'CONFIG_SAVE_FAILED', { validation: e.validation }); }
});

function sessionProofHeader(req) { return String(req.get("x-veyra-proxy-session") || ""); }
function requireSessionOwnership(req, res, sid) {
  const id = String(sid || "");
  if (!id || !sessionManager.peek(id)) return respondError(res, 404, "Veyra session not found. Start a new session.", "SESSION_NOT_FOUND");
  if (sessionProofHeader(req) !== id) return respondError(res, 403, "This Veyra session belongs to another connection.", "SESSION_PROOF_REQUIRED");
  return true;
}
// A VPN exit is dialled by the server, so it must be a public host. Without
// this, an unauthenticated caller could store a profile pointing at loopback
// or cloud metadata and use the health probe as an SSRF/port scanner.
async function assertPublicVpnServer(server) {
  const raw = String(server || "").trim();
  if (!raw) throw Object.assign(new Error("Server address is required."), { code: "VPN_SERVER_REQUIRED", status: 400 });
  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  await assertPublicUrl(withScheme);
}
function requireLiveProxySession(sid) {
  const id = String(sid || "");
  if (!id) throw Object.assign(new Error("A Veyra session is required for a Chromium tab."), { code: "SESSION_REQUIRED", status: 400 });
  if (sessionManager.checkLimit(id)) throw Object.assign(new Error("This Veyra session reached its time limit and was deleted."), { code: "SESSION_EXPIRED", status: 410 });
  const rec = sessionManager.peek(id);
  if (!rec) throw Object.assign(new Error("Veyra session not found. Start a new session."), { code: "SESSION_NOT_FOUND", status: 404 });
  sessionManager.touch(id);
  return rec;
}

async function browserVpnProfileForSession(sid) {
  const id = String(sid || "");
  if (!id || !vpnManager?.playwrightProxy) return null;
  const proxy = await vpnManager.playwrightProxy(id).catch(() => undefined);
  if (!proxy) return null;
  return {
    id: vpnManager.profileForSession?.(id)?.id || null,
    proxy,
    contextHints: vpnManager.browserContextHints?.(id) || {}
  };
}

// A browser session id is a random handle, but on its own it must never be
// enough to drive or read a tab: the tab carries the proxy session's cookies,
// so whoever holds the browser id could browse as that visitor. Every caller
// that owns a browser session also holds the proxy session it was created
// from, so we require that id alongside the browser id. The header is the
// normal path; the query form exists only for responses that a browser loads
// without a custom header (the screenshot <img> fallback).
function browserSessionProof(req) {
  return String(req.get("x-veyra-proxy-session") || req.query.proxySessionId || "");
}
// Bundles written for earlier sessions are content-addressed and safe to drop
// after a week; this keeps the data directory from growing without bound.
let extensionsPruned = false;

function browserSessionOrThrow(browserSid, req) {
  const s = browserEngine.sessions.get(String(browserSid || ""));
  if (!s) throw Object.assign(new Error("Browser session not found."), { code: "BROWSER_SESSION_NOT_FOUND", status: 404 });
  if (s.proxySessionId && relayActiveFor(s.proxySessionId)) {
    throw Object.assign(new Error("Chromium is off while this session browses through the Veyra Relay."), { code: "BROWSER_DISABLED_RELAY", status: 409 });
  }
  if (s.proxySessionId) {
    requireLiveProxySession(s.proxySessionId);
    if (req && browserSessionProof(req) !== s.proxySessionId) {
      // Deliberately indistinguishable from a wrong id: do not confirm that
      // this browser session exists to a caller that cannot prove ownership.
      throw Object.assign(new Error("Browser session not found."), { code: "BROWSER_SESSION_NOT_FOUND", status: 404 });
    }
    browserEngine.renewLease(s.id, 'api');
  }
  return s;
}

registerPerplexityLink(app);

app.post('/api/browser/session', async (req, res) => {
  // Checked before anything else, so a relayed session is told why Chromium is
  // unavailable rather than whether this server happens to run one at all.
  const requestedProxySession = String(req.body?.proxySessionId || req.body?.sessionId || "");
  if (requestedProxySession && relayActiveFor(requestedProxySession)) {
    return respondError(res, 409, "Chromium is off while this session browses through the Veyra Relay: every page is fetched by that computer instead.", "BROWSER_DISABLED_RELAY");
  }
  if (!CFG.browserEnabled) return respondError(res, 503, "Chromium browsing is disabled on this server.", "BROWSER_ENGINE_UNAVAILABLE");
  try {
    const proxySessionId = String(req.body?.proxySessionId || req.body?.sessionId || "");
    requireLiveProxySession(proxySessionId);
    
    if (failoverController) {
      const check = failoverController.shouldUseChromium(proxySessionId);
      if (!check.allow) {
        return res.status(429).json({
          ok: false,
          code: "BROWSER_FAILOVER",
          error: `Chromium is in cooldown for this session. Using fast proxy instead.`,
          fallbackMode: "FAST_PROXY",
          retryAfterMs: check.retryAfterMs,
          reason: check.reason
        });
      }
    }
    const url = normalizeUrl(String(req.body?.url || ""));
    if (!url) return respondError(res, 400, "Invalid browser URL.", "INVALID_URL");
    await assertPublicUrl(url);
    const tabId = String(req.body?.tabId || "");
    const jobId = String(req.body?.jobId || "");
    const vpnProfile = await browserVpnProfileForSession(proxySessionId);
    
    
    const storageState = sessionManager.getStorageState(proxySessionId);
    // Hand the session back as soon as Chromium owns it and let the first
    // navigation finish in the background. Waiting on it here meant a slow
    // cold start or a Cloudflare hold blocked this request past the client's
    // timeout, orphaning the session and wedging the engine slot.
    // Chrome extensions that the browser app sent with this session. They are
    // written to disk once (content-addressed) and loaded into a dedicated
    // Chromium profile, where Chrome provides the real chrome.* APIs instead of
    // the Fast Proxy's content-script shim.
    const extensionRoot = path.join(CFG.authDataDir, "chromium-extensions");
    if (!extensionsPruned) {
      extensionsPruned = true;
      chromiumExtensions.prune(extensionRoot, [], 7 * 24 * 3600 * 1000);
    }
    const uploaded = chromiumExtensions.materializeSessionExtensions(req.body?.extensions, extensionRoot);
    const extensionDirs = [...chromiumExtensions.configuredExtensionDirs(), ...uploaded.dirs];
    if (uploaded.details.some(item => !item.ok)) {
      serverLog("warn", "BROWSER", `Skipped ${uploaded.details.filter(i => !i.ok).length} Chrome extension package(s): ${uploaded.details.filter(i => !i.ok).map(i => `${i.name} (${i.reason})`).join("; ")}`);
    }
    const createOptions = {
      proxySessionId,
      fastStart: !!req.body?.fastStart,
      storageState,
      awaitNavigation: req.body?.awaitNavigation === true,
      // Callers that only need Chromium to clear a challenge and export
      // cookies can skip the JPEG encode on the navigation path.
      captureOnNavigate: req.body?.captureOnNavigate !== false,
      extensionDirs
    };
    let session;
    try {
      session = await browserEngine.create(tabId, url, jobId, vpnProfile, createOptions);
    } catch (createError) {
      // A Chromium process that an OOM kill or the idle sweeper closed between
      // launch and context creation used to surface as a hard 502 and drop the
      // tab back to the blocked fast proxy. Relaunch and try once more.
      if (!/has been closed|has disconnected|Target closed/i.test(String(createError?.message || ''))) throw createError;
      serverLog('warn', 'BROWSER', `Chromium went away during session creation (${createError.message}); relaunching once.`);
      await new Promise(r => setTimeout(r, 400));
      session = await browserEngine.create(tabId, url, jobId, vpnProfile, createOptions);
    }
    if (sessionManager.checkLimit(proxySessionId) || !sessionManager.has(proxySessionId)) {
      await browserEngine.stop(session.id);
      return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
    }
    sessionManager.linkBrowser(proxySessionId, session.id);
    
    if (failoverController) failoverController.recordBrowserResult(proxySessionId, true);
    // Report what this browser actually loaded, not what was accepted for
    // writing: an extension can be packaged and still be dropped because this
    // deployment has no full Chromium.
    const extensionErrors = uploaded.details.filter(item => !item.ok);
    if (session.extensionFailure) extensionErrors.push({ name: "Chrome extensions", ok: false, reason: session.extensionFailure });
    const extensionReport = session.extensionFailure
      ? []
      : uploaded.details.filter(item => item.ok).map(item => ({ name: item.name, version: item.version }));
    res.status(201).json({ ok: true, session, extensions: extensionReport, extensionErrors });
  } catch (e) {
    
    const proxySessionId = String(req.body?.proxySessionId || req.body?.sessionId || "");
    if (failoverController && proxySessionId) {
      const errorType = e.code === 'BROWSER_CAPACITY' ? 'capacity' :
        e.code === 'BROWSER_ENGINE_UNAVAILABLE' ? 'unavailable' :
        /timeout/i.test(e.message || '') ? 'timeout' : 'error';
      failoverController.recordBrowserResult(proxySessionId, false, errorType);
    }
    const status = e.status || (e.code === "BROWSER_CAPACITY" ? 429 : e.code === "SESSION_EXPIRED" ? 410 : 502);
    
    if (e.code === "BROWSER_CAPACITY" || e.code === "BROWSER_ENGINE_UNAVAILABLE") {
      return res.status(status).json({
        ok: false, code: e.code, error: e.message,
        fallbackMode: "FAST_PROXY",
        retryAfterMs: e.code === "BROWSER_CAPACITY" ? 5000 : 30000
      });
    }
    respondError(res, status, e.message, e.code || "BROWSER_CREATE_FAILED");
  }
});

app.get('/api/browser/session/:sid', async (req, res) => {
  try {
    const s = browserSessionOrThrow(req.params.sid, req);
    // While the tab sits on a security check, each UI poll re-detects whether
    // the user has finished it. The moment it clears, the clearance cookies +
    // user-agent sync into the fast-proxy session and the tab can return to
    // the (now unlocked) fast proxy.
    if (s.status === 'VERIFICATION_REQUIRED') {
      const session = await browserEngine.refreshVerification(req.params.sid);
      if (session.status === 'NORMAL' && s.proxySessionId) sessionManager.resumeFromVerification(s.proxySessionId);
      return res.json({ ok: true, session });
    }
    const lightweight = req.query.summary === '1';
    if (s.status === 'NORMAL' && !s.navigationActive && (s.checkAfterInput || s.metadataPending)) await browserEngine.refreshInteractive(s);
    res.json({ ok: true, session: lightweight ? browserEngine.summary(s) : browserEngine.public(s) });
  }
  catch (e) { respondError(res, e.status || 404, e.message, e.code || "BROWSER_SESSION_NOT_FOUND"); }
});
app.post('/api/browser/session/:sid/heartbeat', async (req, res) => {
  try {
    const s = browserSessionOrThrow(req.params.sid, req);
    const renewed = browserEngine.renewLease(s.id, 'heartbeat');
    res.json({ ok: true, sessionId: s.id, leaseLastSeen: new Date(renewed.leaseLastSeen).toISOString(), leaseExpiresAt: new Date(renewed.leaseExpiresAt).toISOString() });
  } catch (e) { respondError(res, e.status || 404, e.message, e.code || "BROWSER_HEARTBEAT_ERROR"); }
});
app.post('/api/browser/session/:sid/navigate', async (req, res) => {
  try {
    const s = browserSessionOrThrow(req.params.sid, req);
    const rawTarget = String(req.body?.url || "").trim();
    const sourceRef = parseSourceScheme(rawTarget);
    if (sourceRef) {
      const entry = sourceViewerStore.get(sourceRef.id, sourceRef.link);
      if (!entry) throw Object.assign(new Error("Source view not found or expired."), { code: "SOURCE_VIEW_NOT_FOUND", status: 404 });
      s.status = "LOADING"; s.navigationActive = true; s.error = ""; s.verification = null; s.screenshot = null; s.lastUsed = Date.now();
      try {
        await s.page.setContent(sourcePage(entry), { waitUntil: "domcontentloaded" });
        s.canonicalUrl = sourceRef.uri; s.title = `View Source — ${entry.url}`; s.status = "NORMAL";
        await browserEngine.capture(s, true);
      } catch (error) {
        s.status = "ERROR"; s.error = String(error?.message || "Source viewer could not be rendered.").slice(0, 300);
        throw error;
      } finally { s.navigationActive = false; s.lastUsed = Date.now(); }
      return res.json({ ok: true, session: browserEngine.public(s) });
    }
    const url = normalizeUrl(rawTarget);
    if (!url) throw Object.assign(new Error("Invalid browser URL."), { code: "INVALID_URL", status: 400 });
    await browserEngine.navigateSession(s, url, { fast: !!req.body?.fastStart, capture: req.body?.captureOnNavigate });
    
    if (snapshotStore && CFG.sessionCacheEnabled && canCacheSession(sessionManager.peek(s.proxySessionId))) {
      try {
        const html = await s.page.content().catch(() => '');
        const title = await s.page.title().catch(() => s.title || '');
        if (sessionManager.checkLimit(s.proxySessionId) || !canCacheSession(sessionManager.peek(s.proxySessionId))) {
          return respondError(res, 410, "Session expired.", "SESSION_EXPIRED");
        }
        snapshotStore.snapshot(s.proxySessionId, {
          html, url: s.canonicalUrl, title, contentType: 'text/html', status: 200, headers: {}, assets: []
        });
      } catch {}
    }
    res.json({ ok: true, session: browserEngine.public(s) });
  } catch (e) { respondError(res, e.status || 502, e.message, e.code || "BROWSER_NAVIGATION_ERROR"); }
});
app.post('/api/browser/session/:sid/input', async (req, res) => {
  try {
    browserSessionOrThrow(req.params.sid, req);
    const session = await browserEngine.input(req.params.sid, req.body || {}, { interactive: req.body?.interactive === true });
    res.json({ ok: true, session });
  }
  catch (e) { respondError(res, e.status || 502, e.message, e.code || "BROWSER_INPUT_ERROR"); }
});
app.post('/api/browser/session/:sid/devtools', async (req, res) => {
  try {
    browserSessionOrThrow(req.params.sid, req);
    const method = String(req.body?.method || "").slice(0, 60);
    if (!method) return respondError(res, 400, "A DevTools method is required.", "BROWSER_DEVTOOLS_METHOD_REQUIRED");
    const params = req.body?.params && typeof req.body.params === "object" ? req.body.params : {};
    const result = await browserEngine.devtools(req.params.sid, method, params);
    res.json({ ok: true, result: result === undefined ? null : result });
  } catch (e) {
    respondError(res, e.status || 502, e.message, e.code || "BROWSER_DEVTOOLS_ERROR");
  }
});
app.post('/api/browser/session/:sid/history', async (req, res) => {
  try { browserSessionOrThrow(req.params.sid, req); const session = await browserEngine.history(req.params.sid, String(req.body?.direction || "reload")); res.json({ ok: true, session }); }
  catch (e) { respondError(res, e.status || 502, e.message, e.code || "BROWSER_HISTORY_ERROR"); }
});
app.post('/api/browser/session/:sid/stop', async (req, res) => {
  try { browserSessionOrThrow(req.params.sid, req); const session = await browserEngine.stopNavigation(req.params.sid); res.json({ ok: true, session }); }
  catch (e) { respondError(res, e.status || 502, e.message, e.code || "BROWSER_STOP_ERROR"); }
});
app.delete('/api/browser/session/:sid', async (req, res) => {
  try {
    const s = browserSessionOrThrow(req.params.sid, req);
    const owner = s.proxySessionId;
    const result = await browserEngine.stop(req.params.sid);
    if (owner) sessionManager.unlinkBrowser(owner, req.params.sid);
    res.json(result);
  } catch (e) { respondError(res, e.status || 404, e.message, e.code || "BROWSER_STOP_ERROR"); }
});
app.get('/api/browser/session/:sid/screenshot', async (req, res) => {
  try { browserSessionOrThrow(req.params.sid, req); const image = await browserEngine.screenshot(req.params.sid); if (!image) return res.status(503).type('text/plain').send('Chromium screenshot unavailable.'); res.setHeader('Cache-Control', 'no-store'); res.type('jpeg').send(image); }
  catch (e) { respondError(res, e.status || 404, e.message, e.code || "BROWSER_SCREENSHOT_ERROR"); }
});
const { framePreset, serveFrames } = require('./browser/frame-stream');
app.get('/api/browser/session/:sid/frames', async (req, res) => {
  const checkLive = () => {
    const session = browserSessionOrThrow(req.params.sid, req);
    if (!session.proxySessionId || req.get('x-veyra-proxy-session') !== session.proxySessionId) {
      throw Object.assign(new Error('Browser session not found.'), { code: 'BROWSER_SESSION_NOT_FOUND', status: 404 });
    }
    browserEngine.renewLease(session.id, 'stream');
    return session;
  };
  try {
    if (!CFG.browserEnabled) return respondError(res, 503, 'Chromium streaming is disabled.', 'BROWSER_ENGINE_UNAVAILABLE');
    // An ERROR session has no usable page: attaching a stream used to burn a
    // lease and ~9s of CPU before timing out with zero frames, which looked
    // like a blank tab. Fail fast so the client can retry or hand off.
    const session = checkLive();
    if (session.status === 'ERROR') {
      return respondError(res, 409, 'The Chromium page failed to load; no frames are available.', 'BROWSER_SESSION_ERROR');
    }
    await serveFrames(
      res,
      session,
      framePreset(req.query.quality),
      checkLive,
      session => browserEngine.capture(session, false),
      firstFrameMs => {
        browserEngine.metrics.frameStreams += 1;
        browserEngine.metrics.frameFirstTotalMs += firstFrameMs;
        browserEngine.metrics.lastFrameFirstMs = firstFrameMs;
      }
    );
  } catch (e) {
    if (!res.headersSent && !res.destroyed) respondError(res, e.status || 503, 'Chromium frame stream unavailable.', e.code || 'FRAME_STREAM_UNAVAILABLE');
  }
});


function v2Error(res, status, code, message) {
  return res.status(status).json({ ok: false, version: 2, error: { code, message } });
}
function v2Query(req) {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (!q) return { error: "q is required." };
  if (q.length > 600) return { error: "Query must be at most 600 characters." };
  const mode = req.query.mode == null ? "web" : String(req.query.mode);
  if (!(["web", "index", "vertical"].includes(mode))) return { error: "mode must be web, index, or vertical." };
  const rawLimit = req.query.limit == null ? 20 : Number(req.query.limit);
  const rawOffset = req.query.offset == null ? 0 : Number(req.query.offset);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > CFG.maxSearchResults) return { error: `limit must be an integer from 1 to ${CFG.maxSearchResults}.` };
  if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) return { error: "offset must be a non-negative safe integer." };
  if (req.query.cursor != null) return { error: "cursor is not supported; use offset." };
  if (mode === "vertical" && (!SEARCH_VERTICALS.includes(String(req.query.type || "")))) return { error: "type is required and must be a supported vertical category." };
  if (mode !== "vertical" && req.query.type != null) return { error: "type is only valid with mode=vertical." };
  return { q, mode, limit: rawLimit, offset: rawOffset };
}
function v2Envelope(res, { q, mode, results, offset, limit, total, provider, region, extra = {}, privateRequest = false }) {
  const hasMore = typeof total === "number" ? offset + results.length < total : results.length === limit;
  const pagination = { offset, limit, nextOffset: hasMore ? offset + results.length : null, hasMore };
  return res.json({ ok: true, version: 2, data: { results, ...extra }, pagination,
    meta: { mode, query: q, provider: provider || "none", region: region || null, generatedAt: new Date().toISOString() } });
}
// OpenStreetMap/Overpass venue discovery is opt-in on route invocation; the
// provider factory is injectable so tests and deployments can supply safe endpoints.
const defaultVenueSearch = createVenueSearch();
app.get("/api/v2/venues/search", async (req, res) => {
  const raw = req.query;
  const isPrivate = raw.private === "1" || raw.incognito === "1" || !authStore.userFromRequest(req);
  if (isPrivate) { req.veyraPrivateTraffic = true; res.set("Cache-Control", "no-store"); }
  const numeric = name => raw[name] == null ? NaN : Number(raw[name]);
  const lat = numeric("lat"), lon = numeric("lon"), radiusMeters = numeric("radiusMeters");
  const limit = raw.limit == null ? 20 : Number(raw.limit), offset = raw.offset == null ? 0 : Number(raw.offset);
  const category = typeof raw.category === "string" ? raw.category : "cafe";
  const q = typeof raw.q === "string" ? raw.q.trim() : "";
  const valid = Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lon) && lon >= -180 && lon <= 180 &&
    Number.isInteger(radiusMeters) && radiusMeters >= 1 && radiusMeters <= 50000 &&
    Number.isInteger(limit) && limit >= 1 && limit <= 100 && Number.isInteger(offset) && offset >= 0 && offset <= 10000 &&
    q.length <= 100 && Object.hasOwn(defaultVenueSearch.metadata.categories.reduce((o, key) => (o[key] = true, o), {}), category);
  if (!valid) return v2Error(res, 400, "INVALID_VENUE_REQUEST", "Provide valid lat/lon, radiusMeters (1–50000), category, q (up to 100 characters), limit (1–100), and offset (0–10000)." );
  const privacy = searchPrivacy(raw.privacy), venueScope = parseSiteScope(searchEntry(q).query);
  if (venueScope.invalid) return v2Error(res, 400, "INVALID_SITE_SCOPE", "Use a valid hostname with site:.");
  if (masksSearchScope(privacy, q, venueScope)) return v2Envelope(res, { q, mode: "venues", results: [], offset, limit, total: 0, provider: "none", region: null, extra: { attribution: defaultVenueSearch.metadata.attribution }, privateRequest: isPrivate });
  const request = requestAbortSignal(req, res);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(9000)]);
    const service = app.locals.veyraVenueSearch || defaultVenueSearch;
    const found = await service.search({ lat, lon, radiusMeters, category, q, text: q, limit, offset, signal });
    if (request.signal.aborted) return;
    if (!found?.ok) return v2Error(res, found?.error?.code === "TIMEOUT" ? 504 : 502, found?.error?.code || "VENUE_SEARCH_UNAVAILABLE", found?.error?.message || "Venue search is temporarily unavailable.");
    const results = Array.isArray(found.results) ? found.results : [];
    const hasMore = Boolean(found.hasMore);
    return res.json({ ok: true, version: 2, data: { results, attribution: found.attribution || service.metadata?.attribution || defaultVenueSearch.metadata.attribution },
      pagination: { offset, limit, nextOffset: hasMore ? (found.nextOffset ?? offset + results.length) : null, hasMore },
      meta: { mode: "venues", query: q, provider: "openstreetmap", region: null, generatedAt: new Date().toISOString() } });
  } catch { if (!request.signal.aborted) return v2Error(res, 502, "VENUE_SEARCH_UNAVAILABLE", "Venue search is temporarily unavailable."); }
  finally { request.dispose(); }
});

app.get("/api/v2/search", async (req, res) => {
  const isPrivate = req.query.private === "1" || req.query.incognito === "1" || !authStore.userFromRequest(req);
  if (isPrivate) { req.veyraPrivateTraffic = true; res.set("Cache-Control", "no-store"); }
  const input = v2Query(req);
  if (input.error) return v2Error(res, 400, "INVALID_SEARCH_REQUEST", input.error);
  const { q, mode, limit, offset } = input;
  const request = requestAbortSignal(req, res);
  const privacy = searchPrivacy(req.query.privacy);
  const { query, preferGoogle, domain } = searchEntry(q);
  const scope = parseSiteScope(query);
  try {
    if (scope.invalid) return v2Error(res, 400, "INVALID_SITE_SCOPE", "Use a valid hostname with site:.");
    if (masksSearchScope(privacy, query, scope)) return v2Envelope(res, { q, mode, results: [], offset, limit, total: 0, provider: "none", region: req.query.region, privateRequest: isPrivate });
    let result, results, total = null, provider = "none";
    const options = { offset, limit, region: req.query.region, lang: typeof req.query.lang === "string" ? req.query.lang.slice(0,35) : "en", engine: typeof req.query.engine === "string" ? req.query.engine.slice(0,32) : "", privacy, noCache: isPrivate || !CFG.globalCacheEnabled, privateSearch: req.query.incognito === "1", signal: AbortSignal.any([request.signal, AbortSignal.timeout(9000)]) };
    if (mode === "index") {
      result = localSearch(query, offset, limit, { region: req.query.region, topical: true, privacy });
      total = result.total; provider = "veyra-index";
      results = result.results.filter(row => allowsSearchResult(privacy,row) && allowsSiteUrl(scope,row.url)).map(row => ({ ...row, canonicalUrl: canonicalKey(row.url) || row.url }));
    } else if (mode === "vertical") {
      result = await (app.locals.veyraVerticalSearch || verticalSearch).search(String(req.query.type), query, options);
      provider = result.provider || "none";
      results = (result.results || []).filter(row => allowsSearchResult(privacy,row) && allowsSiteUrl(scope,row.sourcePageUrl || row.url) && (!row.canonicalUrl || allowsSiteUrl(scope,row.canonicalUrl)) && (req.query.type === "images" || allowsSiteUrl(scope,row.url)));
    } else {
      result = await (app.locals.veyraWebSearch || webSearch).search(query, { ...options, preferGoogle, domainBrowse: !!domain, feed: false, reference: true });
      provider = result.provider || "none";
      results = (result.results || []).filter(row => allowsSearchResult(privacy,row) && canonicalKey(row.url) && allowsSiteUrl(scope,row.url) && (!row.canonicalUrl || allowsSiteUrl(scope,row.canonicalUrl)));
    }
    results = annotateMatchBatch(query, results, mode === "vertical" ? String(req.query.type) : mode);
    return v2Envelope(res, { q, mode, results, offset, limit, total, provider, region: req.query.region,
      extra: mode === "vertical" ? { type: req.query.type, status: result.status || "ok" } : {}, privateRequest: isPrivate });
  } catch (error) {
    if (!request.signal.aborted) return v2Error(res, 502, "SEARCH_UNAVAILABLE", "Search is temporarily unavailable.");
  } finally { request.dispose(); }
});
app.get("/api/v2/search/deep", async (req, res) => {
  const isPrivate = req.query.private === "1" || req.query.incognito === "1" || !authStore.userFromRequest(req);
  if (isPrivate) { req.veyraPrivateTraffic = true; res.set("Cache-Control","no-store"); }
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length > 600) return v2Error(res,400,"INVALID_SEARCH_REQUEST","Query must be at most 600 characters.");
  if (!q) return v2Error(res,400,"INVALID_SEARCH_REQUEST","q is required.");
  const request = requestAbortSignal(req,res), { query } = searchEntry(q), scope = parseSiteScope(query), privacy = searchPrivacy(req.query.privacy);
  try {
    if (scope.invalid) return v2Error(res,400,"INVALID_SITE_SCOPE","Use a valid hostname with site:.");
    if (masksSearchScope(privacy,query,scope)) return v2Envelope(res,{q,mode:"deep",results:[],offset:0,limit:20,total:0,provider:"none",region:req.query.region,extra:{kind:"discovered_sources",summaryGenerated:false,diagnostics:{batches:[]}}});
    const inScope = row => allowsSearchResult(privacy,row) && canonicalKey(row.url) && allowsSiteUrl(scope,row.url) && (!row.canonicalUrl || allowsSiteUrl(scope,row.canonicalUrl));
    const guarded = fn => (topic, signal, next) => masksSearchScope(privacy,topic,parseSiteScope(topic)) ? {status:"filtered",results:[]} : fn(topic,signal,next);
    const { results, diagnostics } = await discoverAnswerSources({ query, scope, signal:request.signal, budgetMs:6000,
      indexed: localSearch(query,0,Math.min(20,CFG.maxSearchResults),{includeText:true,maxTextChars:30000,privacy,region:req.query.region,topical:true,requireTerms:true}).results,
      references: referenceResults(scope,3), allowSource:inScope,
      search:guarded(async (topic,signal,next) => (app.locals.veyraWebSearch || webSearch).search(topic,{signal,region:req.query.region,lang:String(req.query.lang||"en").slice(0,35),engine:String(req.query.engine||""),limit:Math.min(20,CFG.maxSearchResults),...next,noCache:isPrivate||!CFG.globalCacheEnabled,privateSearch:req.query.incognito==="1",feed:true,reference:true})),
      crawl: sourceSearchEnabled ? guarded(async (topic,signal) => ({results:await (app.locals.veyraSourceSearch || sourceSearch).discover(parseSiteScope(topic),{signal,allowUrl:url=>inScope({url})})})) : null
    });
    return v2Envelope(res,{q,mode:"deep",results,offset:0,limit:results.length,total:results.length,provider:"multi-stage-discovery",region:req.query.region,
      extra:{kind:"discovered_sources",summaryGenerated:false,diagnostics:{strategy:diagnostics.strategy,batches:diagnostics.batches,deadlineExceeded:diagnostics.deadlineExceeded,latencyMs:diagnostics.latencyMs}}});
  } catch { if (!request.signal.aborted) return v2Error(res,502,"SOURCE_DISCOVERY_UNAVAILABLE","Source discovery is temporarily unavailable."); }
  finally { request.dispose(); }
});

app.get('/api/search', (req, res) => {
  try {
    const query = String(req.query.q || "").trim();
    const privacy = searchPrivacy(req.query.privacy), scoped = searchEntry(query).query;
    if (masksSearchScope(privacy, scoped, parseSiteScope(scoped))) return res.json({ ok: true, status: "filtered", results: [], total: 0 });
    const offset = Math.max(0, Number(req.query.offset || 0) || 0);
    const limit = Math.min(CFG.maxSearchResults, Math.max(1, Number(req.query.limit || 20) || 20));
    const started = Date.now();
    const result = localSearch(scoped, offset, limit, { region: req.query.region, topical: true, privacy });
    res.json({ ok: true, ...result, results: annotateMatchBatch(query, result.results, "index"), matchModel: matchModelVersion, provider: "veyra-index", responseTimeMs: Date.now() - started });
  } catch (e) { respondError(res, 500, e.message, "SEARCH_ERROR"); }
});
app.get('/api/search/stats', (req, res) => res.json({ ok: true, ...searchIndexStats() }));
app.get('/api/search/diagnostics', (req, res) => {
  try {
    const service = app.locals.veyraWebSearch || webSearch;
    res.set("Cache-Control", "no-store").json({ ok: true, ...(service.diagnostics?.() || {}) });
  } catch (error) { respondError(res, 500, error.message, "SEARCH_DIAGNOSTICS_ERROR"); }
});
app.get('/api/search/suggest', (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.slice(0, CFG.maxSearchQueryChars) : "";
  const limit = Math.min(12, Math.max(1, Math.floor(Number(req.query.limit || 8)) || 8));
  // The shell marks every guest search as private=1 to prevent retention, not
  // to disable transient reads. Incognito disables autocomplete separately.
  req.veyraPrivateTraffic = true;
  const privacy = searchPrivacy(req.query.privacy);
  const hidden = input => { const { query } = searchEntry(input); return masksSearchScope(privacy === "unfiltered" ? privacy : "blocked", query, parseSiteScope(query)); };
  res.json({ ok: true, suggestions: req.query.incognito === "1" || hidden(q) ? [] : localSearchSuggestions(q, limit).filter(s => !hidden(s)) });
});
app.get('/api/search/correct', (req, res) => {
  const q = String(req.query.q || "").slice(0, 600), privacy = searchPrivacy(req.query.privacy);
  const hidden = input => { const { query } = searchEntry(input); return masksSearchScope(privacy === "unfiltered" ? privacy : "blocked", query, parseSiteScope(query)); };
  const correction = hidden(q) ? {} : correctSearchQuery(q);
  res.json({ ok: true, ...(hidden(correction.corrected || "") ? { changed: false } : correction) });
});
function requestAbortSignal(req, res) {
  const controller = new AbortController();
  const abort = () => { if (!res.writableEnded) controller.abort(); };
  req.once("aborted", abort);
  res.once("close", abort);
  return { signal: controller.signal, dispose() { req.removeListener("aborted", abort); res.removeListener("close", abort); } };
}
app.get("/api/search/deep", (req, res) => {
  res.set("Cache-Control", "no-store");
  return respondError(res, 410, "Deep Search has been retired. Use Web search instead.", "SEARCH_MODE_RETIRED");
});

// ---------- Opt-in training contributions ----------
// "Would you like to partially help us train the AI through your relay?" is the
// only reason this route exists. It is off until the visitor says yes on their
// own machine, it carries nothing but the query and the public result rows the
// search page already showed them, and every item is fed into the same public
// crawl training path the neural crawler uses on its own.
const trainingContributions = new Map(); // sessionId -> { at, count }
const TRAINING_CONTRIBUTION_WINDOW_MS = 10 * 60 * 1000;
const TRAINING_CONTRIBUTION_MAX = 40;
function trainingContributionOwner(req) {
  const sid = normalizeSessionId(req.query.sid || req.query.sessionId || req.body?.sid || req.get("x-veyra-proxy-session") || "");
  if (!sid) return null;
  const rec = sessionManager.peek(sid);
  if (!rec || !sessionSecretMatches(req, rec)) return null;
  return { sid, rec };
}
app.post("/api/neural/contribute", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const owner = trainingContributionOwner(req);
  if (!owner) return respondError(res, 403, "Only the owner of this session can offer training data.", "SESSION_SECRET_REQUIRED");
  if (req.body?.consent !== true) return respondError(res, 400, "Training help is opt-in.", "TRAINING_CONSENT_REQUIRED");
  const query = typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 200) : "";
  const items = (Array.isArray(req.body?.items) ? req.body.items : []).slice(0, 8).flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const url = normalizeUrl(String(item.url || "").slice(0, 2048));
    const title = String(item.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!url || !title) return [];
    const snippet = String(item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 400);
    return [{ url, title, snippet, source: "relay-optin" }];
  });
  if (!query || !items.length) return respondError(res, 400, "Send a query with at least one result.", "TRAINING_ITEMS_REQUIRED");
  const now = Date.now();
  const seen = trainingContributions.get(owner.sid);
  const entry = seen && now - seen.at < TRAINING_CONTRIBUTION_WINDOW_MS ? seen : { at: now, count: 0 };
  if (entry.count >= TRAINING_CONTRIBUTION_MAX) return respondError(res, 429, "That is plenty for now — thank you.", "TRAINING_CONTRIBUTION_LIMIT");
  entry.count += items.length; entry.at = now;
  trainingContributions.set(owner.sid, entry);
  while (trainingContributions.size > 500) trainingContributions.delete(trainingContributions.keys().next().value);
  queueNeuralIndexFindings(query, items);
  serverLog("info", "NEURAL", `opt-in training sample accepted from a relay session (${items.length} results)`);
  return res.json({ ok: true, accepted: items.length });
});
app.get('/api/search/web', async (req, res) => {
  const request = requestAbortSignal(req, res);
  const isPrivate = req.query.private === "1" || req.query.incognito === "1" || !authStore.userFromRequest(req);
  if (isPrivate) { req.veyraPrivateTraffic = true; res.set("Cache-Control", "no-store"); }
  try {
    const raw = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 600) : "";
    const { query: q, preferGoogle, domain } = searchEntry(raw);
    if (!q) return res.json({ ok: true, provider: "none", results: [], attempts: [], responseTimeMs: 0 });
    const engine = String(req.query.engine || "").trim().toLowerCase();
    const selected = GENERAL_ENGINES.includes(engine) ? engine : "";
    const offset = Math.max(0, Math.floor(Number(req.query.offset || 0)) || 0);
    const feed = req.query.feed === "1";
    const lang = String(req.query.lang || "en").slice(0, 35);
    const limit = Math.min(CFG.maxSearchResults, Math.max(1, Math.floor(Number(req.query.limit || 20)) || 20));
    const started = Date.now();
    // Relay mode sends the query down the visitor's relay; the local index and
    // the rest of this handler are unchanged, only the upstream transport.
    const lane = app.locals.veyraWebSearch ? null : searchLaneFor(req, null);
    const searchService = app.locals.veyraWebSearch || lane?.service?.web || webSearch;
    const viaRelay = !app.locals.veyraWebSearch && !!lane?.viaRelay;
    const scope = parseSiteScope(q);
    const privacy = searchPrivacy(req.query.privacy);
    if (scope.invalid) return res.json({ ok: true, results: [], provider: "none", siteFilter: { invalid: true }, more: false, source: "web", responseTimeMs: Date.now() - started });
    if (masksSearchScope(privacy, q, scope)) return res.json({ ok: true, status: "filtered", results: [], more: false });
    const indexOptions = { region: req.query.region, requireTerms: !scope.active, topical: true, privacy };
    const fromIndex = indexOffset => {
      const local = localSearch(q, indexOffset, limit, indexOptions);
      const next = indexOffset + local.results.length;
      const more = local.results.length > 0 && next < local.total;
      return { ...local, provider: "veyra-index", results: local.results.map(row => ({ ...row, canonicalUrl: canonicalKey(row.url) || row.url })),
        nextOffset: more ? WEB_FEED_INDEX_OFFSET + next : null, more };
    };
    const sourceLane = sourceSearchEnabled && !selected && req.query.incognito !== "1";
    const wantsGoogle = !selected && (preferGoogle || req.query.prefer === "google");
    const homepage = !selected && !offset && !wantsGoogle ? navigationResult(scope) : null;
    const reply = result => {
      // Candidate rows are used internally for ranking, not a second public feed.
      const { candidates: _candidates, ...publicResult } = result;
      const eligible = result.results.filter(row => allowsSearchResult(privacy, row));
      const direct = homepage && allowsSearchResult(privacy, homepage) ? homepage : null;
      const sameHome = row => direct && [row.url, row.canonicalUrl].some(url => {
        const key = canonicalKey(url);
        if (!key) return false;
        const target = new URL(key);
        return target.pathname === "/" && !target.search && !target.port &&
          target.hostname.replace(/^www\./, "") === new URL(direct.url).hostname.replace(/^www\./, "");
      });
      const ordered = direct ? [direct, ...eligible.filter(row => !sameHome(row))].slice(0, limit) : eligible;
      let results = annotateMatchBatch(q, sourceLane
        ? ordered.map(row => ({ ...row, evidence: row.evidence || defaultEvidence(row) })) : ordered, "web");
      if (!domain || req.query.incognito === "1") results = results.map(({ media, ...row }) => row);
      return res.json({ ok: true, ...publicResult, results, ...(direct ? { status: "ok", provider: !result.provider || result.provider === "none" ? "veyra-navigation" : result.provider } : {}),
        ...(wantsGoogle ? { preferredEngine: "google", googleIncluded: results.some(row => row.source === "google" || row.providers?.includes("google")) } : {}),
        matchModel: matchModelVersion, ...(scope.active ? { total: null, siteFilter: { include: scope.include, exclude: scope.exclude } } : {}), source: "web", viaRelay, responseTimeMs: Date.now() - started });
    };
    if (feed && (!Number.isSafeInteger(offset) || offset > WEB_FEED_INDEX_OFFSET + CFG.maxIndexDocs || (offset < WEB_FEED_INDEX_OFFSET && offset % WEB_FEED_STEP))) return respondError(res, 400, "Invalid search feed offset.", "INVALID_SEARCH_OFFSET");
    if (feed && selected && offset >= WEB_FEED_INDEX_OFFSET) return respondError(res, 400, "Index offsets are not available for an explicit engine.", "INVALID_SEARCH_OFFSET");
    if (feed && offset >= WEB_FEED_INDEX_OFFSET) return reply(fromIndex(offset - WEB_FEED_INDEX_OFFSET));
    const evidenceService = app.locals.veyraSourceSearch || sourceSearch;
    const firstSourcePage = sourceLane && !offset;
    const references = !selected && !offset ? referenceResults(scope, Math.min(3, limit)) : [];
    const inScope = row => allowsSearchResult(privacy, row) && canonicalKey(row.url) && allowsSiteUrl(scope, row.url) && (!row.canonicalUrl || allowsSiteUrl(scope, row.canonicalUrl));
    const [result, discovered] = await Promise.all([
      searchService.search(q, { offset, limit, engine: selected, preferGoogle: wantsGoogle, domainBrowse: !!domain, lang, region: req.query.region,
        signal: request.signal, noCache: isPrivate || !CFG.globalCacheEnabled, feed, reference: true,
        privateSearch: req.query.incognito === "1" }).catch(error => {
        if (!firstSourcePage && !references.length && !homepage) throw error;
        return { provider: "none", results: [], status: "unavailable" };
      }),
      firstSourcePage ? evidenceService.discover(scope, { signal: request.signal }).catch(() => []) : []
    ]);
    const external = (result.results || []).filter(inScope);
    if (!isPrivate && (!feed || !offset)) queueNeuralIndexFindings(q, external);
    let candidates = external;
    if (discovered.length || references.length) {
      const merged = new Map(external.map(row => [canonicalKey(row.url), row]));
      for (const found of discovered.filter(inScope)) {
        const key = canonicalKey(found.url);
        const old = merged.get(key);
        if (!old || old.source === "veyra-crawl") merged.set(key, found);
        else merged.set(key, { ...old, ...found, providers: [...new Set([...(old.providers || [old.source || old.provider].filter(Boolean)), "veyra-crawl"])] });
      }
      for (const reference of references) {
        if (!merged.has(reference.canonicalUrl)) merged.set(reference.canonicalUrl, reference);
      }
      candidates = diversifyWebResults(rankResultsByRelevance(scope.text, [...merged.values()], req.query.region), limit, scope.active);
    }
    const provider = result.provider && result.provider !== "none" && external.length ? result.provider :
      (candidates[0]?.source || result.provider);
    const enrich = rows => firstSourcePage && rows.length
      ? evidenceService.enrich(scope, rows, { signal: request.signal }).catch(() => rows) : rows;
    if (feed && !selected) {
      const local = fromIndex(0);
      if (!candidates.length && !result.nextOffset && local.results.length) return reply(local);
      let results = candidates;
      if (!offset && !scope.active && candidates.length && limit >= 8 && local.results.length) {
        const merged = new Map(candidates.map(row => [canonicalKey(row.url), row]));
        for (const row of local.results.slice(0, 4)) {
          if (!merged.has(row.canonicalUrl) && isTopicalResult(scope.text, row, { requireTitle: true })) merged.set(row.canonicalUrl, row);
        }
        if (merged.size > candidates.length) results = diversifyWebResults(rankResultsByRelevance(scope.text, [...merged.values()], req.query.region), limit);
      }
      return reply({ ...result, provider, results: await enrich(results), ...(results.length ? { status: "ok" } : {}),
        ...(!result.nextOffset && local.results.length ? { nextOffset: WEB_FEED_INDEX_OFFSET, more: true } : {}) });
    }
    if (firstSourcePage && !candidates.length && !result.nextOffset) {
      const local = fromIndex(0);
      if (local.results.length) return reply({ ...local, more: false, nextOffset: null, status: "ok" });
    }
    reply({ ...result, provider, results: await enrich(candidates), ...((firstSourcePage || references.length) && candidates.length ? { status: "ok" } : {}) });
  } catch (e) {
    respondError(res, 502, "Veyra web search is temporarily unavailable.", "SEARCH_WEB_ERROR");
  } finally { request.dispose(); }
});

// Separate from the public search providers, crawler, general media cache and
// Fast Proxy. Nothing from a configured catalog enters those pipelines.
function publisherMediaRequired(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  res.set("Referrer-Policy", "no-referrer");
  if (!publisherMedia || req.query.privacy !== "restricted" || req.query.incognito === "1" || req.query.private === "1") {
    return respondError(res, 404, "Publisher search is unavailable.", "PUBLISHER_UNAVAILABLE");
  }
  next();
}
const publisherToken = req => /^Bearer\s+(\S+)$/i.exec(req.get("authorization") || "")?.[1] || "";
app.get("/api/search/publisher/status", publisherMediaRequired, requireUser, (req, res) => {
  if (!publisherMedia.browserAvailable(req.query.domain)) {
    return respondError(res, 404, "Publisher search is unavailable.", "PUBLISHER_UNAVAILABLE");
  }
  res.json({ ok: true });
});
app.post("/api/search/publisher/challenge", publisherMediaRequired, requireUser, (req, res) => {
  const grant = publisherMedia.issue(req.veyraUser.id, publisherToken(req));
  if (!grant) return respondError(res, 503, "Publisher search is temporarily unavailable.", "PUBLISHER_UNAVAILABLE");
  res.json({ ok: true, ...grant });
});
app.post("/api/search/publisher/verify", publisherMediaRequired, requireUser, (req, res) => {
  if (!publisherMedia.accept(req.veyraUser.id, publisherToken(req), req.body?.assertion)) {
    return respondError(res, 403, "Age verification was not accepted.", "PUBLISHER_AGE_REQUIRED");
  }
  res.json({ ok: true });
});
app.post("/api/search/publisher", publisherMediaRequired, requireUser, (req, res) => {
  const result = publisherMedia.search(req.veyraUser.id, publisherToken(req), req.body || {});
  if (result.status === "age-required") return respondError(res, 403, "Verified adult access is required.", "PUBLISHER_AGE_REQUIRED");
  if (result.status === "invalid-query") return respondError(res, 400, "Use search:<approved-domain> and optional keywords.", "PUBLISHER_QUERY_INVALID");
  if (result.status !== "ok") return respondError(res, 404, "Publisher search is unavailable.", "PUBLISHER_UNAVAILABLE");
  res.json({ ok: true, ...result });
});

app.get("/api/search/vertical", async (req, res) => {
  const type = typeof req.query.type === "string" ? req.query.type : "";
  const { query: q, domain } = searchEntry(typeof req.query.q === "string" ? req.query.q.trim().slice(0, 600) : "");
  const page = Number(req.query.page ?? 0);
  const provider = typeof req.query.provider === "string" ? req.query.provider : "";
  const thumbnailPreview = req.query.preview === "1";
  const lastPage = lastVerticalPage(type, provider);
  if ((type !== "all" && !SEARCH_VERTICALS.includes(type)) || !Number.isInteger(page) || page < 0 || page > lastPage || (page > 0 && !provider) || !/^[a-z-]{0,24}$/.test(provider) || (type === "all" && (page || provider)) || (thumbnailPreview && (!["images", "videos"].includes(type) || page || provider))) {
    return respondError(res, 400, "Invalid search category or page.", "INVALID_SEARCH_CATEGORY");
  }
  const request = requestAbortSignal(req, res);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(type === "all" ? 12000 : 9000)]);
    const lane = app.locals.veyraVerticalSearch ? null : searchLaneFor(req, null);
    const service = app.locals.veyraVerticalSearch || lane?.service?.vertical || verticalSearch;
    const viaRelay = !app.locals.veyraVerticalSearch && !!lane?.viaRelay;
    const options = { page, provider, lang: req.query.lang, region: req.query.region, signal, noCache: req.veyraPrivateTraffic || req.query.incognito === "1" || !CFG.globalCacheEnabled, preview: type === "all", requireThumbnail: thumbnailPreview, domainBrowse: !!domain, privateSearch: req.query.incognito === "1" };
    const scope = parseSiteScope(q);
    const privacy = searchPrivacy(req.query.privacy);
    if (masksSearchScope(privacy, q, scope)) {
      const section = category => ({ type: category, provider: "none", status: "filtered", results: [], nextPage: null });
      return res.json(type === "all" ? { ok: true, type, sections: SEARCH_VERTICALS.map(section) } : { ok: true, ...section(type) });
    }
    const withMatches = (section, category) => ({ ...section, results: annotateMatchBatch(q, section.results.filter(row =>
      allowsSearchResult(privacy, row) && allowsSiteUrl(scope, row.sourcePageUrl || row.url) && (!row.canonicalUrl || allowsSiteUrl(scope, row.canonicalUrl)) &&
      (category === "images" || allowsSiteUrl(scope, row.url))), category), matchModel: matchModelVersion });
    if (thumbnailPreview && options.privateSearch) return res.json({ ok: true, type, provider: "none", status: "empty", results: [], nextPage: null });
    if (type !== "all") {
      const result = withMatches(await service.search(type, q, options), type);
      if (!thumbnailPreview) return res.json({ ok: true, ...result, viaRelay });
      return res.json({ ok: true, type, provider: result.provider, status: result.status,
        results: result.results.filter(row => row.thumbnail).slice(0, 6), nextPage: null, viaRelay });
    }
    let cursor = 0;
    const sections = Array(SEARCH_VERTICALS.length);
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (cursor < SEARCH_VERTICALS.length && !signal.aborted) {
        const index = cursor++, category = SEARCH_VERTICALS[index];
        try {
          const section = withMatches(await service.search(category, q, options), category);
          sections[index] = { ...section, results: section.results.slice(0, 3) };
        } catch { sections[index] = { type: category, status: "unavailable", results: [] }; }
      }
    }));
    res.json({ ok: true, type, sections: SEARCH_VERTICALS.map((category, index) => sections[index] || { type: category, status: "unavailable", results: [] }), viaRelay });
  } catch {
    if (!request.signal.aborted) respondError(res, 502, "This search category is temporarily unavailable.", "SEARCH_CATEGORY_ERROR");
  } finally { request.dispose(); }
});

app.get('/api/browser/status', (req, res) => {
  // Capacity and readiness are public so the client can probe a cold lane.
  // The session list is not: each entry names a live browser tab, and a tab id
  // is enough to reach that tab's routes. Only an administrator may see it.
  const status = browserEngine.status();
  if (!isAdminRequest(req)) delete status.sessionList;
  res.json({ ok: true, ...status, failover: failoverController ? failoverController.report() : null, snapshots: snapshotStore ? snapshotStore.report() : null, config: { backend: CFG.browserBackend, enabled: CFG.browserEnabled, headless: CFG.browserHeadless, maxSessions: CFG.maxBrowserSessions, maxPages: CFG.maxBrowserPages, maxContexts: CFG.maxBrowserContexts } });
});


app.post('/api/browser/retry', async (req, res) => {
  try {
    const proxySessionId = String(req.body?.proxySessionId || req.body?.sessionId || "");
    if (!proxySessionId) return respondError(res, 400, "Missing session id.", "INVALID_SESSION");
    if (failoverController) failoverController.reset(proxySessionId);
    if (sessionManager.isPaused(proxySessionId)) sessionManager.resumeFromVerification(proxySessionId);
    res.json({ ok: true, message: "Circuit breaker reset. Chromium will be retried." });
  } catch (e) { respondError(res, 502, e.message, e.code || "RETRY_FAILED"); }
});


app.post('/api/browser/resume-verification', async (req, res) => {
  try {
    const proxySessionId = String(req.body?.proxySessionId || req.body?.sessionId || "");
    if (!proxySessionId) return respondError(res, 400, "Missing session id.", "INVALID_SESSION");
    sessionManager.resumeFromVerification(proxySessionId);
    res.json({ ok: true, message: "Session resumed from verification." });
  } catch (e) { respondError(res, 502, e.message, e.code || "RESUME_FAILED"); }
});


const aiIndexRuns = new Map();
function queueNeuralIndexFindings(query, sources = []) {
  const crawler = app.locals.veyraNeuralRobotPool || neuralRobotPool;
  if (!CFG.indexAiFindings || typeof crawler?.startCrawl !== "function") return;
  const stop = new Set("a an and are as at be but by for from how in is it of on or the to was were what when where which who why with does do did can could should would".split(" "));
  const queryTokens = unicodeWords(parseSiteScope(query).text).filter(token => !stop.has(token));
  if (!queryTokens.length) return;
  const external = (Array.isArray(sources) ? sources : []).filter(source => source && source.extractionStatus !== "local-index" && !["veyra-index", "local-index"].includes(String(source.provider || source.source || "").toLowerCase()));
  const ranked = rankSearchCandidates(query, external, 20);
  const relevant = ranked.filter(source => {
    const words = new Set(unicodeWords(`${source.title || ""} ${source.snippet || source.description || ""} ${source.url || ""}`));
    return queryTokens.some(token => words.has(token));
  });
  const seeds = [...new Set(relevant.map(source => normalizeUrl(source.url || source.canonicalUrl)).filter(Boolean))].slice(0, 6);
  if (!seeds.length) return;
  const key = `${String(query || "").toLowerCase().trim()}|${seeds.join(",")}`;
  const previous = aiIndexRuns.get(key) || 0;
  if (previous && Date.now() - previous < Math.max(60000, CFG.indexRefreshMs || 60000)) return;
  aiIndexRuns.set(key, Date.now());
  const perSeed = Math.max(1, Math.ceil(CFG.indexAiMaxPages / seeds.length));
  void Promise.resolve().then(() => crawler.startCrawl(seeds, String(query || "").slice(0, CFG.maxSearchQueryChars), {
    maxDepth: CFG.indexAiMaxDepth, maxPages: perSeed
  })).then(results => { if (!Array.isArray(results) || !results.length) aiIndexRuns.delete(key); })
    .catch(e => { aiIndexRuns.delete(key); serverLog("warn", "SEARCH", `Search-result index crawl failed: ${e.message}`); });
  while (aiIndexRuns.size > 1000) aiIndexRuns.delete(aiIndexRuns.keys().next().value);
}
const aiAnswerEngine = new AIAnswerEngine({ acquisitionManager, fallbackRanker: neuralModel,
  allowNeuralFallback: boolEnv("AI_ANSWER_NEURAL_FALLBACK", true) });
const wideAnswerDiscovery = boolEnv("AI_ANSWER_WIDE_DISCOVERY", true);
const wideOverviewUsers = new Set();
const maxWideOverviews = 4;
const aiAnswerFeedbackObservations = new Map();
function trustedAnswerHints(rows, inScope) {
  const trusted = new Map();
  for (const row of (Array.isArray(rows) ? rows : []).slice(0, 12)) {
    const url = verticalResultUrl(row?.url);
    if (!url || !inScope(row) || trusted.has(url)) continue;
    const indexed = searchIndex.get(normalizeUrl(url));
    trusted.set(url, indexed && inScope(indexed) ? { url: indexed.url, title: indexed.title, contentText: indexed.text,
      provider: "veyra-index", retrievedAt: indexed.indexedAt } : { url });
  }
  return [...trusted.values()];
}
function rememberAIAnswerForFeedback(id, answer, userId) {
  const now = Date.now();
  for (const [key, value] of aiAnswerFeedbackObservations) if (now - value.createdAt > 24 * 60 * 60 * 1000) aiAnswerFeedbackObservations.delete(key);
  const features = aiAnswerEngine.qualityModel.features({ answer: answer.answer, grounding: answer.grounding, sources: answer.sources, intent: answer.intent });
  aiAnswerFeedbackObservations.set(id, { features: Array.from(features), createdAt: now, feedbackGiven: false, userId });
  while (aiAnswerFeedbackObservations.size > 2000) aiAnswerFeedbackObservations.delete(aiAnswerFeedbackObservations.keys().next().value);
}
async function persistAIObservation(id, query, results, answer) {
  if (!mongoStore.enabled) return;
  const rows = Array.isArray(results) ? results.slice(0, 24) : [];
  // An unselected source is not necessarily irrelevant. Do not train the
  // relevance model on its own retrieval/answer decisions as ground truth.
  await mongoStore.recordAIObservation({ id, query, answer: answer?.answer || "", hasAnswer: !!answer?.hasAnswer, generatedBy: answer?.generatedBy || "", sources: answer?.sources || [], results: rows, pipeline: answer?.pipeline || {}, grounding: answer?.grounding || {} });
}
app.post('/api/search/answer', async (req, res) => {
  const user = authStore.userFromRequest(req);
  if (req.query.private === "1" || req.query.incognito === "1" || !user) {
    req.veyraPrivateTraffic = true;
    return res.set("Cache-Control", "no-store").json({ hasAnswer: false, reason: "AI answers are off in private browsing." });
  }
  const routeStartedAt = Date.now();
  const request = requestAbortSignal(req, res);
  let wideSlot = false;
  try {
    const { query, preferGoogle } = searchEntry(typeof req.body?.query === "string" ? req.body.query.trim().slice(0, 600) : "");
    const vertical = req.body?.vertical;
    const followUp = req.body?.followUp != null;
    let { results } = req.body || {};
    let retrievalDiagnostics = null;
    if (!query) return res.json({ hasAnswer: false, reason: 'No query provided' });
    if (vertical != null && !SEARCH_VERTICALS.includes(vertical)) return respondError(res, 400, "Invalid answer category.", "INVALID_SEARCH_CATEGORY");
    const scope = parseSiteScope(String(query).trim());
    const privacy = searchPrivacy(req.body?.privacy);
    if (scope.invalid) return res.json({ hasAnswer: false, reason: "Use a valid hostname with site:." });
    if (masksSearchScope(privacy, query, scope)) return res.json({ hasAnswer: false, reason: "The current search filter excludes that scope." });
    let chatContext, answerQuery = scope.text, discoveryQuery = query;
    if (followUp) {
      req.veyraPrivateTraffic = true;
      const { question, previousQuestion } = req.body.followUp;
      const valid = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
      if (!scope.text || !valid(question, 200) || (previousQuestion != null && !valid(previousQuestion, 200)) ||
          parseSiteScope(question).active || (previousQuestion && parseSiteScope(previousQuestion).active)) {
        return respondError(res, 400, "Ask a question of up to 200 characters. Use the main search bar to change the site filter.", "INVALID_ANSWER_FOLLOWUP");
      }
      chatContext = { question: question.trim(), topic: scope.text.slice(0, 120), previousQuestion: previousQuestion?.trim().slice(0, 80) || "" };
      if ([chatContext.question, chatContext.previousQuestion].some(input => {
        const { query: q } = searchEntry(input);
        return masksSearchScope(privacy, q, parseSiteScope(q));
      })) {
        return res.json({ hasAnswer: false, reason: "The current search filter excludes that destination.", followUp: true });
      }
      // Only use the original search to establish scope. Leading operators
      // survive discovery's provider-specific length limits.
      const operators = [...scope.include.map(h => `site:${h}`), ...scope.exclude.map(h => `-site:${h}`)].join(" ");
      answerQuery = [chatContext.question, chatContext.topic, chatContext.previousQuestion].filter(Boolean).join(" ");
      discoveryQuery = [operators, chatContext.question, chatContext.topic, chatContext.previousQuestion].filter(Boolean).join(" ");
      results = null; // Follow-ups discover their own evidence, not client-provided results.
    }
    const inScope = row => allowsSearchResult(privacy, row) && allowsSiteUrl(scope, row.url) && (!row.canonicalUrl || allowsSiteUrl(scope, row.canonicalUrl));
    // The overview identifies its search category. Leave unversioned/legacy
    // summary callers and the retired conversation UI on their existing path.
    const source = req.body?.source;
    const wide = wideAnswerDiscovery && !followUp && !!scope.text &&
      (vertical ? source === vertical : source === "web" || source === "index");
    if (wide) {
      if (wideOverviewUsers.has(user.id) || wideOverviewUsers.size >= maxWideOverviews) {
        return res.set({ "Retry-After": "2", "Cache-Control": "no-store" }).status(429)
          .json({ hasAnswer: false, reason: "Veyra AI is busy. Try again in a moment.", diagnosticCode: "http_429" });
      }
      wideOverviewUsers.add(user.id);
      wideSlot = true;
      const lang = typeof req.body.lang === "string" ? req.body.lang.slice(0, 35) : "en";
      const region = req.body.region;
      const options = { lang, region, noCache: !CFG.globalCacheEnabled };
      const categorySearch = async (category, topic, signal, next) => {
        const service = app.locals.veyraVerticalSearch || verticalSearch;
        const section = await service.search(category, topic, { ...options, ...next, signal, overview: true });
        const nextProvider = section.nextProvider || section.provider;
        const continuation = !next && Number.isSafeInteger(section.nextPage) && section.nextPage >= 1 &&
          section.nextPage <= lastVerticalPage(category, nextProvider) && /^[a-z-]{1,24}$/.test(nextProvider || "")
          ? { page: section.nextPage, provider: nextProvider } : null;
        // A media URL or a listing's metadata is not page evidence. Discover
        // source pages from the selected category and re-check all URL fields.
        return { status: section.status, continuation, results: (section.results || []).flatMap(row => {
          const url = verticalResultUrl(row?.sourcePageUrl || row?.url);
          return url && allowsSearchResult(privacy, row) && inScope({ ...row, url }) ? [{ ...row, url }] : [];
        }) };
      };
      const webLookup = async (topic, signal, next) => {
        const found = await (app.locals.veyraWebSearch || webSearch).search(topic, {
          ...options, ...next, signal, limit: Math.min(CFG.maxSearchResults, 20), feed: true, reference: true, preferGoogle
        });
        return { ...found, continuation: !next && found.nextOffset === WEB_FEED_STEP ? { offset: WEB_FEED_STEP } : null };
      };
      const guarded = lookup => (topic, signal, next) => masksSearchScope(privacy, topic, parseSiteScope(topic))
        ? { status: "filtered", results: [] } : lookup(topic, signal, next);
      const crawl = sourceSearchEnabled && !vertical && source === "web" ? guarded(async (topic, signal) => ({
        results: await (app.locals.veyraSourceSearch || sourceSearch).discover(parseSiteScope(topic), {
          signal, allowUrl: url => inScope({ url })
        })
      })) : null;
      const { results: discovered, diagnostics } = await discoverAnswerSources({
        query, scope, vertical, allowSource: inScope, signal: request.signal,
        seeds: vertical ? [] : trustedAnswerHints(results, inScope).filter(row => source !== "index" || row.provider === "veyra-index"),
        indexed: vertical ? [] : localSearch(query, 0, answerDiscoveryShortlist, { includeText: true, maxTextChars: 30000,
          privacy, region, topical: true, requireTerms: true }).results,
        references: !vertical && source === "web" ? referenceResults(scope, 3) : [],
        search: vertical ? guarded((q, signal, next) => categorySearch(vertical, q, signal, next)) : source === "web" ? guarded(webLookup) : null,
        research: !vertical && source === "web" ? guarded((q, signal) => categorySearch("research", q, signal)) : null,
        crawl
      });
      results = discovered;
      retrievalDiagnostics = { ...diagnostics, ...(vertical ? { vertical } : {}) };
      if (!results.length && diagnostics.batches.some(batch => ["unavailable", "cancelled"].includes(batch.status))) {
        return res.json({ hasAnswer: false, reason: "Source discovery is temporarily unavailable.", diagnosticCode: "provider_error",
          ...(vertical ? { vertical } : {}), pipeline: { sourceRetrieval: retrievalDiagnostics } });
      }
    } else if (vertical) {
      const service = app.locals.veyraVerticalSearch || verticalSearch;
      const options = {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(7500)]), lang: req.body.lang, region: req.body.region,
        noCache: followUp || !CFG.globalCacheEnabled
      };
      // Use server-discovered source links only. A product price, image,
      // video description, or research listing is not verified page evidence.
      const distinctSources = new Map();
      const addCategorySources = section => {
        for (const row of section.results) {
          const url = verticalResultUrl(row?.sourcePageUrl || row?.url);
          if (!url || !inScope({ ...row, url }) || distinctSources.has(url)) continue;
          distinctSources.set(url, { url, provider: row.provider });
          if (distinctSources.size === 6) break;
        }
      };
      let section = await service.search(vertical, discoveryQuery, options);
      addCategorySources(section);
      // A conversational question may be phrased differently from indexed
      // listing titles. If it finds nothing, read pages for the original topic.
      if (followUp && !distinctSources.size && !options.signal.aborted) {
        section = await service.search(vertical, query, options);
        addCategorySources(section);
      }
      results = [...distinctSources.values()];
      retrievalDiagnostics = { vertical, provider: section.provider, candidates: results.length };
      if (!results.length) return res.json({ hasAnswer: false, reason: "No source pages are available in this category to support an answer.", vertical, ...(followUp ? { followUp: true } : {}) });
    } else if (Array.isArray(results) && results.length) {
      // Client results are URL hints only. Read the server's indexed copy or
      // the source page itself rather than citing client-supplied prose.
      results = trustedAnswerHints(results, inScope);
    } else {
      const normalizedQuery = discoveryQuery.slice(0, CFG.maxSearchQueryChars);
      const localSearchStartedAt = Date.now();
      const local = localSearch(discoveryQuery, 0, Math.min(4, CFG.maxSearchResults), { includeText: true, maxTextChars: 30000, privacy });
      const localSearchMs = Date.now() - localSearchStartedAt;
      const externalDiscoveryStartedAt = Date.now();
      let discovered = { pages: [], metrics: { candidates: 0, fetched: 0, extracted: 0, failed: 0 }, provider: "none", attempts: [] };
      try { if (!(followUp && req.body.source === "index")) discovered = await acquisitionManager.searchFirst(normalizedQuery, async (q, opts) => {
        const result = await (app.locals.veyraWebSearch || webSearch).search(q, followUp ? { ...opts, noCache: true, region: req.body.region } : opts);
        return { ...result, results: (result.results || []).filter(inScope),
          ...(Array.isArray(result.candidates) ? { candidates: result.candidates.filter(inScope) } : {}) };
      }, { limit: CFG.maxSearchResults, fetchLimit: Math.min(8, CFG.maxSearchResults), signal: request.signal, deadlineMs: 8000,
        noCache: followUp, lang: followUp && typeof req.body.lang === "string" ? req.body.lang.slice(0, 35) : "en" }); }
      catch { if (!followUp) serverLog("warn", "SEARCH", "Search-to-answer external discovery failed; continuing with local-index candidates."); }
      const externalDiscoveries = (discovered.candidates || []).filter(inScope);
      if (!followUp) queueNeuralIndexFindings(normalizedQuery, externalDiscoveries);
      const combined = new Map();
      const add = candidate => {
        const key = normalizeUrl(candidate.canonicalUrl || candidate.url); if (!key) return;
        const existing = combined.get(key);
        if (!existing) { combined.set(key, { ...candidate, canonicalUrl: key, providers: [...new Set(candidate.providers || [candidate.provider].filter(Boolean))] }); return; }
        const providers = [...new Set([...(existing.providers || []), ...(candidate.providers || []), candidate.provider].filter(Boolean))];
        combined.set(key, { ...existing, ...candidate, canonicalUrl: key, contentText: candidate.contentText || existing.contentText || "", providers, source: candidate.source || existing.source });
      };
      for (const row of local.results) add({ ...row, provider: "veyra-index", retrievedAt: row.indexedAt, sourceIdentity: row.domain, fetchStatus: "indexed", extractionStatus: "local-index" });
      for (const page of discovered.pages) {
        if (["challenge", "consent", "empty"].includes(page.extractionStatus) || String(page.text || "").trim().length < 80) continue;
        add({ url: page.url, canonicalUrl: page.canonical, title: page.title, snippet: page.description || page.text.slice(0, 600), contentText: page.text, provider: page.source?.provider || page.source?.source, providers: page.source?.providers || [], source: page.source, sourceIdentity: new URL(page.url).hostname.replace(/^www\./, ""), retrievedAt: page.fetchedAt, publishedAt: page.publishedAt, fetchStatus: "fetched", extractionStatus: page.extractionStatus });
      }
      results = [...combined.values()].filter(inScope);
      retrievalDiagnostics = { localCandidates: local.results.length, localSearchMs, externalDiscoveryMs: Date.now() - externalDiscoveryStartedAt, external: discovered.metrics, providers: discovered.attempts || [], mergedCandidates: results.length, webSearchResults: externalDiscoveries.slice(0, CFG.maxSearchResults).map(row => ({ url: row.url, title: row.title || "", snippet: String(row.snippet || row.description || "").slice(0, 700), provider: row.provider || "", providers: row.providers || [] })).filter(row => row.url) };
    }
    const answer = await (app.locals.veyraAnswerEngine || aiAnswerEngine).answer(answerQuery, results || [], {
      signal: request.signal, retrievalDiagnostics, requirePageEvidence: !!vertical, vertical, chatContext, noCache: followUp,
      ...(wide ? { requireReadableEvidence: true, indexOnly: source === "index", evidenceLimit: 12 } : {}),
      ...(scope.active || privacy !== "unfiltered" ? { allowSource: inScope } : {})
    });
    if (vertical) answer.vertical = vertical;
    if ((scope.active || privacy !== "unfiltered") && (answer.sources || []).some(row => !inScope(row))) return res.json({ hasAnswer: false, reason: "An answer could not be grounded within the requested site." });
    if (retrievalDiagnostics?.webSearchResults) answer.searchResults = retrievalDiagnostics.webSearchResults;
    const routeResponseTimeMs = Date.now() - routeStartedAt;
    answer.responseTimeMs = routeResponseTimeMs;
    answer.pipeline = { ...(answer.pipeline || {}), answerGenerationMs: answer.pipeline?.latencyMs ?? null, responseTimeMs: routeResponseTimeMs };
    if (followUp) answer.followUp = true;
    if (answer.hasAnswer && !followUp) {
      const observationId = `obs_${crypto.randomBytes(18).toString("base64url")}`;
      answer.observationId = observationId;
      rememberAIAnswerForFeedback(observationId, answer, user.id);
      if (!vertical) {
        // Persist discovery metadata and cited passages, not copies of all the
        // index text sent to synthesis for this overview.
        const observationResults = wide ? results.map(({ contentText, ...metadata }) => metadata) : results || [];
        void persistAIObservation(observationId, query, observationResults, answer).catch(e => serverLog("warn", "AI", `AI observation persistence failed: ${e.message}`));
      }
    }
    res.json(answer);
  } catch (e) {
    if (!request.signal.aborted) res.json({ hasAnswer: false, reason: "Answer retrieval or synthesis failed.", code: /^[A-Z0-9_:-]{1,64}$/i.test(String(e?.code || "")) ? String(e.code) : "ANSWER_PIPELINE_ERROR" });
  } finally {
    if (wideSlot) wideOverviewUsers.delete(user.id);
    request.dispose();
  }
});
app.post("/api/search/answer/feedback", async (req, res) => {
  const user = authStore.userFromRequest(req);
  if (req.query.private === "1" || !user) return respondError(res, 401, "Sign in to submit answer feedback.", "ANSWER_FEEDBACK_AUTH_REQUIRED");
  const observationId = String(req.body?.observationId || "");
  const rating = String(req.body?.rating || "").toLowerCase();
  if (!/^obs_[A-Za-z0-9_-]{20,40}$/.test(observationId) || !["helpful", "unhelpful"].includes(rating)) return res.status(400).json({ ok: false, error: "A valid observationId and helpful/unhelpful rating are required." });
  const observation = aiAnswerFeedbackObservations.get(observationId);
  if (!observation || observation.userId !== user.id) return res.status(410).json({ ok: false, error: "This answer feedback token has expired or is unknown." });
  if (observation.feedbackGiven) return res.status(409).json({ ok: false, error: "Feedback was already recorded for this answer." });
  const training = aiAnswerEngine.qualityModel.train(observation.features, rating === "helpful");
  observation.feedbackGiven = true;
  const recordId = `af_${observationId.slice(4)}`;
  void mongoStore.recordAIAnswerFeedback({ id: recordId, observationId, rating, scoreBefore: training.before, scoreAfter: training.after, step: training.step, features: observation.features }).catch(error => serverLog("warn", "AI", `Answer feedback persistence failed: ${error.message}`));
  void mongoStore.saveAINeuralModel("answer-quality-v1", aiAnswerEngine.qualityModel.serialize()).catch(error => serverLog("warn", "AI", `Answer-quality model persistence failed: ${error.message}`));
  res.json({ ok: true, trained: true, rating, scoreBefore: Math.round(training.before * 1000) / 1000, scoreAfter: Math.round(training.after * 1000) / 1000, optimizer: "AdamW", trainingExamples: aiAnswerEngine.qualityModel.examples, calibrated: false });
});
app.get('/api/answer/status', (req, res) => res.json({ ...aiAnswerEngine.report(),
  sourceDiscovery: { strategy: wideAnswerDiscovery ? answerDiscoveryStrategy : "legacy", shortlistLimit: wideAnswerDiscovery ? answerDiscoveryShortlist : null },
  relatedQuestions: { enabled: wideAnswerDiscovery, max: 4, sources: "verified-overview-citations" }
}));



const renewingManager = new RenewingManager({ log: (level, source, msg) => serverLog(level, source, msg), billingRequired: true, billingStatus: process.env.ADS_BILLING_STATUS || "not_configured", subscriptionUrl: process.env.ADS_SUBSCRIPTION_URL || "" });
app.get('/api/renew/ads', (req, res) => res.json({ ok: true, ads: renewingManager.getActiveAds() }));
app.get('/api/renew/status/:sessionId', (req, res) => res.json(renewingManager.getSessionStatus(req.params.sessionId)));
app.post('/api/renew/click/:adId', (req, res) => res.json({ ok: renewingManager.recordClick(req.params.adId) }));
app.post('/api/renew/watch/:adId', (req, res) => {
  try {
    const result = renewingManager.watchAd(req.params.adId, req.body.sessionId);
    res.json({ ok: true, ...result });
  } catch (e) { res.status(400).json({ error: e.message, ok: false }); }
});
app.post('/api/renew/complete/:watchId', (req, res) => {
  try {
    const result = renewingManager.completeWatch(req.params.watchId);
    
    
    let renewal = null;
    try {
      const watch = renewingManager.getWatch?.(req.params.watchId);
      const sid = watch?.sessionId || String(req.body?.sessionId || "");
      if (sid) renewal = sessionManager.renew(sid, result.rewardMs);
    } catch (e) { return res.status(410).json({ error: `Session expired before the ad finished: ${e.message}`, ok: false, code: "SESSION_EXPIRED" }); }
    res.json({ ok: true, ...result, session: renewal });
  } catch (e) { res.status(400).json({ error: e.message, ok: false }); }
});

app.post('/api/renew/ads', requireAdmin, (req, res) => {
  try { const ad = renewingManager.addAd(req.body); res.json({ ok: true, ad }); }
  catch (e) { res.status(e.code === "ADS_BILLING_REQUIRED" ? 402 : 400).json({ error: e.message, ok: false, code: e.code || "AD_INVALID", subscriptionUrl: e.subscriptionUrl || renewingManager.subscriptionUrl || null }); }
});
app.delete('/api/renew/ads/:id', requireAdmin, (req, res) => {
  const ok = renewingManager.removeAd(req.params.id); res.json({ ok });
});
app.post('/api/renew/ads/:id/toggle', requireAdmin, (req, res) => {
  const ad = renewingManager.toggleAd(req.params.id); res.json({ ok: !!ad, ad });
});
app.get('/api/renew/report', requireAdmin, (req, res) => res.json(renewingManager.report()));

app.get('/api/platform/ads', requireAdmin, (req, res) => res.json({ ok: true, report: renewingManager.report() }));
app.post('/api/platform/ads', requireAdmin, (req, res) => { try { res.status(201).json({ ok: true, ad: renewingManager.addAd(req.body || {}) }); } catch (e) { res.status(e.code === "ADS_BILLING_REQUIRED" ? 402 : 400).json({ ok: false, error: e.message, code: e.code || "AD_INVALID", subscriptionUrl: e.subscriptionUrl || renewingManager.subscriptionUrl || null }); } });
app.post('/api/platform/ads/:id/toggle', requireAdmin, (req, res) => { const ad = renewingManager.toggleAd(req.params.id); if (!ad) return res.status(404).json({ ok: false, error: 'Campaign not found' }); res.json({ ok: true, ad }); });
app.delete('/api/platform/ads/:id', requireAdmin, (req, res) => { const ok = renewingManager.removeAd(req.params.id); if (!ok) return res.status(404).json({ ok: false, error: 'Campaign not found' }); res.json({ ok: true }); });
async function warmRenderedBrowserPage(browserSessionId, sid) {
  const controller = new AbortController();
  const hardTimer = setTimeout(() => controller.abort(), Math.max(500, CFG.proxyWarmHardMs));
  try {
    const rendered = await browserEngine.renderedContent(browserSessionId, 1800);
    if (rendered.html && rendered.url) void warmPageResources(rendered.html, rendered.url, sid, controller.signal);
    const session = browserEngine.sessions.get(browserSessionId);
    if (!session || controller.signal.aborted) return;
    const observed = new Map();
    for (const row of session.network.slice(-160)) {
      if (String(row.method || 'GET').toUpperCase() !== 'GET' || Number(row.status || 0) >= 400) continue;
      const type = String(row.resourceType || '').toLowerCase();
      if (!/script|stylesheet|fetch|xhr|image|font|media|manifest|texttrack/.test(type)) continue;
      const u = normalizeUrl(row.url || '');
      if (!u || observed.has(u)) continue;
      const priority = /stylesheet|script/.test(type) ? 125 : /fetch|xhr/.test(type) ? 118 : /font/.test(type) ? 105 : /image|media/.test(type) ? 90 : 70;
      observed.set(u, { url: u, priority, sid, requestHeaders: row.requestHeaders || {}, type });
      if (observed.size >= Math.min(64, CFG.proxyWarmLimit)) break;
    }
    if (!observed.size) return;
    const rows = [...observed.values()].sort((a, b) => b.priority - a.priority);
    const hostActive = new Map();
    let cursor = 0;
    const worker = async () => {
      while (!controller.signal.aborted && cursor < rows.length) {
        const item = rows[cursor++];
        const host = hostOf(item.url);
        while (!controller.signal.aborted && (hostActive.get(host) || 0) >= CFG.proxyWarmPerHost) await sleep(2);
        if (controller.signal.aborted) break;
        hostActive.set(host, (hostActive.get(host) || 0) + 1);
        try {
          const warmType = warmTypeForUrl(item.url, item.type);
          const common = {
            sessionId: sid, referrer: rendered.url, headers: item.requestHeaders || {}, accept: '*/*',
            timeout: Math.min(CFG.requestTimeoutMs, 7000), bodyTimeoutMs: Math.min(CFG.bodyTimeoutMs, 7000),
            retries: 0, limitForContentType: crawlLimitForContentType, signal: controller.signal
          };
          if (warmType === 'media') {
            await fetchCached(item.url, { ...common, method: 'HEAD', limit: 16 * 1024, noCache: true });
          } else if (warmType === 'image' || warmType === 'font') {
            const head = await fetchCached(item.url, { ...common, method: 'HEAD', limit: 16 * 1024 });
            const length = Number(String(head.contentLength || '').split(',')[0]) || 0;
            if (!length || length <= CFG.proxyWarmMaxBinaryBytes) await fetchCached(item.url, { ...common, limit: CFG.maxTextBytesPerResource });
          } else {
            await fetchCached(item.url, { ...common, limit: CFG.maxTextBytesPerResource });
          }
        } catch {} finally {
          hostActive.set(host, Math.max(0, (hostActive.get(host) || 1) - 1));
        }
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(CFG.proxyWarmConcurrency, rows.length) }, worker));
  } catch (e) {
    if (e?.code !== 'OPERATION_CANCELLED' && e?.name !== 'AbortError') serverLog('debug', 'BROWSER', `Rendered page warm-up skipped: ${e.message}`);
  } finally {
    clearTimeout(hardTimer);
    if (!controller.signal.aborted) controller.abort();
  }
}

function warmTypeForUrl(url, hintedType = "") {
  const hint = String(hintedType || "").toLowerCase();
  if (hint) return hint;
  const pathOnly = String(url || "").split("?")[0].split("#")[0].toLowerCase();
  if (/\.(?:m?js|cjs)(?:$|\.)/.test(pathOnly)) return "js";
  if (/\.css(?:$|\.)/.test(pathOnly)) return "css";
  if (/\.(?:woff2?|ttf|otf|eot)(?:$|\.)/.test(pathOnly)) return "font";
  if (/\.(?:png|jpe?g|webp|avif|gif|bmp|ico|svg|apng)(?:$|\.)/.test(pathOnly)) return "image";
  if (/\.(?:mp4|webm|m3u8|mpd|m4a|mp3|aac|wav|ogg|ogv)(?:$|\.)/.test(pathOnly)) return "media";
  if (/\.(?:json|xml|txt|map)(?:$|\.)/.test(pathOnly)) return "data";
  return "asset";
}

function extractInlineWarmUrls($, base, add, inlineBodies = null) {
  
  let scanned = 0;
  const scanText = (text, priority = 40) => {
    const src = String(text || "").slice(0, CFG.proxyInlineWarmScanChars);
    scanned += src.length;
    const re = /(?:https?:\/\/[^\s"'`<>\)]+|(?:\/|\.\.?\/)[A-Za-z0-9_~:%@+\-./?=#&;]+(?:\.(?:js|mjs|css|json|wasm|woff2?|ttf|otf|png|jpe?g|webp|avif|svg|ico)(?:\?[^\s"'`<>\)]*)?))/gi;
    let m;
    while ((m = re.exec(src)) && scanned <= CFG.proxyInlineWarmScanChars * 2) add(m[0], priority, warmTypeForUrl(m[0]));
  };
  $("style").each((_, el) => scanText($(el).html() || "", 82));
  // Callers that already hold the document's inline script bodies pass them in,
  // because inline scripts are tokenised out of the tree before rewriting and
  // reparsing the whole page just to read them again costs as much as the rest
  // of the rewrite together on a large document.
  if (inlineBodies) for (const body of inlineBodies) scanText(body, 76);
  else $("script:not([src])").each((_, el) => scanText($(el).html() || "", 76));
}

function criticalPreloadHtml(candidates, base, sid) {
  const seen = new Set();
  const rows = [];
  for (const item of candidates) {
    if (!item?.url || seen.has(item.url) || rows.length >= CFG.proxyCriticalPreloadLimit) continue;
    seen.add(item.url);
    const p = String(item.url).toLowerCase().split("?")[0];
    let as = "fetch", attrs = "";
    if (item.type === "css" || /\.css$/i.test(p)) as = "style";
    else if (item.type === "js" || /\.(?:js|mjs|cjs)$/i.test(p)) as = "script";
    else if (item.type === "font" || /\.(?:woff2?|ttf|otf|eot)$/i.test(p)) { as = "font"; attrs = " crossorigin"; }
    else if (item.type === "image" || /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|apng)$/i.test(p)) as = "image";
    else continue;
    const href = makeResourceUrl(item.url, base, sid);
    rows.push(`<link rel="preload" href="${escapeHtml(href)}" as="${as}"${attrs} fetchpriority="high">`);
  }
  return rows.join("");
}

function extractWarmUrls(html, base, sid, reuse = null) {
  // `reuse.$` lets the caller hand over a document it has already parsed and
  // still un-rewritten; `reuse.inlineBodies` restores the inline scripts that
  // were tokenised out of it. Without them this parses the page a second time,
  // which was the single largest cost of rewriting a large document.
  const $ = reuse?.$ || cheerio.load(String(html || ""), { decodeEntities: false });
  const out = new Map();
  const add = (raw, priority = 20, type = "asset") => {
    const u = resolveResource(raw, base);
    // Runtime tile/asset placeholders aren't real fetch targets. Filter both
    // raw and percent-encoded forms before preloading or server-side warming.
    if (!u || /(?:\{[a-z][a-z0-9_]*\}|%7b[a-z][a-z0-9_]*%7d)/i.test(u)) return;
    const safeType = warmTypeForUrl(u, type);
    const current = out.get(u);
    if (!current || priority > current.priority) out.set(u, { url: u, priority, type: safeType });
  };
  $("link[href]").each((_, el) => {
    const rel = String($(el).attr("rel") || "").toLowerCase();
    const as = String($(el).attr("as") || "").toLowerCase();
    if (rel.includes("stylesheet")) add($(el).attr("href"), 120, "css");
    else if (rel.includes("modulepreload")) add($(el).attr("href"), 115, "js");
    else if (rel.includes("preload")) add($(el).attr("href"), as === "font" ? 118 : as === "script" ? 112 : as === "image" ? 108 : 100, warmTypeForUrl($(el).attr("href"), as));
    else if (rel.includes("icon")) add($(el).attr("href"), 65, "image");
    else if (rel.includes("manifest")) add($(el).attr("href"), 62, "data");
  });
  $("script[src]").each((_, el) => add($(el).attr("src"), String($(el).attr("type") || "").toLowerCase() === "module" ? 108 : 92, "js"));
  $("link[as='style'][href], link[type='text/css'][href]").each((_, el) => add($(el).attr("href"), 116, "css"));
  $("img[src]").each((_, el) => add($(el).attr("src"), 86, "image"));
  $("video[poster]").each((_, el) => add($(el).attr("poster"), 72, "image"));
  $("video[src],audio[src],source[src]").each((_, el) => {
    const tag = String(el.tagName || el.name || "").toLowerCase();
    add($(el).attr("src"), tag === "source" ? 55 : 52, "media");
  });
  $("track[src]").each((_, el) => add($(el).attr("src"), 35, "data"));
  $("[srcset]").each((_, el) => {
    const raw = String($(el).attr("srcset") || "");
    const first = raw.split(/,\s*/)[0]?.trim().split(/\s+/)[0];
    if (first) add(first, 82, "image");
  });
  $("[imagesrcset]").each((_, el) => {
    const first = String($(el).attr("imagesrcset") || "").split(/,\s*/)[0]?.trim().split(/\s+/)[0];
    if (first) add(first, 88, "image");
  });
  $("[data-src],[data-original],[data-lazy-src]").each((_, el) => {
    const raw = $(el).attr("data-src") || $(el).attr("data-original") || $(el).attr("data-lazy-src");
    add(raw, 58, warmTypeForUrl(raw));
  });
  extractInlineWarmUrls($, base, (raw, priority, type) => add(raw, priority, type), reuse?.inlineBodies || null);
  return [...out.values()]
    .sort((a, b) => b.priority - a.priority)
    .slice(0, Math.min(CFG.proxyWarmLimit, 256))
    .map(item => ({ ...item, sid }));
}

async function warmPageResources(html, base, sid, externalSignal = null) {
  if (CFG.proxyWarmLimit <= 0 || !html || !base || !CFG.sessionCacheEnabled || !canCacheSession(sessionManager.peek(sid))) return;
  // The page accelerator exists to make the proxy faster. A relay-only session
  // owns its own machine, so warming there fills the session cache before the
  // browser asks and the assets come back instantly. It is skipped when the
  // relay is shared, because then nothing is cached and the extra jobs would
  // only queue ahead of other people's pages.
  if (relayOnlyFor(sid) && deviceEgress.codeShared(relayCodeFor(sid))) return;
  const candidates = extractWarmUrls(html, base, sid);
  if (!candidates.length) return;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) return;
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const hardTimer = setTimeout(() => controller.abort(), Math.max(500, CFG.proxyWarmHardMs));

  try {
    const hostActive = new Map();
    const queue = candidates.map((item, index) => ({ ...item, index })).sort((a, b) => b.priority - a.priority || a.index - b.index);
    let cursor = 0;
    const next = () => queue[cursor++];
    const worker = async () => {
      while (!controller.signal.aborted) {
        const item = next();
        if (!item) return;
        const host = hostOf(item.url);
        while (!controller.signal.aborted && (hostActive.get(host) || 0) >= CFG.proxyWarmPerHost) await sleep(2);
        if (controller.signal.aborted) return;
        hostActive.set(host, (hostActive.get(host) || 0) + 1);
        let release = null;
        try {
          release = await proxyWarmSemaphore.acquire(controller.signal);
          const common = {
            sessionId: item.sid, referrer: base,
            accept: item.type === 'css' ? 'text/css,*/*;q=0.05' : item.type === 'js' ? 'application/javascript,text/javascript,*/*;q=0.05' : item.type === 'font' ? 'font/*,*/*;q=0.05' : item.type === 'image' ? 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.05' : '*/*;q=0.05',
            limitForContentType: crawlLimitForContentType,
            timeout: Math.min(CFG.requestTimeoutMs, 6000),
            bodyTimeoutMs: Math.min(CFG.bodyTimeoutMs, 6000),
            retries: item.priority >= 100 ? 0 : 1,
            signal: controller.signal
          };
          if (item.type === 'media') {
            await fetchCached(item.url, { ...common, method: 'HEAD', limit: 16 * 1024, noCache: true });
            continue;
          }
          if (item.type === 'image' || item.type === 'font') {
            const head = await fetchCached(item.url, { ...common, method: 'HEAD', limit: 16 * 1024 });
            const length = Number(String(head.contentLength || '').split(',')[0]) || 0;
            if (length && length > CFG.proxyWarmMaxBinaryBytes) continue;
          }
          await fetchCached(item.url, { ...common, limit: CFG.maxTextBytesPerResource });
        } catch (e) {
          if (e?.code === 'OPERATION_CANCELLED' || e?.name === 'AbortError') return;
        } finally {
          if (release) release();
          hostActive.set(host, Math.max(0, (hostActive.get(host) || 1) - 1));
        }
      }
    };
    const workerCount = Math.min(CFG.proxyWarmConcurrency, CFG.proxyWarmRobots, candidates.length, CFG.leanMode ? 2 : candidates.length);
    await Promise.allSettled(Array.from({ length: Math.max(1, workerCount) }, worker));
  } finally {
    clearTimeout(hardTimer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    if (!controller.signal.aborted) controller.abort();
  }
}


function safeDownloadFilename(url, contentType = "") {
  let base = "download";
  try {
    const u = new URL(url);
    const last = decodeURIComponent((u.pathname || "").split("/").filter(Boolean).pop() || "").trim();
    if (last) base = last.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || base;
  } catch {}
  if (!/\.[a-z0-9]{1,8}$/i.test(base)) {
    const map = { "text/html": ".html", "text/css": ".css", "application/javascript": ".js", "text/javascript": ".js", "application/json": ".json", "image/svg+xml": ".svg", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "application/pdf": ".pdf" };
    const type = String(contentType || "").split(";")[0].toLowerCase();
    if (map[type]) base += map[type];
  }
  return base;
}


function sameSiteFetchMetadata(targetUrl, sourceUrl, mode) {
  try {
    const target = new URL(targetUrl);
    const source = sourceUrl ? new URL(sourceUrl) : null;
    const sameOriginRequest = !!source && source.origin === target.origin;
    return {
      "sec-fetch-site": source ? (sameOriginRequest ? "same-origin" : "cross-site") : "none",
      "sec-fetch-mode": mode === "view" ? "navigate" : "cors",
      "sec-fetch-dest": mode === "view" ? "document" : "empty",
      ...(mode === "view" ? { "sec-fetch-user": "?1" } : {})
    };
  } catch {
    return {};
  }
}

function forwardProxyBrowserHeaders(req, targetUrl, sourceUrl, mode, baseHeaders = {}) {
  const out = { ...baseHeaders };
  
  
  
  try {
    const target = new URL(targetUrl);
    if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(target.hostname)) {
      const siteOrigin = `https://${target.hostname.replace(/^m\./i, "www.")}`;
      if (sourceUrl) out.referer = sourceUrl;
      else if (mode !== "view") out.referer = `${siteOrigin}/`;
      if (String(req.method || "GET").toUpperCase() !== "GET" && String(req.method || "GET").toUpperCase() !== "HEAD") out.origin = siteOrigin;
    }
  } catch {}
  if (CFG.proxyForwardCompatHeaders) {
    
    
    
    
    const allow = [
      "accept-language", "dnt", "cache-control", "pragma", "priority",
      "rsc", "next-action", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch", "next-url", "x-nextjs-data", "x-middleware-prefetch",
      "x-requested-with", "x-csrf-token", "x-xsrf-token",
      "x-goog-visitor-id", "x-goog-api-format-version", "x-goog-pageid",
      "x-youtube-client-name", "x-youtube-client-version", "x-youtube-bootstrap-logged-in",
      "x-origin", "x-yt-ajax-command", "x-youtube-page-cl", "x-youtube-identity-token"
    ];
    
    
    for (const name of allow) {
      const value = req.get(name);
      if (value) out[name] = String(value).slice(0, 20000);
    }
    for (const name of ["if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "sec-purpose", "last-event-id"]) {
      const value = req.get(name);
      if (value) out[name] = String(value).slice(0, 4000);
    }
    
    
    
    const blocked = /^x-(forwarded-|real-ip$|client-ip$|cluster-client-ip$|veyra-|render-|request-id$|request-start$|amzn-|envoy-|b3-|cloud-trace|original-|http-method-override$)/i;
    for (const [rawName, value] of Object.entries(req.headers || {})) {
      const name = rawName.toLowerCase();
      if (!name.startsWith("x-") || blocked.test(name) || out[name] || value == null) continue;
      out[name] = String(Array.isArray(value) ? value.join(", ") : value).slice(0, 20000);
    }
  }
  if (CFG.proxyForwardClientHints) {
    for (const name of [
      "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "sec-ch-ua-arch",
      "sec-ch-ua-bitness", "sec-ch-ua-full-version", "sec-ch-ua-full-version-list",
      "sec-ch-ua-model", "sec-ch-ua-platform-version", "sec-gpc", "ect", "downlink", "rtt",
      "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"
    ]) {
      const value = req.get(name);
      if (value) out[name] = String(value).slice(0, 2000);
    }
    const synthesized = sameSiteFetchMetadata(targetUrl, sourceUrl, mode);
    for (const [k, v] of Object.entries(synthesized)) if (!out[k]) out[k] = v;
  }
  for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === null || out[k] === "undefined") delete out[k];
  return out;
}

function proxyRefererCanonical(req) {
  const raw = String(req.get("Referer") || req.get("referer") || "").trim();
  if (!raw) return null;
  return normalizeUrl(raw);
}

function isYoutubeHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
  return h === "youtube.com" || h === "m.youtube.com" || h === "music.youtube.com";
}

// YouTube commonly redirects m.youtube.com to www.youtube.com at the edge.
// That redirect is valid upstream, but exposing it as Veyra's virtual URL
// makes mobile navigation and relative app routes escape the intended view.
function virtualPageUrl(requestedUrl, finalUrl) {
  const requested = normalizeUrl(requestedUrl);
  const final = normalizeUrl(finalUrl || requestedUrl);
  if (!requested || !final) return final || requested;
  try {
    const from = new URL(requested), to = new URL(final);
    if (from.hostname.toLowerCase() === "m.youtube.com" && isYoutubeHost(to.hostname)) {
      to.hostname = "m.youtube.com";
      return to.href;
    }
  } catch {}
  return final;
}

function shouldWarmPageResources(url) {
  try {
    const host = new URL(url).hostname;
    return !isYoutubeHost(host) || CFG.youtubeWarmResources;
  } catch {
    return true;
  }
}

function shouldSkipYoutubeStaticJsRewrite(url, contentType) {
  if (!CFG.youtubeSkipStaticJsRewrite || !/javascript|ecmascript/i.test(String(contentType || ""))) return false;
  try {
    const u = new URL(url);
    return isYoutubeHost(u.hostname) && (/^\/s\//i.test(u.pathname) || /^\/player\//i.test(u.pathname));
  } catch {
    return false;
  }
}

function shouldDirectYoutubeStaticAsset(url, contentType) {
  if (!CFG.youtubeDirectStaticAssets || !/javascript|ecmascript|text\/css/i.test(String(contentType || ""))) return false;
  try {
    const u = new URL(url);
    return isYoutubeHost(u.hostname) && (/^\/s\//i.test(u.pathname) || /^\/player\//i.test(u.pathname));
  } catch {
    return false;
  }
}

function isDirectYoutubeStaticUrl(url) {
  if (!CFG.youtubeDirectStaticAssets) return false;
  try {
    const u = new URL(url);
    return isYoutubeHost(u.hostname) && (/^\/s\//i.test(u.pathname) || /^\/player\//i.test(u.pathname));
  } catch {
    return false;
  }
}

function proxyAcceptForResource(req, mode) {
  if (req.get("Accept")) return String(req.get("Accept")).slice(0, 1000);
  return mode === "view"
    ? "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8"
    : "*/*";
}

function looksLikeApiResource(url, accept = "", method = "GET") {
  try {
    const u = new URL(url);
    return method !== "GET" || /json|graphql|youtubei|api\//i.test(`${u.pathname}${u.search}`) || /json|graphql/i.test(accept);
  } catch {
    return false;
  }
}






function isProxyEventStream(type) { return /^text\/event-stream(?:\s*;|$)/i.test(String(type || "").trim()); }
async function streamOversizeResponse(req, res, result, ctx) {
  const handle = result.stream?.take();
  if (!handle) return respondError(res, 502, "Veyra could not stream this resource.", "PROXY_STREAM_ERROR");
  const type = result.contentType || "application/octet-stream";
  const eventStream = !ctx.download && isProxyEventStream(type);
  res.setHeader("content-type", type);
  // Let the browser reuse HLS/DASH segments and ranged media for a short time
  // (seeking back, quality switches, replays) instead of re-proxying them.
  const cacheableMedia = !eventStream && !ctx.download && !ctx.private && !result.setCookieHeader
    && [200, 206].includes(result.status) && /^(?:video|audio)\//i.test(type)
    && !/no-store|private|no-cache/i.test(result.cacheControl || "");
  res.setHeader("cache-control", cacheableMedia ? "private, max-age=300" : "no-store");
  if (cacheableMedia && result.vary) res.vary("Accept-Encoding");
  try { res.socket?.setNoDelay?.(true); } catch {}
  if (eventStream) res.setHeader("X-Accel-Buffering", "no");
  // Mirror the upstream's nosniff decision instead of forcing it on (see
  // fetchBuffer's xContentTypeOptions note); the shield middleware may
  // have pre-set it, so remove it when the upstream did not send it.
  if (result.xContentTypeOptions) res.setHeader("x-content-type-options", result.xContentTypeOptions);
  else res.removeHeader("x-content-type-options");
  res.setHeader("referrer-policy", "no-referrer");
  if (ctx.download) res.setHeader("content-disposition", `attachment; filename="${safeDownloadFilename(result.finalUrl || ctx.canonical, type)}"`);
  if (result.contentRange) res.setHeader("content-range", result.contentRange);
  if (result.acceptRanges) res.setHeader("accept-ranges", result.acceptRanges);
  
  
  
  
  if (result.contentLength) res.setHeader("content-length", result.contentLength);
  if (result.etag) res.setHeader("ETag", result.etag);
  if (result.lastModified) res.setHeader("Last-Modified", result.lastModified);
  const retryAfter = proxyRetryAfter(result);
  if (retryAfter) res.setHeader("Retry-After", retryAfter);
  if (result.allow) res.setHeader("Allow", result.allow);
  res.setHeader("X-Veyra-Canonical-URL", result.finalUrl || ctx.canonical);
  res.setHeader("X-Veyra-Session-ID", ctx.sid);
  res.setHeader("X-Veyra-Content-Type", type);
  res.setHeader("X-Veyra-Proxy-Mode", "resource-stream");
  res.status(result.status);
  let closed = false;
  const stopReading = () => { closed = true; try { handle.reader?.cancel().catch(() => {}); } catch {} };
  const abort = () => { stopReading(); if (!res.writableEnded) res.destroy(); };
  const onClose = () => { if (!res.writableFinished) stopReading(); };
  const signal = ctx.record.abort.signal;
  if (signal.aborted) { stopReading(); return sendSessionExpired(req, res, "resource", ctx.sid); }
  signal.addEventListener("abort", abort, { once: true });
  res.on("close", onClose);
  let sentBytes = 0;
  const write = buf => new Promise(resolve => {
    if (closed || res.write(buf)) return resolve();
    const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
    res.once("drain", done); res.once("close", done);
  });
  const writeChunk = async chunk => {
    if (ctx.download && sentBytes + chunk.length > CFG.maxDownloadBytes) {
      stopReading();
      if (res.headersSent) res.destroy();
      else {
        res.removeHeader("Content-Disposition");
        res.removeHeader("Content-Length");
        res.removeHeader("Content-Range");
        res.removeHeader("Content-Type");
        respondError(res, 413, "The upstream response exceeds Veyra's safety limit.", "RESPONSE_TOO_LARGE");
      }
      return;
    }
    sentBytes += chunk.length;
    await write(chunk);
  };
  try {
    if (eventStream) res.flushHeaders();
    for (const chunk of handle.head) {
      if (closed) break;
      await writeChunk(chunk);
    }
    if (handle.reader) {
      while (!closed) {
        const { done, value } = await withTimeout(handle.reader.read(), ctx.bodyTimeoutMs, "Response body timed out.");
        if (done) break;
        // View the reader's chunk in place; Buffer.from(Uint8Array) would copy every media chunk.
        await writeChunk(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } catch {
    stopReading();
    if (!res.writableEnded) res.destroy();
    return;
  } finally {
    signal.removeEventListener("abort", abort);
    res.off("close", onClose);
  }
  if (!res.writableEnded && !res.destroyed) res.end();
}




// Query parameters that belong to Veyra's own request and must never be copied
// onto the target URL. `relay` is the pairing code the app attaches so the
// server knows which relay carries this session; merging it into the target
// appended the code to every outbound request (sites saw it, and it travelled
// into canonical URLs and history), so it is dropped here like `sid`.
// Parameters that steer the proxy itself. `render` and `settle` used to be
// missing here, so asking a relay to render a page also appended `render=1` to
// the destination URL — Google reads the extra parameter as noise, and any site
// with a strict query contract could reject the request outright.
const PROXY_OWN_PARAMS = new Set(["url", "target", "u", "sid", "relay", "from", "download", "veyra_popup", "render", "settle", "settleMs"]);
// Google's search page cannot be plain-fetched from a datacenter or a script:
// it answers /search with a 302 to /sorry/index, then "our systems have detected
// unusual traffic". The same URL in a real browser returns results, so when a
// relay is carrying the session this is a page to render, not to fetch.
function isGoogleSearchUrl(raw) {
  try {
    const url = new URL(String(raw || ""));
    if (!/^https?:$/.test(url.protocol)) return false;
    if (!/^(?:www\.)?google\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(url.hostname)) return false;
    return url.pathname === "/search" && Boolean(String(url.searchParams.get("q") || "").trim());
  } catch {
    return false;
  }
}
function mergeStrayProxyParams(req, canonical) {
  if (!canonical || !req.originalUrl) return canonical;
  let extra;
  try { extra = new URL(req.originalUrl, "http://x").searchParams; } catch { return canonical; }
  let target; try { target = new URL(canonical); } catch { return canonical; }
  const included = new Map();
  for (const [name, value] of target.searchParams) {
    const id = JSON.stringify([name, value]);
    included.set(id, (included.get(id) || 0) + 1);
  }
  let changed = false;
  for (const [k, v] of extra) {
    if (PROXY_OWN_PARAMS.has(k) || /^__veyra/i.test(k)) continue;
    const id = JSON.stringify([k, v]);
    const count = included.get(id) || 0;
    if (count) { included.set(id, count - 1); continue; }
    target.searchParams.append(k, v);
    changed = true;
  }
  return changed ? target.href : canonical;
}

// Compress rewritten text responses (HTML/CSS/JS/JSON) on the way to the
// client. Rewritten pages are routinely hundreds of KB and were previously
// served uncompressed; brotli/gzip cuts the bytes on the wire by ~70-85%,
// which dominates time-to-first-paint for the fast-proxy iframe on slow links.
// Undici already decompresses upstream responses, so this only affects the
// server->client hop.
const PROXY_COMPRESS_MIN_BYTES = 1024;
function proxyCompressibleContentType(contentType) {
  return /text\/html|text\/css|text\/plain|text\/xml|javascript|ecmascript|json|svg|x-component/i.test(String(contentType || ""));
}
const gzipAsync = (buf, opts) => new Promise((resolve, reject) => zlib.gzip(buf, opts, (err, out) => (err ? reject(err) : resolve(out))));
const brotliAsync = (buf, params) => new Promise((resolve, reject) => zlib.brotliCompress(buf, params, (err, out) => (err ? reject(err) : resolve(out))));
async function maybeCompressProxyPayload(req, payload, contentType) {
  if (!payload || !Buffer.isBuffer(payload) || payload.length < PROXY_COMPRESS_MIN_BYTES) return null;
  if (!proxyCompressibleContentType(contentType)) return null;
  const coding = express.request.acceptsEncodings.call(req, "br", "gzip", "identity");
  if (coding === "br") {
    const body = await brotliAsync(payload, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }).catch(() => null);
    if (body && body.length < payload.length) return { body, encoding: "br" };
  }
  if (coding === "gzip") {
    const body = await gzipAsync(payload, { level: 5 }).catch(() => null);
    if (body && body.length < payload.length) return { body, encoding: "gzip" };
  }
  return null;
}
async function proxyRequest(req, res, mode, { formRouting, download: downloadOption = false, forceDownload = false } = {}) {
  const timing = { t0: performance.now() };
  const query = formRouting || req.query;
  let sid = normalizeSessionId(query.sid);
  // A request that carries no session at all (an embedded image, a direct curl)
  // gets a fresh unguessable one rather than a client-chosen id. Ids supplied by
  // the caller must already exist; they are never minted on demand.
  if (!sid) {
    sid = crypto.randomUUID().replaceAll("-", "");
    try { sessionManager.create(sid); } catch {}
    res.setHeader("X-Veyra-Session-ID", sid);
  } else if (!sessionManager.peek(sid) && !sessionManager.checkLimit(sid)) {
    // Deleted is not the same as expired, but it leaves the tab in exactly the
    // same place: a page it cannot load and a session it must replace.
    return sendSessionExpired(req, res, mode, sid, "gone");
  }
  const relayCode = normalizeRelayCode(query.relay);
  if (relayCode && sid && sessionManager.peek(sid)?.relayCode === relayCode) deviceEgress.pairSession(sid, relayCode);
  req.veyraPrivateTraffic = !canCacheSession(sessionManager.peek(sid));
  res.setHeader("Cache-Control", "no-store");
  if (sessionManager.checkLimit(sid)) return sendSessionExpired(req, res, mode, sid);
  // Resource URLs are transport addresses, not crawler deduplication keys.
  // Keep their encoded query and order (e.g. signed media playlist URLs).
  const preserveQuery = mode === "resource";
  const canonical = formRouting?.url || mergeStrayProxyParams(req, firstValidUrl([query.url, query.target, query.u], req.get('Origin') || undefined, { preserveQuery })) || proxyRefererCanonical(req);
  const download = downloadOption === true || forceDownload || String(query.download || "") === "1";
  if (!canonical) {
    // A navigation that arrives without a usable target used to answer with
    // JSON, so the tab showed a raw {"error":"Missing or invalid public HTTP(S)
    // URL."} document and the page it came from was gone. A browser navigation
    // gets a coded page with the request id instead; API callers still get JSON.
    serverLog("warn", "PROXY", `Navigation without a usable target (${mode})`, { requestId: req.veyraRequestId, code: "INVALID_URL" });
    if (wantsHtmlDocument(req)) {
      return sendViewFailurePage(req, res, {
        status: 400, message: "This link did not carry a page address Veyra could open. Go back and try again.",
        publicCode: "INVALID_URL", upstreamCode: null, requestId: req.veyraRequestId
      });
    }
    return respondError(res, 400, "Missing or invalid public HTTP(S) URL.", "INVALID_URL");
  }
  await assertPublicUrl(canonical);
  const accept = proxyAcceptForResource(req, mode);
  const method = req.method.toUpperCase();
  const chatGPTView = mode === "view" && isChatGPTFlowHost(canonical);
  if (chatGPTView) req.veyraChatGptFlow = true;
  const mediaRequest = mode === "resource" && (
    !!req.get("Range") || /video|audio|mpegurl/i.test(accept) || /^(?:video|audio)$/i.test(req.get("Sec-Fetch-Dest") || "")
    || /\.m3u8(?:$|[?#])/i.test(canonical) || /googlevideo\.com/i.test(canonical) || /videoplayback/i.test(canonical)
  );
  if (!safeMethod(method)) return respondError(res, 405, "Unsupported proxy method.", "PROXY_METHOD_NOT_ALLOWED");
  // A site that needs a real browser, opened in relay-only mode, is rendered by
  // the relay's own Chrome: the page request asks for it with render=1 and the
  // host is remembered for the session, so the escaped-path redirect and every
  // link inside the site keep rendering there instead of dropping to a fetch
  // that a challenge wall or a WebGL scene will never survive.
  // A Google search page opened through a relay is rendered on the visitor's
  // own computer even when the client did not ask: fetching it as bytes is what
  // produced the captcha wall. The relay can only do this when it says it can
  // render, so an older program still gets the plain fetch it understands.
  const googleSearchView = isGoogleSearchUrl(canonical) && !!sid
    && relayOnlyFor(sid) && deviceEgress.renderCapable(relayCodeFor(sid));
  const renderView = mode === "view" && method === "GET" && !download && !mediaRequest
    && (String(query.render || "") === "1" || googleSearchView || relayRendersEveryPage(sid) || deviceEgress.renderHostMarked(sid, hostOf(canonical)));
  if (renderView && sid && String(query.render || "") === "1") deviceEgress.markRenderHost(sid, hostOf(canonical));
  // A state-changing request (login, form submit, like, delete) invalidates
  // every cached rendered page for this session.
  // Only mutations that can change what a page renders invalidate the cache.
  // Sites beacon constantly (Wikipedia fires analytics POSTs on every view),
  // and treating those as state changes wiped the cache on every visit.
  if (method !== "GET" && method !== "HEAD" && mutationTouchesView(req, method)) bumpViewCacheGeneration(sid);
  // The 302 redirect is only safe for native-tab requests (same-origin). In
  // the fast-proxy iframe a cross-origin redirect to YouTube's CDN is blocked
  // by the browser, leaving scripts at HTTP 0 and the page stuck on its
  // skeleton. Only emit the redirect when Veyra is not the Referer origin.
  const refererOrigin = (() => { try { const r = String(req.get("Referer") || ""); return r ? new URL(r).origin : ""; } catch { return ""; } })();
  const ytDirectRefererOk = refererOrigin && refererOrigin === (() => { try { return new URL(canonical).origin; } catch { return ""; } })();
  if (mode === "resource" && !download && (method === "GET" || method === "HEAD") && isDirectYoutubeStaticUrl(canonical) && ytDirectRefererOk) {
    res.setHeader("location", canonical);
    res.setHeader("cache-control", req.veyraPrivateTraffic ? "no-store" : "public, max-age=300");
    res.setHeader("x-veyra-direct-asset", "youtube-cdn");
    return res.status(302).end();
  }
  const body = method === "GET" || method === "HEAD" ? undefined : (() => {
    if (Buffer.isBuffer(req.body)) return req.body.length ? req.body : undefined;
    if (req.is("application/x-www-form-urlencoded")) return new URLSearchParams(req.body || {}).toString();
    if (req.is("application/json")) return JSON.stringify(req.body || {});
    return typeof req.body === "string" ? req.body : undefined;
  })();
  if (body && Buffer.byteLength(body) > CFG.maxProxyBodyBytes) return respondError(res, 413, "Proxy request body is too large.", "PROXY_BODY_TOO_LARGE");
  const sourceUrl = (() => { try { const u = new URL(String(query.from || "")); return /^https?:$/.test(u.protocol) ? u.href : ""; } catch { return ""; } })();
  const referrer = sourceUrl || "";
  const sourceOrigin = sourceUrl ? new URL(sourceUrl).origin : "";
  if (sessionManager.checkLimit(sid)) return sendSessionExpired(req, res, mode, sid);
  
  
  
  
  
  if (mode === "view") {
    try {
      const u = new URL(canonical);
      if (/^(?:[a-z0-9-]+\.)?accounts\.google\.com$/i.test(u.hostname) && /\/ServiceLogin/i.test(u.pathname) && (u.searchParams.get("passive") === "true" || u.searchParams.has("uilel"))) {
        res.setHeader("X-Veyra-Soft-Blocked", "passive-signin");
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).type("html").send("<!doctype html><title></title>");
      }
    } catch {}
  }
  const record = sessionManager.touch(sid);
  { const rec = record; const exp = sessionManager.expiresAt(rec); if (exp) res.setHeader("X-Veyra-Session-Expires", new Date(exp).toISOString());
    
    if (rec.prefs?.blockTrackers && isTrackerHost(new URL(canonical).hostname)) {
      rec.blocked = (rec.blocked || 0) + 1;
      res.setHeader("X-Veyra-Blocked", "tracker"); res.setHeader("Cache-Control", "no-store");
      if (mode === "view") return res.status(200).type("html").send("<!doctype html><title></title>");
      return res.status(204).end();
    } }
  // --- Escaped-path serving for top-level pages ---------------------------
  // Location is [LegacyUnforgeable] in every browser, so no in-page shim can
  // make location.pathname report the site's real path while the page lives
  // at /api/view. Apps that parse their own URL (MSN Casual Games extracts
  // the game ID from /<locale>/play/games/<slug>/cg-<id>) then hydrate
  // without their content id and render a blank shell. Send top-level
  // navigations to the escaped path form (origin + the site's real path +
  // search): the escaped-path middleware resolves those back onto the real
  // site, and the page's own code sees its true pathname natively. The
  // target travels in __veyra_url/__veyra_sid params (stripped from the
  // resolved target by resolveEscapedTarget), so the context survives even
  // when third-party cookies are blocked.
  if (mode === "view" && method === "GET" && !download && req.path === "/api/view") {
    const escaped = escapedPathFor(canonical);
    const liveSid = liveSessionId(sid);
    if (escaped && liveSid && documentNavigation(req)) return markEscapedNavigation(req, res, escaped, liveSid);
  }
  // Cached rendered page: replay the fully rewritten HTML instantly. Only
  // plain, non-forced navigations qualify; an explicit no-cache (hard reload),
  // a download, a form postback or a private session always goes upstream.
  const viewCacheRec = sessionManager.peek(sid);
  // A relay session used to be excluded outright, which meant every navigation
  // through the relay paid a full cold render even though the entry is keyed by
  // this session and never shared. Only a relay code that several sessions
  // share is excluded, because its answers are not this session's own.
  const viewCacheRelayShared = !!relayCodeFor(sid, viewCacheRec) && deviceEgress.codeShared(relayCodeFor(sid, viewCacheRec));
  const viewCacheUsable = CFG.viewCacheEnabled && mode === "view" && method === "GET" && !download
    && !formRouting && !!viewCacheRec && !viewCacheRec.incognito && !viewCacheRelayShared
    && !/(?:^|,)\s*(?:no-cache|no-store)\s*(?:,|$)/i.test(String(req.get("Cache-Control") || ""))
    && !/^\s*no-cache\s*$/i.test(String(req.get("Pragma") || ""));
  // Rendering also depends on request-shape inputs the URL itself does not
  // carry: whether this is a top-level document or a frame, and Veyra's own
  // `__veyra_*` opt-in flags. They are part of the key so a page whose
  // treatment differs between those cases is never served across them.
  const viewCacheVariant = [
    String(req.get("Sec-Fetch-Dest") || "").toLowerCase(),
    Object.keys(req.query || {}).filter(k => k.startsWith("__veyra_")).sort()
      .map(k => `${k}=${req.query[k]}`).join("&")
  ].join("|");
  // A background revalidation replays the request with this header: it must
  // skip the read but still write the refreshed copy back.
  const viewRevalidateOnly = String(req.get("x-veyra-revalidate") || "") === "1";
  let viewCacheStoreKey = "";
  if (viewCacheUsable) {
    viewCacheStoreKey = viewCacheKey(sid, canonical, viewCacheVariant);
    const hit = viewRevalidateOnly ? null : viewCacheGet(viewCacheStoreKey, { allowStale: true });
    if (hit) {
      res.setHeader("X-Veyra-Cache", hit.stale ? "view-stale" : "view-hit");
      for (const [k, v] of Object.entries(hit.headers)) res.setHeader(k, v);
      if (hit.stale) {
        res.setHeader("X-Veyra-Cache-Refresh", "1");
        scheduleViewRevalidate(req, viewCacheStoreKey);
      }
      return res.status(hit.status).send(hit.payload);
    }
  }
  // Shared guest tier (see sharedViewCache): only for a visitor with no cookies
  // for this site and no credentials on the request.
  let sharedKey = "";
  let jarBefore = null;
  // A relayed page must never come from the shared tier: that copy was fetched
  // from Veyra's address, and the relay exists so the page comes from the
  // visitor's. The session's own entry above is fine, this cross-session one is
  // not.
  if (viewCacheUsable && !viewRevalidateOnly && !relayOnlyFor(sid, viewCacheRec) && !req.get("Authorization") && (!req.veyraPrivateTraffic || SHARED_VIEW_GUESTS) && !cookieHeader(sid, canonical)) {
    sharedKey = sharedViewKey(req, canonical, viewCacheVariant);
    jarBefore = new Set(sessionManager.peek(sid)?.cookies?.keys() || []);
    const shared = sharedViewGet(sharedKey);
    if (shared) {
      const t0 = performance.now();
      const body = shared.sid === sid ? shared.text : shared.text.split(shared.sid).join(sid);
      let out = Buffer.from(body, "utf8");
      // Shared entries carry no cookies (see the store guard). Earlier builds
      // stored some, so ignore any that remain rather than seeding this
      // visitor's jar from another visitor's upstream session.
      res.setHeader("X-Veyra-Cache", "view-shared");
      for (const [k, v] of Object.entries(shared.headers)) res.setHeader(k, typeof v === "string" && shared.sid !== sid ? v.split(shared.sid).join(sid) : v);
      res.removeHeader("content-encoding");
      res.setHeader("X-Veyra-Session-ID", sid);
      res.vary("Accept-Encoding");
      const compressed = await maybeCompressProxyPayload(req, out, shared.contentType || "text/html").catch(() => null);
      if (compressed) { out = compressed.body; res.setHeader("content-encoding", compressed.encoding); }
      res.setHeader("Server-Timing", `shared;dur=${(performance.now() - t0).toFixed(1)}`);
      return res.status(shared.status).send(out);
    }
  }
  const headers = forwardProxyBrowserHeaders(req, canonical, sourceUrl, mode, {
    accept,
    
    
    ...(req.get("User-Agent") ? { "user-agent": String(req.get("User-Agent")).slice(0, 2000) } : {}),
    ...(req.get("Accept-Language") ? { "accept-language": String(req.get("Accept-Language")).slice(0, 1000) } : {}),
    ...(req.get("Upgrade-Insecure-Requests") ? { "upgrade-insecure-requests": String(req.get("Upgrade-Insecure-Requests")).slice(0, 20) } : {}),
    ...(req.get("Content-Type") ? { "content-type": String(req.get("Content-Type")).slice(0, 500) } : {}),
    ...(req.get("Authorization") ? { authorization: String(req.get("Authorization")).slice(0, 20000) } : {}),
    ...(req.get("Range") ? { range: String(req.get("Range")).slice(0, 200) } : {}),
    ...(referrer ? { referer: referrer } : {}),
    
    // Origin for site API calls: on the real site, a cross-origin XHR/fetch
    // always carries the page's Origin (PolyTrack's vps.kodub.com backend
    // 403s the request without it, hanging the game on its loading screen).
    // Through the proxy the call is same-origin, so the browser sends no
    // Origin on GET — synthesize what the real site would have sent
    // whenever the target lives on another origin, and rewrite any Origin
    // the browser did attach (it names the proxy origin, not the site).
    ...(sourceOrigin && (() => {
      let targetOrigin = "";
      try { targetOrigin = new URL(canonical).origin; } catch {}
      const browserSentOrigin = !!String(req.get("Origin") || "").trim();
      const xhrLike = String(req.get("Sec-Fetch-Dest") || "").toLowerCase() === "empty";
      const crossOriginCall = !!targetOrigin && sourceOrigin !== targetOrigin;
      return method !== "GET" && method !== "HEAD" || browserSentOrigin || (xhrLike && crossOriginCall);
    })() ? { origin: sourceOrigin } : {})
  });
  const limitForContentType = (ct) => {
    const type = String(ct || "").toLowerCase();
    if (isHlsPlaylistType(type) || type.includes("text/html") || type.includes("application/xhtml") || type.includes("text/css") || /javascript|ecmascript|json|xml|x-component|react-server/i.test(type)) return CFG.maxProxyTextBytes;
    if (type.startsWith("image/") || type.includes("svg")) return CFG.maxProxyImageBytes;
    if (type.startsWith("video/") || type.startsWith("audio/") || type.includes("application/pdf")) return CFG.maxProxyMediaBytes;
    return CFG.maxProxyOtherBytes;
  };
  try {
    const browserPriority = mode === "view" ? 1000 : (looksLikeApiResource(canonical, accept, method) ? 980 : (/css|javascript|font|svg/i.test(accept) ? 900 : /image/i.test(accept) ? 800 : 700));
    const isNextRsc = /text\/x-component|text\/x-react-server-components/i.test(String(accept || "")) || !!req.get("RSC") || !!req.get("Next-Router-State-Tree") || !!req.get("Next-Action") || !!req.get("Next-Url");
    const requestLimit = mediaRequest ? CFG.maxProxyMediaBytes : (looksLikeApiResource(canonical, accept, method) || isNextRsc ? CFG.proxyApiBodyBytes : CFG.maxProxyBodyBytes);
    // googlevideo URLs are signed and commonly IP-bound. Retrying a 403
    // cannot change that decision and only doubles queue pressure.
    const signedYoutubeMedia = mediaRequest && /(?:googlevideo\.com|videoplayback)/i.test(canonical);
    const retries = chatGPTView || signedYoutubeMedia || !["GET", "HEAD", "OPTIONS"].includes(method) ? 0 : (mediaRequest ? 1 : (looksLikeApiResource(canonical, accept, method) || isNextRsc ? CFG.proxyApiRetries : CFG.maxRetries));
    const requestUserAgent = (req.get("User-Agent") ? String(req.get("User-Agent")).slice(0, 2000) : "");
    // m.youtube.com must be fetched with a mobile UA. Otherwise YouTube serves the
    // desktop build, its client JS sees the mobile URL + desktop build mismatch and
    // appends ?app=desktop&themeRefresh=1, Veyra's virtualPageUrl pins the URL back to
    // m.youtube.com, and the page reloads forever on its skeleton.
    const mobileYoutubeRequest = (() => { try { return /^m\.youtube\.com$/i.test(new URL(canonical).hostname); } catch { return false; } })();
    const effectiveUserAgent = mobileYoutubeRequest ? "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" : (sessionManager.chromiumUaFor(sid, canonical) || requestUserAgent);
    const hasAuthorization = hasCredentialRequestHeaders(headers);
    const bodyTimeoutMs = mediaRequest ? CFG.mediaBodyTimeoutMs : (chatGPTView ? Math.min(CFG.bodyTimeoutMs, 8000) : CFG.bodyTimeoutMs);
    let result = await browserScheduler.request(null, () => {
      if (record.abort.signal.aborted || sessionManager.checkLimit(sid)) throw Object.assign(new Error("Session deleted."), { code: "SESSION_EXPIRED" });
      const fetchView = extra => fetchCached(canonical, { method, headers, body, referrer, preserveQuery, sessionId: sid, requestId: req.veyraRequestId, userAgent: effectiveUserAgent || undefined, limit: requestLimit, retries, limitForContentType, noCache: download || method !== "GET" || mediaRequest || hasAuthorization || isNextRsc || renderView, timeout: mediaRequest ? CFG.mediaRequestTimeoutMs : (chatGPTView ? Math.min(CFG.requestTimeoutMs, 8000) : CFG.requestTimeoutMs), bodyTimeoutMs, streamOversize: mode === "resource", passthroughBinary: mode === "resource" && !download && CFG.proxyPassthroughBinary, passthroughEventStream: mode === "resource" && !download, secFetchDest: String(req.get("Sec-Fetch-Dest") || ""), ...(renderView ? { render: true, settleMs: 2000 } : {}), ...extra });
      // Relay Chromium + Relay Proxy: if the computer's browser cannot render
      // this page, the same relay fetches it as plain bytes instead of failing.
      if (!renderView || relayPageEngineFor(sid) !== "relay-both") return fetchView({});
      return fetchView({}).catch(error => {
        if (record.abort.signal.aborted || error?.code === "SESSION_EXPIRED") throw error;
        return fetchView({ render: undefined, settleMs: undefined });
      });
    }, { priority: browserPriority + (mediaRequest ? 30 : 0), host: hostOf(canonical), signal: record.abort.signal });
  // Some HLS CDNs reject synthetic page headers with a non-standard 471 and
  // an empty body. Retry only an un-ranged playlist once without referrer and
  // origin; never alter the signed URL or relax segment/range handling.
  let media471Fallback = false;
  const hls471 = mediaRequest && result.status === 471 && !req.get("Range")
    && (isHlsPlaylistType(result.contentType) || /\.m3u8(?:$|[?#])/i.test(canonical))
    && !signedYoutubeMedia && (method === "GET" || method === "HEAD");
  if (hls471) {
    const retryHeaders = new Headers(headers);
    retryHeaders.delete("referer");
    retryHeaders.delete("origin");
    const retryResult = await browserScheduler.request(null, () => fetchCached(canonical, {
      method, headers: retryHeaders, body, referrer: "", preserveQuery, sessionId: sid, requestId: req.veyraRequestId,
      userAgent: effectiveUserAgent || undefined, limit: requestLimit, retries: 0, limitForContentType,
      noCache: true, timeout: mediaRequest ? CFG.mediaRequestTimeoutMs : CFG.requestTimeoutMs, bodyTimeoutMs,
      streamOversize: mode === "resource", passthroughBinary: mode === "resource" && !download && CFG.proxyPassthroughBinary,
      passthroughEventStream: mode === "resource" && !download
    }), { priority: browserPriority + 31, host: hostOf(canonical), signal: record.abort.signal });
    if (retryResult.status >= 200 && retryResult.status < 300 && (retryResult.body?.length || retryResult.status === 204)) {
      result = retryResult;
      media471Fallback = true;
    }
  }
  // The CDN refused a signed playlist the page itself handed out. Re-render
  // the embedding page and reuse a signature for the same media path that the
  // CDN does accept; playback otherwise dies right after the ad finishes.
  let mediaTokenRefresh = false;
  if (!media471Fallback && mediaRequest && sourceUrl && !signedYoutubeMedia
    && (method === "GET" || method === "HEAD") && [403, 410, 471].includes(result.status)
    && /\.m3u8(?:$|[?#])/i.test(canonical)) {
    const refreshKey = mediaRefreshKey(sid, canonical);
    try {
      const chosenUrl = refreshKey ? await (async () => {
        const cached = mediaTokenRefreshCache.get(refreshKey);
        if (cached && Date.now() - cached.at < MEDIA_TOKEN_REFRESH_TTL_MS && cached.url && cached.url !== canonical) {
          const probing = await fetchCached(cached.url, {
            method, headers, referrer: sourceUrl, sessionId: sid, requestId: req.veyraRequestId,
            userAgent: effectiveUserAgent || undefined, limit: requestLimit, retries: 0, limitForContentType,
            noCache: true, timeout: CFG.mediaRequestTimeoutMs, bodyTimeoutMs: CFG.mediaBodyTimeoutMs
          }).catch(() => null);
          if (probing && probing.status >= 200 && probing.status < 300) return cached.url;
        }
        const pending = mediaTokenRefreshInflight.get(refreshKey);
        if (pending) return pending;
        const job = (async () => {
          const pageAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
          const REFRESH_ATTEMPTS = 5;
          for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt += 1) {
            if (record.abort.signal.aborted) return "";
            // Fresh signatures sometimes need a beat: the CDN hands out a
            // scheme it refuses a fraction of a second later. Back off before
            // re-rendering so a second attempt does not replay the same token.
            if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
            const rendered = await browserScheduler.request(null, () => fetchCached(sourceUrl, {
              method: "GET", headers: new Headers({ accept: pageAccept }), sessionId: sid, requestId: req.veyraRequestId,
              userAgent: effectiveUserAgent || undefined, limit: CFG.maxProxyTextBytes, retries: 0,
              noCache: true, timeout: CFG.requestTimeoutMs, bodyTimeoutMs: CFG.bodyTimeoutMs
            }), { priority: browserPriority + 32, host: hostOf(sourceUrl), signal: record.abort.signal }).catch(() => null);
            const html = rendered?.body ? rendered.body.toString("utf8") : "";
            if (!html) continue;
            for (const candidate of harvestMediaCandidates(html, canonical)) {
              const probe = await fetchCached(candidate, {
                method: "GET", headers: new Headers({ accept: "*/*" }), referrer: sourceUrl, sessionId: sid,
                requestId: req.veyraRequestId, userAgent: effectiveUserAgent || undefined, limit: CFG.maxProxyMediaBytes,
                retries: 0, limitForContentType, noCache: true, timeout: CFG.mediaRequestTimeoutMs, bodyTimeoutMs: CFG.mediaBodyTimeoutMs
              }).catch(() => null);
              if (probe && probe.status >= 200 && probe.status < 300 && (isHlsPlaylistType(probe.contentType) || /^\s*#EXTM3U/.test(String(probe.body?.toString("utf8") || "").slice(0, 16)))) return candidate;
            }
          }
          return "";
        })();
        mediaTokenRefreshInflight.set(refreshKey, job);
        try { return await job; } finally { mediaTokenRefreshInflight.delete(refreshKey); }
      })() : "";
      if (chosenUrl) {
        const refreshed = await fetchCached(chosenUrl, {
          method, headers, body, referrer: sourceUrl, preserveQuery, sessionId: sid, requestId: req.veyraRequestId,
          userAgent: effectiveUserAgent || undefined, limit: requestLimit, retries: 0, limitForContentType,
          noCache: true, timeout: mediaRequest ? CFG.mediaRequestTimeoutMs : CFG.requestTimeoutMs, bodyTimeoutMs,
          streamOversize: mode === "resource", passthroughBinary: mode === "resource" && !download && CFG.proxyPassthroughBinary,
          passthroughEventStream: mode === "resource" && !download
        });
        if (refreshed && refreshed.status >= 200 && refreshed.status < 300) {
          result = refreshed;
          mediaTokenRefresh = true;
          if (refreshKey) mediaTokenRefreshCache.set(refreshKey, { url: chosenUrl, at: Date.now() });
        } else if (refreshKey) {
          // The token we picked was refused too; drop it so the next request
          // harvests a fresh set instead of replaying a dead signature.
          mediaTokenRefreshCache.delete(refreshKey);
        }
      }
    } catch {}
  }

  timing.upstream = performance.now();
  const streamable = mode === "resource" || !/html|xhtml/i.test(String(result.contentType || ""));
  // Stream binary resources straight through — no full-resource buffering.
  const eventStream = mode === "resource" && !download && isProxyEventStream(result.contentType);
  const streamNow = result.stream && (result.tooLarge || result.passthrough) && streamable
    && (CFG.proxyStreamOversize || eventStream) && !(download && result.bytes > CFG.maxDownloadBytes);
  if (streamNow) {
    if (/javascript|ecmascript/i.test(result.contentType || "")) noteScriptDir(sid, result.finalUrl || canonical);
    return streamOversizeResponse(req, res, result, { canonical, sid, download, record, private: !!req.veyraPrivateTraffic || !!hasAuthorization || !!cookieHeader(sid, canonical), bodyTimeoutMs: eventStream ? Math.max(bodyTimeoutMs, 60_000) : bodyTimeoutMs });
  }
  if (result.stream) result.stream.cancel();
  if (result.tooLarge || (download && result.bytes > CFG.maxDownloadBytes)) return respondError(res, 413, "The upstream response exceeds Veyra's safety limit.", "RESPONSE_TOO_LARGE");
  const responseCacheControl = String(result.cacheControl || "").toLowerCase();
  const retryAfter = proxyRetryAfter(result);
  if (retryAfter) res.setHeader("Retry-After", retryAfter);
  if (result.allow) res.setHeader("Allow", result.allow);
  const responseVary = String(result.vary || "").toLowerCase();
  const requestHasAuth = hasAuthorization;
  const privateResponse = /(?:^|[\s,])(?:private|no-store)(?:[=\s,]|$)/i.test(responseCacheControl) || /(?:^|[\s,])cookie(?:[\s,]|$)/i.test(responseVary);
  const staticResource = mode === "resource" && !download && !result.setCookieHeader && !requestHasAuth && !privateResponse && !cookieHeader(sid, canonical) && /^(?:text\/css|application\/(?:javascript|x-javascript)|text\/javascript|image\/|font\/)/i.test(result.contentType || "");
  const upstreamHeaders = {
    "content-type": result.contentType || (mode === "view" ? "text/html; charset=utf-8" : "application/octet-stream"),
    "cache-control": req.veyraPrivateTraffic || download || !staticResource ? "no-store" : `private, max-age=${staticAssetMaxAge(result.cacheControl) || 600}`,
    ...(download ? { "content-disposition": `attachment; filename="${safeDownloadFilename(result.finalUrl || canonical, result.contentType)}"` } : {}),
    // Mirror the upstream's own nosniff decision instead of forcing it on:
    // CDNs that serve scripts as binary/octet-stream without nosniff rely on
    // the browser executing them anyway (see fetchBuffer's note).
    ...(result.xContentTypeOptions ? { "x-content-type-options": result.xContentTypeOptions } : {}),
    "referrer-policy": mode === "view" ? "same-origin" : "no-referrer",
    ...(result.allow ? { allow: result.allow } : {}),
    ...(result.contentRange ? { "content-range": result.contentRange } : {}),
    ...(result.acceptRanges ? { "accept-ranges": result.acceptRanges } : {})
  };
  const partial = result.status === 206 || !!result.contentRange;
  const mayTransform = !download && !partial && method !== "HEAD" && ![204, 205, 304].includes(result.status);
  const challenge = mode === "view" && mayTransform ? detectChallenge(result.body.toString("utf8"), result.contentType, result.status, { server: result.serverHeader, "cf-mitigated": result.cfMitigated, finalUrl: result.finalUrl }) : null;
  if (challenge) {
    // Google's captcha wall can never be completed through a proxy, so it
    // keeps its card (with the alternative-search links). Every other
    // security/bot-verification page is passed through as-is: the site's own
    // check runs in the fast-proxy frame — Veyra neither solves nor weakens
    // it — and when the site's check passes and redirects, the fast proxy
    // follows the redirect and the site loads fully instead of being
    // replaced by an interstitial card.
    if (challenge.type === "unusual-traffic") {
      res.setHeader("X-Veyra-Challenge", "true");
      res.setHeader("X-Veyra-Canonical-URL", canonical);
      return res.status(200).type("html").send(challengeFallbackHtml(canonical, challenge, sid, requestOrigin(req)));
    }
    res.setHeader("X-Veyra-Challenge", String(challenge.type || "security-verification"));
  }
  // A site's bot protection can also answer a proxied *asset* with its block
  // page instead of the file (poxel.io's Unity payload is the canonical case:
  // the page paints, the game data 403s, and the page silently stalls at
  // "93%"). Before telling the visitor the site refused its own files, ask for
  // the file the way the page itself would: a bare proxied GET of a script or
  // a wasm payload often carries no Referer and no Sec-Fetch-* trio, and bot
  // protection scores exactly that shape as a bot. One browser-shaped retry
  // turns most of these refusals into the file the loader is waiting for, and
  // only a refusal that survives it is reported.
  // A relayed refusal is not automatically final: poxel.io's Cloudflare scores a
  // bare relayed GET of /Build/*.loader.js as a bot and answers "Access denied",
  // while the very same relay fetches the page and its framework payload fine.
  // The retry must stay on the relay (never Veyra's address — that is the whole
  // point of a relay), so a relayed refusal gets the same browser-shaped second
  // attempt, through the same relay, that a proxied one gets.
  // A file a relay already spent a minute and 25 MB trying to deliver is not
  // asked for again on the next request: the page reloads, the loader re-asks,
  // and every ask used to start the whole lift again. Five minutes is short
  // enough that a clearance earned later is still used.
  const refusalKey = `${sid}|${canonical}`;
  const refusalAt = Number(relayAssetRefusals.get(refusalKey) || 0);
  if (refusalAt && Date.now() - refusalAt > 5 * 60_000) relayAssetRefusals.delete(refusalKey);
  const recentlyRefused = !!refusalAt && Date.now() - refusalAt <= 5 * 60_000;
  const assetRetryAllowed = !recentlyRefused &&
    (result.viaDevice || !relayActiveFor(sid, sessionManager.peek(sid)));
  const blockedAsset = mode === "resource" && !download && assetRetryAllowed &&
    (result.status === 403 || result.status === 503) && /html/i.test(result.contentType || "");
  let assetLifted = false;
  if (blockedAsset) {
    const retryHeaders = new Headers(headers);
    retryHeaders.set("accept", "*/*");
    retryHeaders.delete("accept-language");
    // The page's own origin, not the file's URL: fetchCached writes
    // `referrer` into the Referer header, so passing the canonical asset URL
    // (which is what happened when the request carried no `from`) made the
    // browser-shaped retry look exactly like the hotlink it was meant to stop
    // being, and the block page came back a second time.
    const retryReferrer = (() => {
      try { return new URL(canonical).origin + "/"; } catch { return sourceUrl || ""; }
    })();
    retryHeaders.set("referer", retryReferrer);
    if (!retryHeaders.has("sec-fetch-site")) retryHeaders.set("sec-fetch-site", "same-origin");
    if (!retryHeaders.has("sec-fetch-mode")) retryHeaders.set("sec-fetch-mode", "no-cors");
    // The destination follows the file, not the caller: a Unity loader's fetch()
    // sends `empty` for its own .wasm, which is exactly the shape bot protection
    // scores as "not a browser". The retry says what the file is.
    retryHeaders.set("sec-fetch-dest", assetDestinationFor(canonical));
    // When the refusal came through the relay, the retry goes back through that
    // same relay — a different exit would make the browser-shaped attempt the
    // visitor never asked for.
    const retryRelayCode = result.viaDevice ? (result.relayCode || relayCodeFor(sid)) : "";
    const retryVia = retryRelayCode && deviceEgress.connected(retryRelayCode)
      ? {
          upstreamFetch: deviceEgress.fetchFor(retryRelayCode), deviceEgress: true,
          to: Math.max(CFG.relayAssetTimeoutMs, CFG.relayTimeoutMs) + 15_000,
          bodyTimeoutMs: Math.max(CFG.relayAssetTimeoutMs, CFG.relayTimeoutMs) + 15_000
        }
      : {};
    const retried = await (app.locals.veyraProxyFetchBuffer || fetchCached)(canonical, {
      method: "GET", headers: retryHeaders, referrer: retryReferrer,
      sessionId: sid, requestId: req.veyraRequestId,
      userAgent: sessionManager.chromiumUaFor(sid, canonical) || String(req.get("User-Agent") || "").slice(0, 2000) || undefined,
      limit: CFG.maxProxyBodyBytes, retries: 0, noCache: true,
      timeout: retryVia.to || CFG.requestTimeoutMs, bodyTimeoutMs: CFG.bodyTimeoutMs,
      ...retryVia
    }).catch(() => null);
    if (retried && retried.status >= 200 && retried.status < 300 && !/html/i.test(retried.contentType || "")) {
      result = retried;
      assetLifted = true;
      relayAssetRefusals.delete(refusalKey);
      res.setHeader("X-Veyra-Asset-Lifted", "browser-shaped");
    } else if (result.viaDevice) {
      relayAssetRefusals.set(refusalKey, Date.now());
    }
  }
  // Still refused: only a page-critical file (a script, engine payload, data
  // archive or stylesheet) stops the page from working. A refused image, font
  // or tracker is cosmetic, and reporting it covered a working page with an
  // error strip.
  const refusedCritical = blockedAsset && !assetLifted && result.status !== 304 &&
    (result.status === 403 || result.status === 503) && /html/i.test(result.contentType || "") &&
    !isCosmeticAsset(canonical, headers);
  if (refusedCritical) {
    res.setHeader("X-Veyra-Challenge", "resource-blocked");
    res.setHeader("X-Veyra-Canonical-URL", canonical);
  }
  if (mode === "view" && mayTransform && /html/i.test(result.contentType) && googleProxySearchQuery(canonical) &&
      googleProxySearchQuery(result.finalUrl || canonical) &&
      /<a\b[^>]*href=["'](?:https:\/\/(?:www\.)?google\.(?:com|co\.uk|co\.in))?\/httpservice\/retry\/enablejs(?:[?"'])/i.test(result.body.toString("utf8", 0, 30000))) {
    // Google answers a search only to a JavaScript client: every server-side
    // fetch gets this enable-JS page instead of results, and the proxy cannot
    // run Google's bundle on the visitor's behalf. Putting a card here said why
    // the search could not work; sending the tab to Google makes the search
    // work, which is what the card's own "open directly" link was for.
    const googleTarget = googleProxySearchQuery(result.finalUrl || canonical) ? (result.finalUrl || canonical) : canonical;
    // A 302 into Google only works for a top-level navigation. Google refuses
    // framing (X-Frame-Options/CSP), so the same redirect inside the fast-proxy
    // iframe is killed by the browser and the frame shows a blank
    // chrome-error page — the tab looks dead with no explanation. A framed read
    // gets the card instead, whose "open directly" action asks the app for a
    // real tab, which Google will load. The card cannot complete the search in
    // place, but a blank frame could not either.
    if (framedNavigation(req)) {
      res.setHeader("X-Veyra-Challenge", "google-search-interstitial");
      res.setHeader("X-Veyra-Canonical-URL", canonical);
      res.setHeader("x-veyra-direct-google", "framed");
      res.setHeader("cache-control", "no-store");
      // A relay renders the search in the visitor's own Chromium, which is the
      // one way a Google search works inside the frame. Offer it when none is
      // attached; when one is attached but still returned Google's enable-JS
      // page, there is nothing left to offer and the card just explains.
      const relayOffer = !relayActiveFor(sid);
      // The card must stay put. Every other challenge page asks the app to hand
      // the tab to Chromium the moment it loads (auto:true), which on a Google
      // search meant the card appeared and the tab was pulled away to google.com
      // before the relay command could be pasted. The Chromium button is still
      // there for anyone who wants it, as a deliberate click.
      return res.status(200).type("html").send(challengeFallbackHtml(googleTarget, { type: "google-search-interstitial", relayOffer, autoHandoff: false }, sid, requestOrigin(req)));
    }
    res.setHeader("x-veyra-direct-google", "enablejs");
    res.setHeader("cache-control", "no-store");
    return res.redirect(302, googleTarget);
  }
  // Same safety fix as the early 302: only redirect when the Referer origin
  // matches YouTube itself (native tab). Fast-proxy iframes must receive the
  // bundle inline so cross-origin redirects are not blocked.
  const ytDirectRefererOk = (() => { try { const r = String(req.get("Referer") || ""); return r ? new URL(r).origin === new URL(result.finalUrl || canonical).origin : false; } catch { return false; } })();
  if (mode === "resource" && !download && result.status >= 200 && result.status < 300 && shouldDirectYoutubeStaticAsset(result.finalUrl || canonical, result.contentType) && ytDirectRefererOk) {
    res.setHeader("location", result.finalUrl || canonical);
    res.setHeader("cache-control", req.veyraPrivateTraffic ? "no-store" : "public, max-age=300");
    res.setHeader("x-veyra-direct-asset", "youtube-cdn");
    return res.status(302).end();
  }
  if (mode === "resource" && /javascript|ecmascript/i.test(result.contentType || "")) noteScriptDir(sid, result.finalUrl || canonical);
  let payload = result.body;
  let fullPageEnhanced = false;
  timing.rewriteStart = performance.now();
  try {
    if (mayTransform && mode === "view" && (/html|xhtml|^$/.test(result.contentType.toLowerCase()))) {
      
      
      
      
      
      
      const pageUrl = virtualPageUrl(canonical, result.finalUrl || canonical);
      const html = payload.toString("utf8");
      const enhanced = fullPage.enhanceFullPage(html, pageUrl);
      if (enhanced.enhanced) { payload = Buffer.from(enhanced.html, "utf8"); fullPageEnhanced = true; }
      let watchPlayer = null;
      if (req.query.__veyra_youtube_inline === "1" && method === "GET" && result.status === 200
        && !result.truncated && !challenge && !record.incognito && liveSessionId(sid)
        && !vpnManager.requiresVpnForSession(sid) && documentNavigation(req)) {
        const requestedVideo = watchVideo(canonical);
        const finalVideo = watchVideo(result.finalUrl || canonical);
        if (requestedVideo && finalVideo?.videoId === requestedVideo.videoId && !youtubeCompat.classifyWatchPageBlock(html)) {
          const check = app.locals.veyraYoutubeWatchEligibility || youtubeEligibility;
          if (await check(requestedVideo.videoId) === "ready" && !res.destroyed && !record.abort.signal.aborted
            && !vpnManager.requiresVpnForSession(sid)) watchPlayer = requestedVideo;
        }
      }
      const rewritten = await rewriteOffThread("rewriteHtml", payload.toString("utf8"), [pageUrl, sid, watchPlayer], rewriteHtml);
      payload = Buffer.from(challenge ? rewritten : announceProxyStatus(rewritten, result.status, pageUrl, sid), "utf8");
    }
    else if (mayTransform && mode === "resource" && result.contentType.toLowerCase().includes("text/css")) payload = Buffer.from(await rewriteOffThread("rewriteCss", payload.toString("utf8"), [result.finalUrl || canonical, sid], rewriteCssText), "utf8");
    else if (mayTransform && mode === "resource" && /javascript|ecmascript/.test(result.contentType.toLowerCase()) && !shouldSkipYoutubeStaticJsRewrite(result.finalUrl || canonical, result.contentType)) {
      payload = Buffer.from(await rewriteOffThread("rewriteJs", payload.toString("utf8"), [result.finalUrl || canonical, sid], rewriteJsText), "utf8");
      // Worker scripts (physics/AI simulation bundles) resolve their own
      // subresources (importScripts, WASM) against the proxy URL, which 404s
      // on the proxy origin. Prepend the worker-scope prelude so worker-side
      // fetch/XHR/importScripts re-anchor onto the real site.
      const workerDest = /^(?:worker|sharedworker)$/.test(String(req.get("Sec-Fetch-Dest") || "").toLowerCase());
      if (workerDest) payload = Buffer.from(workerScopePrelude(result.finalUrl || canonical, sid) + payload.toString("utf8"), "utf8");
    }
    else if (mayTransform && method === "GET" && mode === "resource" && result.status === 200
      && (isHlsPlaylistType(result.contentType) || /dash\+xml/i.test(result.contentType))) {
      payload = Buffer.from(await rewriteOffThread("rewriteMedia", payload.toString("utf8"), [result.finalUrl || canonical, sid, sourceUrl], rewriteMediaManifest), "utf8");
    }
  } catch (rewriteErr) {
    
    
    
    
    if (!req.veyraPrivateTraffic) recordRewriteFailure(result.finalUrl || canonical, mode, rewriteErr);
    payload = result.body;
  }
  timing.rewriteEnd = performance.now();
  timing.plain = payload;
  if (mayTransform && method === "GET" && proxyCompressibleContentType(result.contentType || (mode === "view" ? "text/html" : ""))) {
    res.vary("Accept-Encoding");
    const compressed = await maybeCompressProxyPayload(req, payload, result.contentType || (mode === "view" ? "text/html" : "")).catch(() => null);
    if (compressed) {
      payload = compressed.body;
      res.setHeader("content-encoding", compressed.encoding);
    }
  }
  {
    // Server-Timing: where a proxied response spent its time (upstream fetch,
    // HTML/CSS/JS rewrite, compression). Visible in devtools and to curl.
    const now = performance.now();
    const up = Math.max(0, (timing.upstream || timing.t0) - timing.t0);
    const rw = Math.max(0, (timing.rewriteEnd || now) - (timing.rewriteStart || now));
    const cp = Math.max(0, now - (timing.rewriteEnd || now));
    res.setHeader("Server-Timing", `upstream;dur=${up.toFixed(1)}, rewrite;dur=${rw.toFixed(1)}, compress;dur=${cp.toFixed(1)}, total;dur=${(now - timing.t0).toFixed(1)}`);
  }
  for (const [k,v] of Object.entries(upstreamHeaders)) if (v) res.setHeader(k, v);
  // The global shield middleware pre-set nosniff on every response. Proxied
  // resources must mirror the UPSTREAM's decision instead: CDNs serving
  // scripts as binary/octet-stream without nosniff rely on the browser
  // executing them anyway, and forcing nosniff makes Chrome refuse them.
  if (!result.xContentTypeOptions) res.removeHeader("x-content-type-options");
  const exposedCanonical = mode === "view" ? virtualPageUrl(canonical, result.finalUrl || canonical) : (result.finalUrl || canonical);
  if (record.abort.signal.aborted || sessionManager.checkLimit(sid)) return sendSessionExpired(req, res, mode, sid);
  res.setHeader("X-Veyra-Canonical-URL", exposedCanonical);
  res.setHeader("X-Veyra-Session-ID", sid);
  res.setHeader("X-Veyra-Content-Type", result.contentType || "application/octet-stream");
  res.setHeader("X-Veyra-Proxy-Mode", mode);
  if (media471Fallback) res.setHeader("X-Veyra-Media-Retry", "hls-471-header-policy");
  else if (mediaTokenRefresh) res.setHeader("X-Veyra-Media-Retry", "hls-token-refresh");
  if (fullPageEnhanced) res.setHeader("X-Veyra-Full-Page", "1");
  if (result.etag) res.setHeader("ETag", result.etag);
  if (result.lastModified) res.setHeader("Last-Modified", result.lastModified);
  const transformedText = (mode === "view" && /html|xhtml|^$/i.test(result.contentType || "")) || (mode === "resource" && /(?:text\/css|javascript|ecmascript)/i.test(result.contentType || ""));
  if (method === "HEAD") {
    // The GET representation may be rewritten. Preserve the origin's size
    // only when it describes the same representation this proxy would serve.
    if ((download || partial || !transformedText) && /^\d+$/.test(result.contentLength || "") && ![204, 205, 304].includes(result.status)) res.setHeader("Content-Length", result.contentLength);
    return res.status(result.status).end();
  }
  
  
  if (!transformedText && !result.truncated) {
    const outLength = payload && payload.length ? payload.length : Number(result.contentLength) || 0;
    if (outLength) res.setHeader("content-length", outLength);
  }
  if (viewCacheStoreKey && result.status === 200 && !result.truncated && !result.tooLarge
    && !challenge && /html|xhtml/i.test(result.contentType || "")
    && !res.getHeader("X-Veyra-Challenge") && !res.getHeader("X-Veyra-Soft-Blocked")) {
    const stored = {};
    for (const [k, v] of Object.entries(res.getHeaders())) {
      if (VIEW_CACHE_SKIP_HEADERS.has(String(k).toLowerCase())) continue;
      if (v !== undefined && v !== null) stored[k] = v;
    }
    viewCachePut(viewCacheStoreKey, { status: result.status, payload, headers: stored, size: payload.length });
    if (sharedKey && timing.plain && (!req.veyraPrivateTraffic || SHARED_VIEW_GUESTS)) {
      const session = sessionManager.peek(sid);
      const gained = new Map();
      if (session?.cookies) for (const [k, c] of session.cookies) if (!jarBefore?.has(k)) gained.set(k, { ...c });
      const text = timing.plain.toString("utf8");
      // Upstream Set-Cookie never reaches `res`, so checking that header was
      // always true. A response that established upstream state (cart, token in
      // the HTML) must not be shared: one visitor's session would be grafted
      // onto the next.
      if (gained.size === 0 && text.includes(sid)) {
        // The shared copy stores plain text, so drop content-encoding from its
        // header set only. Deleting it from `stored` in place also stripped the
        // header from the per-session view cache entry, whose payload stays
        // gzipped — every cache hit then shipped gzip bytes labelled text/html.
        const sharedHeaders = { ...stored };
        for (const k of Object.keys(sharedHeaders)) if (k.toLowerCase() === "content-encoding") delete sharedHeaders[k];
        sharedViewPut(sharedKey, { status: result.status, text, sid, headers: sharedHeaders, cookies: new Map(), contentType: result.contentType, size: text.length });
      }
    }
  }
  res.status(result.status).send(payload);
  // A prefetch warms the document only. The click still loads the page's own
  // assets, and warming them ahead of a page nobody opened spends the visitor's
  // bandwidth — on a relay that is their home uplink, not ours.
  if (!req.veyraPrefetch && mode === "view" && !req.veyraPrivateTraffic && CFG.sessionCacheEnabled && !result.truncated && !result.tooLarge && /html|xhtml|^$/i.test(result.contentType || "")) {
    if (shouldWarmPageResources(result.finalUrl || canonical)) {
      void warmPageResources(result.body.toString("utf8"), result.finalUrl || canonical, sid);
    }
  }
  } catch (error) {
    if (!res.headersSent && (record.abort.signal.aborted || error.code === "SESSION_EXPIRED")) return sendSessionExpired(req, res, mode, sid);
    throw error;
  }
}

app.get("/api/form-get/:target/:sid", async (req, res) => {
  try {
    const target = normalizeUrl(decodePathToken(req.params.target || ""));
    if (!target) return respondError(res, 400, "Invalid Veyra GET form target.", "INVALID_FORM_TARGET");
    await assertPublicUrl(target);
    const u = new URL(target);
    
    
    
    const incoming = new URL(req.originalUrl, "http://veyra.invalid").searchParams;
    for (const [key, value] of incoming) u.searchParams.append(key, value);
    await proxyRequest(req, res, "view", { formRouting: {
      url: u.href,
      sid: decodePathToken(req.params.sid || ""),
      from: proxiedPageFromReferer(req)?.pageUrl || ""
    } });
  } catch (e) {
    respondError(res, 502, `Veyra could not submit this form: ${e.message}`, "PROXY_FORM_GET_ERROR", { requestId: req.veyraRequestId });
  }
});
// --- Navigation prefetch ---------------------------------------------------
// A pointer resting on a link is the earliest honest signal that a page is
// about to be opened. Prefetching on it turns the wait after the click into
// work that already happened, and it is the same win for every exit: the page
// is rendered through whichever transport the session uses (direct, VPN or the
// visitor's relay), so a relay-only session does not pay a cold fetch either.
//
// The page cannot do this itself. A frame's `fetch()` carries
// `Sec-Fetch-Dest: empty`, and the rendered-page cache is keyed by that header
// because a page rendered as a frame is not necessarily the same page rendered
// as a top-level document. Veyra Browser's own new-tab prefetch had exactly
// this bug: it warmed a key no navigation ever reads. So the endpoint replays
// the request server-side with the dest the navigation will really send, and
// the click finds its key already filled.
const PREFETCH_SKIP_PATH = /(?:^|\/)(?:log-?out|sign-?out|signout|delete|remove|unsubscribe|checkout|basket|cart|payment|purchase)(?:[/?#._-]|$)/i;
const prefetchBudgets = new Map(); // sid -> { at, used, inflight }
function prefetchSlot(sid) {
  const now = Date.now();
  let slot = prefetchBudgets.get(sid);
  if (!slot) {
    slot = { at: now, used: 0, inflight: 0 };
    prefetchBudgets.set(sid, slot);
  } else if (now - slot.at > CFG.prefetchWindowMs) {
    slot.at = now; slot.used = 0;
  }
  if (prefetchBudgets.size > 4000) {
    for (const [key, value] of prefetchBudgets) if (now - value.at > CFG.prefetchWindowMs) prefetchBudgets.delete(key);
  }
  return slot;
}
// Only a page that could be opened is worth warming: an href that changes
// state (log out, empty the basket) is never prefetched, because a prefetch is
// a GET the visitor did not ask for.
function prefetchTarget(value, from) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 2048) return "";
  let url;
  try { url = new URL(raw, from || undefined); } catch { return ""; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  if (url.username || url.password) return "";
  if (url.href.length > 2048) return "";
  if (PREFETCH_SKIP_PATH.test(url.pathname)) return "";
  return url.href;
}
// The loopback origin is the process's own listener. Tests start the app on an
// ephemeral port, so they point this at it.
function prefetchLoopback() {
  try { const injected = app.locals.veyraLoopbackOrigin; if (typeof injected === "function") return String(injected()); } catch {}
  return `http://127.0.0.1:${PORT}`;
}
async function warmNavigation(sid, target, dest, { ua = "", language = "" } = {}) {
  // The body is drained rather than kept: the render is finished and cached
  // when the last chunk goes, so dropping the stream cancels the work just paid
  // for. Nothing here is sent on to a visitor — there is no visitor yet.
  try {
    const url = `${prefetchLoopback()}/api/view?url=${encodeURIComponent(target)}&sid=${encodeURIComponent(sid)}`;
    const answer = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(CFG.prefetchTimeoutMs),
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        ...(language ? { "accept-language": language } : {}),
        ...(ua ? { "user-agent": ua } : {}),
        "sec-fetch-dest": dest,
        "sec-fetch-mode": "navigate",
        "x-veyra-prefetch": "1"
      }
    });
    await answer.arrayBuffer();
  } catch {}
}
app.post("/api/prefetch", (req, res) => {
  res.setHeader("cache-control", "no-store");
  if (!CFG.prefetchEnabled) return res.status(202).json({ ok: true, queued: 0, skipped: "disabled" });
  const sid = normalizeSessionId(req.body?.sid || req.query?.sid || "");
  const rec = sid ? sessionManager.peek(sid) : null;
  if (!sid || !rec) return respondError(res, 404, "Veyra session not found. Start a new session.", "SESSION_NOT_FOUND");
  // A private session caches nothing, so there is nothing to warm.
  if (sessionManager.checkLimit(sid) || rec.incognito) return res.status(202).json({ ok: true, queued: 0, skipped: "private" });
  // `document` or `iframe`: whichever link shape is in front of the visitor.
  const dest = String(req.body?.dest || "").toLowerCase() === "document" ? "document" : "iframe";
  const from = String(req.body?.from || req.get("referer") || "").slice(0, 2048);
  const list = (Array.isArray(req.body?.urls) ? req.body.urls : [req.body?.url]).slice(0, CFG.prefetchMaxUrls);
  const slot = prefetchSlot(sid);
  const ua = String(req.get("user-agent") || "").slice(0, 300);
  const language = String(req.get("accept-language") || "").slice(0, 120);
  let queued = 0;
  for (const value of list) {
    if (slot.inflight >= 1 || slot.used >= CFG.prefetchPerWindow) break;
    const target = prefetchTarget(value, from);
    if (!target) continue;
    slot.used += 1;
    slot.inflight += 1;
    queued += 1;
    void warmNavigation(sid, target, dest, { ua, language })
      .finally(() => { slot.inflight = Math.max(0, slot.inflight - 1); });
  }
  res.status(202).json({ ok: true, queued });
});
app.get("/api/view", async (req, res) => { try { await proxyViewGet(req, res); } catch (e) {
  
  
  const snapSid = normalizeSessionId(req.query.sid);
  const snapUrl = mergeStrayProxyParams(req, firstValidUrl([req.query.url, req.query.target, req.query.u], req.get('Origin') || undefined)) || proxyRefererCanonical(req);
  if (snapshotStore && CFG.sessionCacheEnabled && canCacheSession(sessionManager.peek(snapSid)) && !sessionManager.checkLimit(snapSid) && snapUrl) {
    const snap = await snapshotStore.get(snapSid, snapUrl);
    if (snap) {
      res.setHeader("X-Veyra-Snapshot", "1");
      res.setHeader("X-Veyra-Fast-Limited", "1");
      res.setHeader("X-Veyra-Canonical-URL", snap.url);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).type("html").send(snap.html);
    }
  }
  const message = e.upstreamMessage || e.message;
  const upstreamCode = e.upstreamCode || networkErrorCode(e) || null;
  const publicCode = e.code === "VPN_KILL_SWITCH" ? "VPN_KILL_SWITCH" : /^UPSTREAM_[A-Z0-9_]+$/.test(String(e.code || "")) ? e.code : "PROXY_VIEW_ERROR";
  if (!req.veyraPrivateTraffic) serverLog("warn", "PROXY", `View failed for ${sanitizeLogUrl(req.query?.url || "")} — ${message}`, { requestId: req.veyraRequestId, code: publicCode, upstreamCode, upstreamPhase: e.upstreamPhase || null, targetHost: e.upstreamHost || hostOf(req.query?.url || "") });
  const failure = { status: e.code === "VPN_KILL_SWITCH" ? 503 : 502, message: `Veyra could not load this page: ${message}`, publicCode, upstreamCode, requestId: req.veyraRequestId };
  if (wantsHtmlDocument(req)) return sendViewFailurePage(req, res, failure);
  respondError(res, failure.status, failure.message, publicCode, { requestId: req.veyraRequestId, legacyCode: "PROXY_VIEW_ERROR", upstreamCode, upstreamPhase: e.upstreamPhase || null });
} });
// A proxied page can issue any normal HTTP request through fetch/XHR. Keep the
// view and resource lanes method-complete so direct API callers and browser
// runtime requests behave identically (including PUT/PATCH/DELETE/HEAD).
const proxyMethods = ["get", "post", "put", "patch", "delete", "head"];
for (const method of proxyMethods) {
  if (method === "get") continue; // GET /api/view has the snapshot fallback above.
  app[method]("/api/view", async (req, res) => {
    try { await proxyRequest(req, res, "view"); }
    catch (e) {
      const message = method === "post" ? `Veyra could not submit this form: ${e.message}` : `Veyra view ${method.toUpperCase()} request failed: ${e.message}`;
      respondError(res, 502, message, method === "post" ? "PROXY_FORM_ERROR" : "PROXY_VIEW_METHOD_ERROR", { requestId: req.veyraRequestId });
    }
  });
}
app.get("/api/resource", async (req, res) => { try { await proxyRequest(req, res, "resource"); } catch (e) {
  const upstreamCode = e.upstreamCode || networkErrorCode(e) || null;
  const code = /^UPSTREAM_[A-Z0-9_]+$/.test(String(e.code || "")) ? e.code : "PROXY_RESOURCE_ERROR";
  respondError(res, e.code === "VPN_KILL_SWITCH" ? 503 : 502, `Veyra resource error: ${e.upstreamMessage || e.message}`, code, { requestId: req.veyraRequestId, upstreamCode, upstreamPhase: e.upstreamPhase || null, targetHost: e.upstreamHost || hostOf(req.query?.url || "") });
} });
app.get("/api/download", async (req, res) => { try { await proxyRequest(req, res, "resource", { download: true }); } catch (e) { if (!res.headersSent) respondError(res, 502, `Veyra download error: ${e.message}`, "DOWNLOAD_ERROR", { requestId: req.veyraRequestId }); } });
app.post("/api/resource", async (req, res) => { try { await proxyRequest(req, res, "resource"); } catch (e) { respondError(res, 502, `Veyra resource request failed: ${e.message}`, "PROXY_RESOURCE_POST_ERROR", { requestId: req.veyraRequestId }); } });
for (const method of ["put","patch","delete","head"]) app[method]("/api/resource", async (req,res)=>{ try { await proxyRequest(req,res,"resource"); } catch(e) { respondError(res,502,`Veyra resource ${method.toUpperCase()} request failed: ${e.message}`,"PROXY_RESOURCE_METHOD_ERROR",{requestId:req.veyraRequestId}); } });
app.options(["/api/view", "/api/resource"], async (req, res) => {
  // Browser CORS preflight is for Veyra itself; do not send its
  // Access-Control-* headers to the target site. A bare OPTIONS request is
  // an actual upstream request and should follow the same proxy contract as
  // GET/POST/PUT/PATCH/DELETE.
  if (req.get("Access-Control-Request-Method")) return res.status(204).end();
  const mode = req.path === "/api/view" ? "view" : "resource";
  try { await proxyRequest(req, res, mode); }
  catch (e) { respondError(res, 502, `Veyra ${mode} OPTIONS request failed: ${e.message}`, "PROXY_OPTIONS_ERROR", { requestId: req.veyraRequestId }); }
});

const OPEN_ENGINE_MODES = new Set(["auto", "proxy", "crawler", "exhaustive", "browser", "combined"]);
function normalizeOpenEngineMode(value) {
  const raw = String(value || "auto").trim().toLowerCase();
  return OPEN_ENGINE_MODES.has(raw) ? raw : "auto";
}
function shouldStartCrawlerForEngineMode(mode) {
  return mode === "auto" || mode === "crawler" || mode === "exhaustive" || mode === "combined";
}

function openJobResponse(job, engineMode) {
  const state = job.started ? "running" : "queued";
  return { jobId: job.id, url: job.root, viewUrl: makeViewUrl(job.root), state, scheduler: state,
    queuePosition: job.queuePosition || 0, engineMode, crawlerEnabled: true };
}
app.post("/api/open", async (req, res) => {
  try {
    const root = normalizeUrl(String(req.body?.url || "")); if (!root) return respondError(res, 400, "Please provide a valid public HTTP(S) URL.", "INVALID_URL");
    const openSid = String(req.body?.sessionId || req.body?.sid || "");
    const engineMode = normalizeOpenEngineMode(req.body?.engineMode);
    if (openSid && sessionManager.checkLimit(openSid)) return respondError(res, 410, "This Veyra session reached its time limit and was deleted.", "SESSION_EXPIRED");
    if (openSid && !canCacheSession(sessionManager.peek(openSid))) {
      req.veyraPrivateTraffic = true;
      return res.set("Cache-Control", "no-store").json({ ok: true, jobId: null, state: "disabled", engineMode, crawlerEnabled: false });
    }
    // A relay-hosted session is loaded by the visitor's own machine; giving the
    // server crawler a go at the same page would fetch it from Veyra's address
    // and can start hosted Chromium, which is exactly what the relay replaces.
    if (openSid && (relayOnlyFor(openSid) || relayActiveFor(openSid))) {
      req.veyraPrivateTraffic = true;
      return res.set("Cache-Control", "no-store").json({ ok: true, jobId: null, state: "disabled", engineMode, crawlerEnabled: false, relayOnly: true });
    }
    await assertPublicUrl(root);
    const crawlerEnabled = shouldStartCrawlerForEngineMode(engineMode);
    const oldId = activeByRoot.get(root); const old = oldId && jobs.get(oldId);
    const pageAccelerator = engineMode !== "exhaustive" && CFG.crawlerPageAccelerator;
    if (crawlerEnabled && old && !old.done && !old.stopRequested && old.pageAccelerator === pageAccelerator) return res.status(202).json(openJobResponse(old, engineMode));
    if (crawlerEnabled && !old && mongoStore.enabled && engineMode !== "exhaustive") {
      const cached = await mongoStore.getLatestCrawlSummary(root);
      if (cached) return res.status(200).json({ ok: true, jobId: null, url: root, viewUrl: makeViewUrl(root), state: "cached", cached: true, cachedAt: cached.finishedAt || cached.createdAt || null, counts: cached.counts || {}, engineMode, crawlerEnabled: true });
    }
    if (openSid && sessionManager.checkLimit(openSid)) return respondError(res, 410, "This Veyra session reached its time limit and was deleted.", "SESSION_EXPIRED");
    if (!crawlerEnabled) return res.status(200).json({ ok: true, jobId: null, url: root, viewUrl: makeViewUrl(root), state: "disabled", engineMode, crawlerEnabled: false });
    
    
    const job = createJob(root, { pageAccelerator });
    if (/^[A-Za-z0-9_-]{16,80}$/.test(openSid)) job.sessionId = openSid;
    let state;
    try { state = scheduleCrawl(job); } catch (e) { return respondError(res, 503, e.message, e.code || "CRAWLER_CAPACITY_BUSY", { maxActiveJobs: effectiveMaxActiveJobs(), queued: crawlQueue.length }); }
    jobs.set(job.id, job); activeByRoot.set(root, job.id);
    jobLog(job, "info", state === "running" ? "Background crawl started." : `Background crawl queued (position ${job.queuePosition}).`);
    res.status(202).json(openJobResponse(job, engineMode));
  } catch (e) { respondError(res, 400, e.message, "OPEN_FAILED"); }
});

app.get("/api/crawl/:id", (req, res) => { const j = jobs.get(req.params.id); if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND"); res.json(publicJob(j)); });
app.post("/api/crawl/:id/stop", (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND");
  if (j.done || j.stopRequested) return res.json({ ok: true });
  j.stopRequested = true;
  j.stopReason = "user";
  j.controller.abort();
  if (!j.started) {
    dequeueCrawl(j); j.done = true; j.finishedAt = now(); j.status = "stopped"; j.statusText = "Removed from queue.";
    return res.json(publicJob(j));
  }
  j.status = "stopping"; j.statusText = "Stopping…"; jobLog(j, "warn", "Stop requested.");
  res.json({ ok: true });
});
app.get("/api/crawl/:id/robots", requireAdmin, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND");
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 48) || 48));
  if (j.robotPool) return res.json(j.robotPool.report(limit));
  if (j.finalRobotReport) return res.json({ ...j.finalRobotReport, robots: j.finalRobotReport.robots.slice(0, limit) });
  res.json({ summary: { logicalRobots: j.robotFleet || CFG.logicalRobots, activeRobots: 0, multitaskingRobots: 0, idleRobots: j.robotFleet || CFG.logicalRobots, queuedRobotTasks: 0, globalPageQueue: j.pageFrontier.size, globalResourceQueue: j.resourceFrontier.size, networkActive: fetchSemaphore.active, networkLimit: CFG.maxActiveFetches, helpRequests: 0, helpAccepted: 0, helpDeclined: 0, helpGiven: 0 }, robots: [], events: [] });
});
app.get("/api/crawl/:id/resources", (req, res) => { const j = jobs.get(req.params.id); if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND"); res.json({ resources: j.resources.map(r => ({ id: r.id, url: r.url, requestedUrl: r.requestedUrl, type: r.type, status: r.status, contentType: r.contentType, bytes: r.bytes, bytesLabel: r.bytesLabel, truncated: r.truncated, sourceId: r.sourceId })) }); });
app.get("/api/crawl/:id/source/:resourceId", async (req, res) => { const j = jobs.get(req.params.id); if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND"); const id = Number(req.params.resourceId); const r = j.resources[id]; if (!r) return respondError(res, 404, "Resource not found.", "RESOURCE_NOT_FOUND"); res.json({ id: r.id, url: r.url, type: r.type, source: await sourceStore.read(j, r) }); });
app.get("/api/crawl/:id/links", (req, res) => { const j = jobs.get(req.params.id); if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND"); const offset = Math.max(0, Number(req.query.offset || 0) || 0); const limit = Math.min(10000, Math.max(1, Number(req.query.limit || 1000) || 1000)); res.json({ total: j.links.length, offset, limit, links: j.links.slice(offset, offset + limit) }); });
app.get("/api/crawl/:id/export", (req, res) => { const j = jobs.get(req.params.id); if (!j) return respondError(res, 404, "Job not found.", "JOB_NOT_FOUND"); res.setHeader("content-type", "application/json; charset=utf-8"); res.setHeader("content-disposition", `attachment; filename="veyra-${j.id}.json"`); res.send(JSON.stringify({ id:j.id, root:j.root, createdAt:j.createdAt, finishedAt:j.finishedAt, status:j.status, counts:j.counts, links:j.links, resources:j.resources.map(r => ({ id:r.id,url:r.url,type:r.type,status:r.status,contentType:r.contentType,bytes:r.bytes,truncated:r.truncated,redirectChain:r.redirectChain })) }, null, 2)); });












function diagNumber(names, fallback, min, max) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) return { name, raw, present: true, effective: fallback, status: "invalid", detail: `"${raw}" is not a number — falling back to default ${fallback}.` };
    const clamped = Math.min(max, Math.max(min, Math.floor(n)));
    if (clamped !== Math.floor(n)) return { name, raw, present: true, effective: clamped, status: "clamped", detail: `${raw} is outside the allowed range ${min}–${max} — using ${clamped}.` };
    return { name, raw, present: true, effective: clamped, status: "set", detail: `Using ${clamped}.` };
  }
  return { name: names[0], raw: undefined, present: false, effective: fallback, status: "default", detail: `Not set — using default ${fallback}.` };
}
function diagBool(names, fallback) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    const norm = String(raw).trim().toLowerCase();
    const known = ["1", "true", "yes", "on", "0", "false", "no", "off"];
    const effective = ["1", "true", "yes", "on"].includes(norm);
    if (!known.includes(norm)) return { name, raw, present: true, effective: fallback, status: "invalid", detail: `"${raw}" isn't a recognized boolean — falling back to default ${fallback}.` };
    return { name, raw, present: true, effective, status: "set", detail: `Using ${effective}.` };
  }
  return { name: names[0], raw: undefined, present: false, effective: fallback, status: "default", detail: `Not set — using default ${fallback}.` };
}
function diagEnum(names, fallback, allowed) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    const norm = String(raw).trim().toLowerCase();
    if (!allowed.includes(norm)) return { name, raw, present: true, effective: fallback, status: "invalid", detail: `"${raw}" isn't one of ${allowed.join(", ")} — falling back to default "${fallback}".` };
    return { name, raw, present: true, effective: norm, status: "set", detail: `Using "${norm}".` };
  }
  return { name: names[0], raw: undefined, present: false, effective: fallback, status: "default", detail: `Not set — using default "${fallback}".` };
}
function diagCsv(names, fallback) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    const list = raw.split(",").map(x => x.trim()).filter(Boolean);
    return { name, raw, present: true, effective: list, status: "set", detail: `Using [${list.join(", ")}].` };
  }
  return { name: names[0], raw: undefined, present: false, effective: fallback, status: "default", detail: `Not set — using default [${fallback.join(", ")}].` };
}
function diagString(names, fallback, secret = false) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined || String(raw).trim() === "") continue;
    return { name, raw: secret ? "(hidden)" : raw, present: true, effective: secret ? "(hidden)" : raw, status: "set", detail: secret ? "A value is set." : `Using "${raw}".` };
  }
  return { name: names[0], raw: undefined, present: false, effective: secret ? "" : fallback, status: fallback ? "default" : "unset", detail: fallback ? `Not set — using default "${fallback}".` : "Not set." };
}

const STATUS_VAR_DEFS = [
  { group: "Core service", key: "port", label: "Port", kind: "number", names: ["PORT"], fallback: 10000, min: 1, max: 65535, note: "Render supplies this automatically; only set it manually for local runs." },
  { group: "Core service", key: "processRole", label: "Process role", kind: "enum", names: ["PROCESS_ROLE"], fallback: "web", allowed: ["web", "worker", "all"] },
  { group: "Core service", key: "logLevel", label: "Log level", kind: "enum", names: ["SERVER_LOG_LEVEL"], fallback: "info", allowed: ["error", "warn", "info", "debug"] },
  { group: "Core service", key: "resourceProfile", label: "Resource profile", kind: "enum", names: ["RESOURCE_PROFILE"], fallback: "auto", allowed: ["auto", "free", "balanced", "high"] },
  { group: "Core service", key: "memoryLimitMb", label: "Memory limit (MB)", kind: "number", names: ["MEMORY_LIMIT_MB"], fallback: detectedMemoryMb() || 0, min: 0, max: 262144 },
  { group: "Frontend / CORS", key: "frontendOrigin", label: "Allowed frontend origin(s)", kind: "csv", names: ["FRONTEND_ORIGIN"], fallback: ["*"] },
  { group: "Frontend / CORS", key: "publicApiOrigin", label: "Public API origin (for rewritten pages)", kind: "string", names: ["PUBLIC_API_ORIGIN"], fallback: "" },
  { group: "Frontend / CORS", key: "userAgent", label: "Crawler user agent", kind: "string", names: ["VEYRA_USER_AGENT"], fallback: "VeyraBrowseCrawler/8.0 (+https://github.com/)" },
  { group: "Frontend / CORS", key: "proxyHttp2", label: "Upstream HTTP/2 transport", kind: "boolean", names: ["PROXY_HTTP2"], fallback: "true" },
  { group: "Crawler concurrency", key: "logicalRobots", label: "Logical crawler robots", kind: "number", names: ["CRAWLER_ROBOTS"], fallback: 12000, min: 1, max: 20000 },
  { group: "Robot mesh", key: "robotWorksetSize", label: "Robot workset size", kind: "number", names: ["ROBOT_WORKSET_SIZE"], fallback: 10000, min: 8, max: 10000 },
  { group: "Robot mesh", key: "robotQueueCapacity", label: "Robot local queue capacity", kind: "number", names: ["ROBOT_QUEUE_CAPACITY"], fallback: 8, min: 2, max: 32 },
  { group: "Robot mesh", key: "robotStealBatch", label: "Help steal batch", kind: "number", names: ["ROBOT_STEAL_BATCH"], fallback: 4, min: 1, max: 8 },
  { group: "Robot mesh", key: "robotStealOnIdle", label: "Idle robots request help", kind: "bool", names: ["ROBOT_STEAL_ON_IDLE"], fallback: true },
  { group: "Robot mesh", key: "robotBundleSize", label: "Tasks bundled/robot", kind: "number", names: ["ROBOT_BUNDLE_SIZE"], fallback: 4, min: 1, max: 8 },
  { group: "Robot mesh", key: "robotDispatchBatch", label: "Robot dispatch batch", kind: "number", names: ["ROBOT_DISPATCH_BATCH"], fallback: 1024, min: 64, max: 8192 },
  { group: "Robot mesh", key: "robotHelpMaxInFlight", label: "Help requests in flight", kind: "number", names: ["ROBOT_HELP_MAX_INFLIGHT"], fallback: 64, min: 1, max: 256 },
  { group: "Crawler concurrency", key: "adaptiveHostConcurrency", label: "Adaptive per-host concurrency", kind: "bool", names: ["ADAPTIVE_HOST_CONCURRENCY"], fallback: true },
  { group: "Crawler concurrency", key: "minPerHostConcurrency", label: "Minimum per-host concurrency", kind: "number", names: ["MIN_PER_HOST_CONCURRENCY"], fallback: 2, min: 1, max: 32 },
  { group: "Crawler concurrency", key: "criticalResourceBudget", label: "Critical resource budget", kind: "number", names: ["CRITICAL_RESOURCE_BUDGET"], fallback: 48, min: 8, max: 256 },
  { group: "Crawler discovery", key: "maxDiscoveryPerPage", label: "Max discovered URLs/page", kind: "number", names: ["MAX_DISCOVERY_PER_PAGE"], fallback: 5000, min: 100, max: 20000 },
  { group: "Crawler discovery", key: "maxScriptDiscovery", label: "Max script URL discoveries", kind: "number", names: ["MAX_SCRIPT_DISCOVERY"], fallback: 4000, min: 100, max: 20000 },
  { group: "Crawler discovery", key: "maxJsonUrlDiscovery", label: "Max JSON URL discoveries", kind: "number", names: ["MAX_JSON_URL_DISCOVERY"], fallback: 2000, min: 50, max: 10000 },
  { group: "Crawler discovery", key: "maxBroadScanChars", label: "Broad scan characters/page", kind: "number", names: ["MAX_BROAD_SCAN_CHARS"], fallback: 1500000, min: 10000, max: 10000000 },
  { group: "Crawler discovery", key: "maxSrcsetCandidates", label: "Max srcset candidates", kind: "number", names: ["MAX_SRCSET_CANDIDATES"], fallback: 100, min: 10, max: 500 },
  { group: "Crawler discovery", key: "maxBrowserDiscovered", label: "Max browser-discovered URLs", kind: "number", names: ["MAX_BROWSER_DISCOVERED"], fallback: 2500, min: 100, max: 20000 },
  { group: "Crawler discovery", key: "maxBrowserDiscoveredHosts", label: "Max browser-discovered hosts", kind: "number", names: ["MAX_BROWSER_DISCOVERED_HOSTS"], fallback: 24, min: 2, max: 100 },
  { group: "Page accelerator", key: "crawlerPageWarmMs", label: "Page accelerator warm window (ms)", kind: "number", names: ["CRAWLER_PAGE_WARM_MS"], fallback: 3500, min: 1500, max: 60000 },
  { group: "Page accelerator", key: "crawlerPageHardMs", label: "Page accelerator hard wall (ms)", kind: "number", names: ["CRAWLER_PAGE_HARD_MS"], fallback: 5000, min: 2000, max: 60000 },
  { group: "Page accelerator", key: "proxyWarmHardMs", label: "Proxy warm hard wall (ms)", kind: "number", names: ["PROXY_WARM_HARD_MS"], fallback: 3500, min: 1500, max: 30000 },
  { group: "Media", key: "mediaRequestTimeoutMs", label: "Media request timeout (ms)", kind: "number", names: ["MEDIA_REQUEST_TIMEOUT_MS"], fallback: 20000, min: 3000, max: 120000 },
  { group: "Media", key: "mediaBodyTimeoutMs", label: "Media body timeout (ms)", kind: "number", names: ["MEDIA_BODY_TIMEOUT_MS"], fallback: 12000, min: 2000, max: 120000 },
  { group: "Crawler discovery", key: "sitemapConcurrency", label: "Sitemap concurrency", kind: "number", names: ["SITEMAP_CONCURRENCY"], fallback: 8, min: 1, max: 32 },
  { group: "Browser warming", key: "initialResourceBudget", label: "Initial resource warm budget", kind: "number", names: ["INITIAL_RESOURCE_BUDGET"], fallback: 64, min: 16, max: 256 },
  { group: "Crawler concurrency", key: "maxActiveFetches", label: "Active network fetch slots", kind: "number", names: ["MAX_ACTIVE_FETCHES", "MAX_GLOBAL_CONCURRENCY"], fallback: 128, min: 1, max: 256, note: "This is the real simultaneous upstream-request ceiling; CRAWLER_ROBOTS is a larger logical fleet." },
  { group: "Crawler concurrency", key: "perHostConcurrency", label: "Per-host concurrency", kind: "number", names: ["CRAWLER_PER_HOST_CONCURRENCY", "MAX_PER_HOST_CONCURRENCY"], fallback: 8, min: 1, max: 32, note: "Per-origin safety cap; robots.txt Crawl-delay still applies." },
  { group: "Crawler cooperation", key: "robotTaskCapacity", label: "Tasks queued/robot", kind: "number", names: ["ROBOT_TASK_CAPACITY"], fallback: 4, min: 1, max: 16 },
  { group: "Crawler cooperation", key: "robotActiveTasks", label: "Active tasks/robot", kind: "number", names: ["ROBOT_ACTIVE_TASKS"], fallback: 2, min: 1, max: 8 },
  { group: "Crawler cooperation", key: "robotHelpEnabled", label: "Robot help enabled", kind: "bool", names: ["ROBOT_HELP_ENABLED"], fallback: true },
  { group: "Crawler cooperation", key: "robotHelpThreshold", label: "Help backlog threshold", kind: "number", names: ["ROBOT_HELP_THRESHOLD"], fallback: 2, min: 1, max: 16 },
  { group: "Crawler cooperation", key: "robotHelpCooldownMs", label: "Help cooldown (ms)", kind: "number", names: ["ROBOT_HELP_COOLDOWN_MS"], fallback: 250, min: 0, max: 10000 },
  { group: "Crawler cooperation", key: "robotHelpScanLimit", label: "Robots inspected/request", kind: "number", names: ["ROBOT_HELP_SCAN_LIMIT"], fallback: 24, min: 1, max: 128 },
  { group: "Crawler concurrency", key: "hostSuccessRamp", label: "Host success ramp", kind: "number", names: ["HOST_SUCCESS_RAMP"], fallback: 4, min: 1, max: 100 },
  { group: "Crawler concurrency", key: "hostErrorPenalty", label: "Host error penalty", kind: "number", names: ["HOST_ERROR_PENALTY"], fallback: 2, min: 1, max: 10 },
  { group: "Crawler discovery", key: "maxCrossOriginResources", label: "Max cross-origin resources", kind: "number", names: ["MAX_CROSS_ORIGIN_RESOURCES"], fallback: 250, min: 0, max: 10000 },
  { group: "Crawler discovery", key: "filterTemplateUrls", label: "Filter template URLs", kind: "bool", names: ["FILTER_TEMPLATE_URLS"], fallback: true },
  { group: "Crawler discovery", key: "maxDiscoveredUrlLength", label: "Max discovered URL length", kind: "number", names: ["MAX_DISCOVERED_URL_LENGTH"], fallback: 4096, min: 256, max: 20000 },
  { group: "Crawler discovery", key: "skipLowValueThirdParty", label: "Skip low-value third party", kind: "bool", names: ["SKIP_LOW_VALUE_THIRD_PARTY"], fallback: true },
  { group: "Proxy", key: "proxyForwardCompatHeaders", label: "Forward compatibility headers", kind: "bool", names: ["PROXY_FORWARD_COMPAT_HEADERS"], fallback: true },
  { group: "Proxy", key: "proxyForwardClientHints", label: "Forward client hints", kind: "bool", names: ["PROXY_FORWARD_CLIENT_HINTS"], fallback: true },
  { group: "Proxy", key: "proxyRelativeFallback", label: "Recover relative paths via Referer", kind: "bool", names: ["PROXY_RELATIVE_FALLBACK"], fallback: true },
  { group: "Proxy", key: "proxyStreamOversize", label: "Stream oversize resources", kind: "bool", names: ["PROXY_STREAM_OVERSIZE"], fallback: true },
  { group: "Proxy", key: "proxyApiBodyBytes", label: "API body limit", kind: "number", names: ["PROXY_API_BODY_BYTES"], fallback: 4194304, min: 65536, max: 33554432 },
  { group: "Proxy", key: "proxyApiRetries", label: "API retries", kind: "number", names: ["PROXY_API_RETRIES"], fallback: 1, min: 0, max: 3 },
  { group: "Proxy", key: "proxyJsHeavyThreshold", label: "JS-heavy threshold", kind: "number", names: ["PROXY_JS_HEAVY_THRESHOLD"], fallback: 4, min: 1, max: 20 },
  { group: "VPN", key: "vpnEnabled", label: "Veyra VPN enabled", kind: "bool", names: ["VPN_ENABLED"], fallback: false },
  { group: "VPN", key: "vpnMode", label: "VPN mode", kind: "enum", names: ["VPN_MODE"], fallback: "proxy", allowed: ["proxy"] },
  { group: "VPN", key: "vpnDefaultProfile", label: "Default VPN profile", kind: "string", names: ["VPN_DEFAULT_PROFILE"], fallback: "" },
  { group: "VPN", key: "vpnProxyServer", label: "VPN proxy server", kind: "string", names: ["VPN_PROXY_SERVER"], fallback: "", secret: true },
  { group: "VPN", key: "vpnProfileId", label: "Default profile id", kind: "string", names: ["VPN_PROFILE_ID"], fallback: "default" },
  { group: "VPN", key: "vpnProfileName", label: "Default profile name", kind: "string", names: ["VPN_PROFILE_NAME"], fallback: "Veyra VPN" },
  { group: "VPN", key: "vpnProviderName", label: "VPN provider name", kind: "string", names: ["VPN_PROVIDER_NAME"], fallback: "Configured gateway" },
  { group: "VPN", key: "vpnRegion", label: "VPN region", kind: "string", names: ["VPN_REGION"], fallback: "" },
  { group: "VPN", key: "vpnProxyUsername", label: "VPN proxy username", kind: "string", names: ["VPN_PROXY_USERNAME"], fallback: "", secret: true },
  { group: "VPN", key: "vpnProxyPassword", label: "VPN proxy password", kind: "string", names: ["VPN_PROXY_PASSWORD"], fallback: "", secret: true },
  { group: "VPN", key: "vpnProxyBypass", label: "VPN proxy bypass", kind: "string", names: ["VPN_PROXY_BYPASS"], fallback: "" },
  { group: "VPN", key: "vpnProfilesJson", label: "VPN profiles JSON", kind: "string", names: ["VPN_PROFILES_JSON"], fallback: "", secret: true },
  { group: "VPN", key: "vpnCrawlerProfile", label: "VPN crawler profile", kind: "string", names: ["VPN_CRAWLER_PROFILE"], fallback: "" },
  { group: "VPN", key: "vpnRotationIntervalMs", label: "VPN automatic rotation interval (ms)", kind: "number", names: ["VPN_ROTATION_INTERVAL_MS"], fallback: 0, min: 0, max: 86400000 },
  { group: "VPN", key: "vpnRotationSameIpGuard", label: "Avoid reusing known exit IPs during rotation", kind: "bool", names: ["VPN_ROTATION_SAME_IP_GUARD"], fallback: true },
  { group: "VPN", key: "vpnRotationMinGapMs", label: "VPN rotation minimum gap (ms)", kind: "number", names: ["VPN_ROTATION_MIN_GAP_MS"], fallback: 60000, min: 10000, max: 86400000 },
  { group: "Browser engine", key: "browserMaxActiveFetches", label: "Browser fetch slots", kind: "number", names: ["BROWSER_MAX_ACTIVE_FETCHES"], fallback: 24, min: 1, max: 64 },
  { group: "Browser engine", key: "browserPerHostConcurrency", label: "Browser per-host concurrency", kind: "number", names: ["BROWSER_PER_HOST_CONCURRENCY"], fallback: 8, min: 1, max: 32 },
  { group: "Browser engine", key: "browserEnabled", label: "Browser engine enabled", kind: "bool", names: ["BROWSER_ENABLED"], fallback: true },
  { group: "Browser engine", key: "browserBackend", label: "Browser backend", kind: "enum", names: ["BROWSER_BACKEND"], fallback: "local", allowed: ["local", "remote"] },
  { group: "Browser engine", key: "browserBackendUrl", label: "Remote browser backend URL", kind: "string", names: ["BROWSER_BACKEND_URL"], fallback: "" },
  { group: "Browser engine", key: "browserHeadless", label: "Browser headless", kind: "bool", names: ["BROWSER_HEADLESS"], fallback: true },
  { group: "Browser engine", key: "maxBrowserSessions", label: "Max browser sessions", kind: "number", names: ["MAX_BROWSER_SESSIONS"], fallback: 2, min: 1, max: 16 },
  { group: "Browser engine", key: "maxBrowserPages", label: "Max browser pages", kind: "number", names: ["MAX_BROWSER_PAGES"], fallback: 4, min: 1, max: 32 },
  { group: "Browser engine", key: "maxBrowserContexts", label: "Max browser contexts", kind: "number", names: ["MAX_BROWSER_CONTEXTS"], fallback: 4, min: 1, max: 16 },
  { group: "Browser engine", key: "browserIdleTimeoutMs", label: "Browser idle timeout (ms)", kind: "number", names: ["BROWSER_IDLE_TIMEOUT_MS"], fallback: 300000, min: 10000, max: 86400000 },
  { group: "Browser engine", key: "browserSessionTtlMs", label: "Browser session TTL (ms)", kind: "number", names: ["BROWSER_SESSION_TTL_MS"], fallback: 1800000, min: 60000, max: 86400000 },
  { group: "Browser engine", key: "browserNavigationTimeoutMs", label: "Browser navigation timeout (ms)", kind: "number", names: ["BROWSER_NAVIGATION_TIMEOUT_MS"], fallback: 30000, min: 5000, max: 120000 },
  { group: "Browser engine", key: "browserPageTimeoutMs", label: "Browser page timeout (ms)", kind: "number", names: ["BROWSER_PAGE_TIMEOUT_MS"], fallback: 30000, min: 5000, max: 120000 },
  { group: "Browser engine", key: "browserEvictIdleOnCapacity", label: "Evict idle browser session on capacity", kind: "bool", names: ["BROWSER_EVICT_IDLE_ON_CAPACITY"], fallback: true },
  { group: "Browser engine", key: "browserEvictMinIdleMs", label: "Minimum idle before eviction (ms)", kind: "number", names: ["BROWSER_EVICT_MIN_IDLE_MS"], fallback: 60000, min: 10000, max: 86400000 },
  { group: "Browser engine", key: "browserKeepWarm", label: "Keep Chromium warm", kind: "bool", names: ["BROWSER_KEEP_WARM"], fallback: true },
  { group: "Browser engine", key: "playwrightBrowsersPath", label: "Playwright browsers path", kind: "string", names: ["PLAYWRIGHT_BROWSERS_PATH"], fallback: "0" },
  { group: "Security / DNS", key: "dnsCacheTtlMs", label: "DNS public-result cache TTL (ms)", kind: "number", names: ["DNS_CACHE_TTL_MS"], fallback: 5000, min: 0, max: 60000 },
  { group: "Crawl limits", key: "maxActiveJobs", label: "Max active jobs", kind: "number", names: ["MAX_ACTIVE_JOBS"], fallback: 3, min: 1, max: 20 },
  { group: "Crawl limits", key: "maxPendingQueue", label: "Max pending queue", kind: "number", names: ["MAX_PENDING_QUEUE"], fallback: 1500, min: 50, max: 20000 },
  { group: "Crawl limits", key: "maxPages", label: "Max pages", kind: "number", names: ["MAX_PAGES"], fallback: 10000, min: 1, max: 100000 },
  { group: "Crawl limits", key: "maxResources", label: "Max resources", kind: "number", names: ["MAX_RESOURCES"], fallback: 20000, min: 1, max: 250000 },
  { group: "Crawl limits", key: "maxLinks", label: "Max links", kind: "number", names: ["MAX_LINKS"], fallback: 100000, min: 100, max: 1000000 },
  { group: "Crawl limits", key: "maxScanBytes", label: "Max scan bytes", kind: "number", names: ["MAX_SCAN_BYTES"], fallback: 512 * 1024 * 1024, min: 1024 * 1024, max: 8 * 1024 * 1024 * 1024 },
  { group: "Crawl limits", key: "maxTextBytesPerResource", label: "Max text bytes/resource", kind: "number", names: ["MAX_TEXT_BYTES_PER_RESOURCE"], fallback: 2 * 1024 * 1024, min: 64 * 1024, max: 16 * 1024 * 1024 },
  { group: "Crawl limits", key: "maxSourceFiles", label: "Max stored source files", kind: "number", names: ["MAX_SOURCE_FILES"], fallback: 20000, min: 100, max: 250000 },
  { group: "Crawl limits", key: "maxJobAgeMs", label: "Max job age (ms)", kind: "number", names: ["MAX_JOB_AGE_MS"], fallback: 60 * 60 * 1000, min: 60 * 1000, max: 24 * 60 * 60 * 1000 },
  { group: "Network / retries", key: "requestTimeoutMs", label: "Request timeout (ms)", kind: "number", names: ["REQUEST_TIMEOUT_MS"], fallback: 15000, min: 1000, max: 120000 },
  { group: "Network / retries", key: "bodyTimeoutMs", label: "Body timeout (ms)", kind: "number", names: ["BODY_TIMEOUT_MS"], fallback: 15000, min: 1000, max: 120000 },
  { group: "Network / retries", key: "dnsTimeoutMs", label: "DNS timeout (ms)", kind: "number", names: ["DNS_TIMEOUT_MS"], fallback: 4000, min: 500, max: 30000 },
  { group: "Network / retries", key: "maxRedirects", label: "Max redirects", kind: "number", names: ["MAX_REDIRECTS"], fallback: 6, min: 0, max: 15 },
  { group: "Network / retries", key: "maxRetries", label: "Max retries", kind: "number", names: ["MAX_RETRIES"], fallback: 2, min: 0, max: 5 },
  { group: "Network / retries", key: "retryBaseMs", label: "Retry base (ms)", kind: "number", names: ["RETRY_BASE_MS"], fallback: 400, min: 50, max: 10000 },
  { group: "Network / retries", key: "hostBackoffMs", label: "Host backoff (ms)", kind: "number", names: ["HOST_BACKOFF_MS"], fallback: 1200, min: 100, max: 60000 },
  { group: "Network / retries", key: "maxHostBackoffMs", label: "Max host backoff (ms)", kind: "number", names: ["MAX_HOST_BACKOFF_MS"], fallback: 30000, min: 1000, max: 300000 },
  { group: "Network / retries", key: "robotsTimeoutMs", label: "robots.txt timeout (ms)", kind: "number", names: ["ROBOTS_TIMEOUT_MS"], fallback: 8000, min: 1000, max: 60000 },
  { group: "Network / retries", key: "sitemapTimeoutMs", label: "Sitemap timeout (ms)", kind: "number", names: ["SITEMAP_TIMEOUT_MS"], fallback: 12000, min: 1000, max: 60000 },
  { group: "Network / retries", key: "maxSitemapFiles", label: "Max sitemap files", kind: "number", names: ["MAX_SITEMAP_FILES"], fallback: 50, min: 1, max: 1000 },
  { group: "Network / retries", key: "maxSitemapUrls", label: "Max sitemap URLs", kind: "number", names: ["MAX_SITEMAP_URLS"], fallback: 50000, min: 100, max: 500000 },
  { group: "Cache & logs", key: "sessionCacheEnabled", label: "Session cache", kind: "bool", names: ["SESSION_CACHE_ENABLED"], fallback: true },
  { group: "Cache & logs", key: "globalCacheEnabled", label: "Global cache", kind: "bool", names: ["GLOBAL_CACHE_ENABLED"], fallback: true },
  { group: "Cache & logs", key: "mongoSharedCache", label: "MongoDB backing for the global proxy cache", kind: "bool", names: ["MONGODB_SHARED_CACHE"], fallback: true },
  { group: "Cache & logs", key: "proxyCacheMs", label: "Proxy cache TTL (ms)", kind: "number", names: ["CACHE_TTL_MS"], fallback: 10000, min: 0, max: 300000 },
  { group: "Cache & logs", key: "maxCacheBodyBytes", label: "Max cached response body bytes", kind: "number", names: ["MAX_CACHE_BODY_BYTES"], fallback: 4 * 1024 * 1024, min: 64 * 1024, max: 16 * 1024 * 1024 },
  { group: "Proxy sessions", key: "proxySessionTtlMs", label: "Proxy session TTL (ms)", kind: "number", names: ["PROXY_SESSION_TTL_MS"], fallback: 30 * 60 * 1000, min: 60 * 1000, max: 24 * 60 * 60 * 1000 },
  { group: "Proxy sessions", key: "maxProxySessions", label: "Max proxy sessions", kind: "number", names: ["MAX_PROXY_SESSIONS"], fallback: 500, min: 10, max: 5000 },
  { group: "Proxy sessions", key: "maxSessionCookies", label: "Max cookies/session", kind: "number", names: ["MAX_SESSION_COOKIES"], fallback: 50, min: 5, max: 500 },
  { group: "Proxy warming", key: "proxyWarmRobots", label: "Proxy warm logical robots", kind: "number", names: ["PROXY_WARM_ROBOTS"], fallback: 64, min: 1, max: 1000 },
  { group: "Proxy warming", key: "proxyWarmConcurrency", label: "Proxy warm network slots", kind: "number", names: ["PROXY_WARM_CONCURRENCY"], fallback: 12, min: 1, max: 64 },
  { group: "Proxy warming", key: "proxyWarmLimit", label: "Resources warmed/page", kind: "number", names: ["PROXY_WARM_LIMIT"], fallback: 64, min: 1, max: 256 },
  { group: "Proxy warming", key: "proxyWarmPerHost", label: "Warm per-host concurrency", kind: "number", names: ["PROXY_WARM_PER_HOST"], fallback: 4, min: 1, max: 16 },
  { group: "Proxy warming", key: "proxyCriticalPreloadLimit", label: "Critical preloads/page", kind: "number", names: ["PROXY_CRITICAL_PRELOAD_LIMIT"], fallback: 18, min: 4, max: 40 },
  { group: "Proxy warming", key: "proxyInlineWarmScanChars", label: "Inline asset scan chars", kind: "number", names: ["PROXY_INLINE_WARM_SCAN_CHARS"], fallback: 800000, min: 10000, max: 3000000 },
  { group: "Cache & logs", key: "maxProxyCacheEntries", label: "Max proxy cache entries", kind: "number", names: ["MAX_CACHE_ENTRIES"], fallback: 200, min: 10, max: 5000 },
  { group: "Cache & logs", key: "searchCacheMs", label: "Search cache TTL (ms)", kind: "number", names: ["SEARCH_CACHE_TTL_MS"], fallback: 30000, min: 0, max: 600000 },
  { group: "Cache & logs", key: "maxSearchCacheEntries", label: "Max search cache entries", kind: "number", names: ["MAX_SEARCH_CACHE_ENTRIES"], fallback: 100, min: 10, max: 5000 },
  { group: "Cache & logs", key: "maxRequestLog", label: "Max request log entries", kind: "number", names: ["MAX_REQUEST_LOG"], fallback: 500, min: 50, max: 5000 },
  { group: "Cache & logs", key: "maxServerLog", label: "Max server log entries", kind: "number", names: ["MAX_SERVER_LOG"], fallback: 800, min: 100, max: 10000 },
  { group: "Cache & logs", key: "maxClientLog", label: "Max client log entries", kind: "number", names: ["MAX_CLIENT_LOG"], fallback: 500, min: 50, max: 5000 },
  { group: "Proxy safety limits", key: "maxProxyBodyBytes", label: "Max proxy request body bytes", kind: "number", names: ["MAX_PROXY_BODY_BYTES"], fallback: 4 * 1024 * 1024, min: 64 * 1024, max: 32 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxProxyTextBytes", label: "Max proxy text bytes", kind: "number", names: ["MAX_PROXY_TEXT_BYTES"], fallback: 8 * 1024 * 1024, min: 256 * 1024, max: 32 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxProxyImageBytes", label: "Max proxy image bytes", kind: "number", names: ["MAX_PROXY_IMAGE_BYTES"], fallback: 16 * 1024 * 1024, min: 256 * 1024, max: 64 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxProxyMediaBytes", label: "Max proxy media bytes", kind: "number", names: ["MAX_PROXY_MEDIA_BYTES"], fallback: 32 * 1024 * 1024, min: 512 * 1024, max: 128 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxProxyOtherBytes", label: "Max proxy other bytes", kind: "number", names: ["MAX_PROXY_OTHER_BYTES"], fallback: 16 * 1024 * 1024, min: 256 * 1024, max: 64 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxFormBodyBytes", label: "Max form body bytes", kind: "number", names: ["MAX_FORM_BODY_BYTES"], fallback: 1 * 1024 * 1024, min: 16 * 1024, max: 8 * 1024 * 1024 },
  { group: "Proxy safety limits", key: "maxDownloadBytes", label: "Max download bytes", kind: "number", names: ["MAX_DOWNLOAD_BYTES"], fallback: 64 * 1024 * 1024, min: 256 * 1024, max: 256 * 1024 * 1024 },
  { group: "Search", key: "searchProvider", label: "Search provider", kind: "enum", names: ["SEARCH_PROVIDER"], fallback: "local", allowed: ["auto", "local", "brave", "bing", "custom", "none"] },
  { group: "Search", key: "searchEndpoint", label: "Custom search endpoint", kind: "string", names: ["SEARCH_ENDPOINT"], fallback: "" },
  { group: "Search", key: "searchApiKey", label: "Search API key", kind: "string", names: ["SEARCH_API_KEY"], fallback: "", secret: true },
  { group: "Search", key: "customSearchAuth", label: "Custom search auth header", kind: "string", names: ["SEARCH_AUTH_HEADER"], fallback: "", secret: true },
  { group: "Search", key: "braveKey", label: "Brave Search API key", kind: "string", names: ["BRAVE_SEARCH_API_KEY"], fallback: "", secret: true },
  { group: "Search", key: "bingKey", label: "Bing Search API key", kind: "string", names: ["BING_SEARCH_API_KEY"], fallback: "", secret: true },
  { group: "Search", key: "maxSearchQueryChars", label: "Max search query chars", kind: "number", names: ["MAX_SEARCH_QUERY_CHARS"], fallback: 256, min: 32, max: 1000 },
  { group: "Search", key: "maxSearchResults", label: "Max search results", kind: "number", names: ["MAX_SEARCH_RESULTS"], fallback: 20, min: 1, max: 50 },
  { group: "Search index", key: "maxIndexDocs", label: "Max indexed docs", kind: "number", names: ["MAX_INDEX_DOCS"], fallback: 20000, min: 100, max: 100000 },
  { group: "Search index", key: "maxIndexTextChars", label: "Max index text chars/doc", kind: "number", names: ["MAX_INDEX_TEXT_CHARS"], fallback: 8000, min: 1000, max: 50000 },
  { group: "Search index", key: "maxSearchQueryTerms", label: "Max search query terms", kind: "number", names: ["MAX_SEARCH_QUERY_TERMS"], fallback: 20, min: 1, max: 64 },
  { group: "Search index", key: "indexSeeds", label: "Index seed URLs", kind: "csv", names: ["INDEX_SEEDS"], fallback: [] },
  { group: "Search index", key: "indexSeedCrawl", label: "Auto-crawl index seeds", kind: "bool", names: ["INDEX_SEED_CRAWL"], fallback: true },
  { group: "Search index", key: "indexAiFindings", label: "Index AI-selected findings", kind: "bool", names: ["INDEX_AI_FINDINGS"], fallback: true },
  { group: "Search index", key: "indexAiMaxPages", label: "AI finding crawl page budget", kind: "number", names: ["INDEX_AI_MAX_PAGES"], fallback: 24, min: 1, max: 100 },
  { group: "Search index", key: "indexAiMaxDepth", label: "AI finding crawl depth", kind: "number", names: ["INDEX_AI_MAX_DEPTH"], fallback: 2, min: 0, max: 5 },
  { group: "Search index", key: "indexRefreshMs", label: "Index refresh interval (ms)", kind: "number", names: ["INDEX_REFRESH_MS"], fallback: 6 * 60 * 60 * 1000, min: 0, max: 30 * 24 * 60 * 60 * 1000 },
  { group: "Search index", key: "indexSnapshotEnabled", label: "Index snapshot enabled", kind: "bool", names: ["INDEX_SNAPSHOT_ENABLED"], fallback: false },
  { group: "Search index", key: "indexSnapshotPath", label: "Index snapshot path", kind: "string", names: ["INDEX_SNAPSHOT_PATH"], fallback: "/tmp/veyra-search-index.json" },
  { group: "Browser engine", key: "browserEnabled", label: "Browser engine enabled", kind: "bool", names: ["BROWSER_ENABLED"], fallback: true },
  { group: "Browser engine", key: "browserHeadless", label: "Chromium headless", kind: "bool", names: ["BROWSER_HEADLESS"], fallback: true },
  { group: "Browser engine", key: "browserBackend", label: "Browser backend", kind: "enum", names: ["BROWSER_BACKEND"], fallback: "local", allowed: ["local", "remote"] },
  { group: "Browser engine", key: "maxBrowserSessions", label: "Max browser sessions", kind: "number", names: ["MAX_BROWSER_SESSIONS"], fallback: 2, min: 1, max: 16 },
  { group: "Browser engine", key: "maxBrowserPages", label: "Max browser pages", kind: "number", names: ["MAX_BROWSER_PAGES"], fallback: 4, min: 1, max: 32 },
  { group: "Browser engine", key: "maxBrowserContexts", label: "Max browser contexts", kind: "number", names: ["MAX_BROWSER_CONTEXTS"], fallback: 4, min: 1, max: 16 },
  { group: "Browser engine", key: "browserIdleTimeoutMs", label: "Browser idle timeout (ms)", kind: "number", names: ["BROWSER_IDLE_TIMEOUT_MS"], fallback: 300000, min: 10000, max: 86400000 },
  { group: "Browser engine", key: "browserSessionTtlMs", label: "Browser session TTL (ms)", kind: "number", names: ["BROWSER_SESSION_TTL_MS"], fallback: 1800000, min: 60000, max: 86400000 },
  { group: "Browser engine", key: "browserNavigationTimeoutMs", label: "Browser navigation timeout (ms)", kind: "number", names: ["BROWSER_NAVIGATION_TIMEOUT_MS"], fallback: 30000, min: 5000, max: 120000 },
  { group: "Browser engine", key: "browserPageTimeoutMs", label: "Browser page timeout (ms)", kind: "number", names: ["BROWSER_PAGE_TIMEOUT_MS"], fallback: 30000, min: 5000, max: 120000 },
  { group: "Browser engine", key: "browserKeepWarm", label: "Keep Chromium warm", kind: "bool", names: ["BROWSER_KEEP_WARM"], fallback: true },
  { group: "Browser engine", key: "playwrightBrowsersPath", label: "Playwright browsers path", kind: "string", names: ["PLAYWRIGHT_BROWSERS_PATH"], fallback: "0" },
  { group: "Plan / config", key: "veyraPlan", label: "Render plan (VEYRA_PLAN)", kind: "string", names: ["VEYRA_PLAN"], fallback: "auto", note: "free, starter, standard, pro, pro_plus, pro_max, pro_ultra or a new slug like 2c-8g. Overrides veyra.config.json." },
  { group: "Plan / config", key: "renderPlan", label: "Render plan (alias)", kind: "string", names: ["RENDER_PLAN"], fallback: "" },
  { group: "Plan / config", key: "veyraEnv", label: "Config environment", kind: "string", names: ["VEYRA_ENV"], fallback: "" },
  { group: "Plan / config", key: "veyraConfigPath", label: "Config file path", kind: "string", names: ["VEYRA_CONFIG_PATH"], fallback: "veyra.config.json" },
  { group: "Plan / config", key: "veyraCpuLimit", label: "CPU override", kind: "string", names: ["VEYRA_CPU_LIMIT"], fallback: "" },
  { group: "Plan / config", key: "devConfigApi", label: "Dev config API", kind: "bool", names: ["VEYRA_DEV_CONFIG_API"], fallback: false },
  { group: "Plan / config", key: "adminToken", label: "Admin token", kind: "string", names: ["VEYRA_ADMIN_TOKEN"], fallback: "", secret: true },
  { group: "Crawlers / workers", key: "parseWorkers", label: "Parse worker threads", kind: "number", names: ["CRAWLER_PARSE_WORKERS"], fallback: P.parseWorkers, min: 0, max: 16 },
  { group: "Crawlers / workers", key: "parseWorkerMinBytes", label: "Min bytes to use a worker", kind: "number", names: ["PARSE_WORKER_MIN_BYTES"], fallback: 48 * 1024, min: 0, max: 64 * 1024 * 1024 },
  { group: "Crawlers / workers", key: "parseWorkerTimeoutMs", label: "Worker task timeout (ms)", kind: "number", names: ["PARSE_WORKER_TIMEOUT_MS"], fallback: 20000, min: 1000, max: 120000 },
  { group: "Crawlers / workers", key: "parseWorkerHeapMb", label: "Worker heap (MB)", kind: "number", names: ["PARSE_WORKER_HEAP_MB"], fallback: 384, min: 64, max: 4096 },
  { group: "Crawlers / workers", key: "crawlQueueMax", label: "Crawl queue length", kind: "number", names: ["CRAWL_QUEUE_MAX"], fallback: 20, min: 0, max: 500 },
  { group: "Crawlers / workers", key: "crawlAbandonMs", label: "Stop unwatched crawls after (ms)", kind: "number", names: ["CRAWL_ABANDON_MS"], fallback: 10 * 60 * 1000, min: 0, max: 24 * 60 * 60 * 1000 },
  { group: "Sessions", key: "sessionIdleTtlMs", label: "Session idle TTL (ms)", kind: "number", names: ["SESSION_IDLE_TTL_MS"], fallback: P.sessionIdleMs, min: 60000, max: 86400000 },
  { group: "Sessions", key: "sessionMaxAgeMs", label: "Session max age (ms)", kind: "number", names: ["SESSION_MAX_AGE_MS"], fallback: 86400000, min: 600000, max: 604800000 },
  { group: "Sessions", key: "sessionMaxCookieBytes", label: "Cookie bytes per session", kind: "number", names: ["SESSION_MAX_COOKIE_BYTES"], fallback: 131072, min: 4096, max: 4194304 },
  { group: "Sessions", key: "serverIdleSleepMs", label: "Idle mode after (ms, 0=off)", kind: "number", names: ["SERVER_IDLE_SLEEP_MS"], fallback: 600000, min: 0, max: 86400000 },
  { group: "Browser engine", key: "browserWarmIdleMs", label: "Close warm Chromium after idle (ms)", kind: "number", names: ["BROWSER_WARM_IDLE_MS"], fallback: 900000, min: 0, max: 86400000 },
  { group: "VPN", key: "vpnKillSwitch", label: "Kill switch", kind: "bool", names: ["VPN_KILL_SWITCH"], fallback: true },
  { group: "VPN", key: "vpnFailover", label: "Automatic failover", kind: "bool", names: ["VPN_FAILOVER"], fallback: true },
  { group: "VPN", key: "vpnAlwaysOn", label: "Always-on (every session)", kind: "bool", names: ["VPN_ALWAYS_ON"], fallback: false },
  { group: "VPN", key: "vpnSplitBypass", label: "Split tunnel: bypass hosts", kind: "string", names: ["VPN_SPLIT_BYPASS"], fallback: "" },
  { group: "VPN", key: "vpnSplitOnly", label: "Split tunnel: only these hosts", kind: "string", names: ["VPN_SPLIT_ONLY"], fallback: "" },
  { group: "VPN", key: "vpnHealthUrl", label: "Health / exit-IP URL", kind: "string", names: ["VPN_HEALTH_URL"], fallback: "https://api.ipify.org?format=json" },
  { group: "VPN", key: "vpnHealthIntervalMs", label: "Health check interval (ms)", kind: "number", names: ["VPN_HEALTH_INTERVAL_MS"], fallback: 120000, min: 0, max: 86400000 },
  { group: "VPN", key: "vpnFailureThreshold", label: "Failures before marking down", kind: "number", names: ["VPN_FAILURE_THRESHOLD"], fallback: 2, min: 1, max: 20 },
  { group: "VPN", key: "vpnConnectTimeoutMs", label: "Tunnel connect timeout (ms)", kind: "number", names: ["VPN_CONNECT_TIMEOUT_MS"], fallback: 10000, min: 1000, max: 60000 },
  { group: "VPN", key: "vpnSessionIdleMs", label: "VPN session idle (ms)", kind: "number", names: ["VPN_SESSION_IDLE_MS"], fallback: 1800000, min: 60000, max: 86400000 },
  { group: "VPN", key: "vpnWgIdleMs", label: "Stop idle WireGuard after (ms)", kind: "number", names: ["VPN_WG_IDLE_MS"], fallback: 600000, min: 30000, max: 86400000 },
  { group: "VPN", key: "vpnWgConfig", label: "WireGuard config", kind: "string", names: ["VPN_WIREGUARD_CONFIG"], fallback: "", secret: true },
  { group: "VPN", key: "vpnWgConfigB64", label: "WireGuard config (base64)", kind: "string", names: ["VPN_WIREGUARD_CONFIG_B64"], fallback: "", secret: true },
  { group: "VPN", key: "vpnWgConfigFile", label: "WireGuard config file", kind: "string", names: ["VPN_WIREGUARD_CONFIG_FILE"], fallback: "" },
  { group: "VPN", key: "vpnWgId", label: "WireGuard profile id", kind: "string", names: ["VPN_WIREGUARD_ID"], fallback: "wireguard" },
  { group: "VPN", key: "vpnWgName", label: "WireGuard profile name", kind: "string", names: ["VPN_WIREGUARD_NAME"], fallback: "WireGuard" },
  { group: "VPN", key: "vpnWgRegion", label: "WireGuard region", kind: "string", names: ["VPN_WIREGUARD_REGION"], fallback: "" },
  { group: "VPN", key: "vpnWireproxyBin", label: "wireproxy binary", kind: "string", names: ["VPN_WIREPROXY_BIN"], fallback: "bin/wireproxy" },
  { group: "VPN", key: "vpnProfilesFile", label: "VPN profiles file", kind: "string", names: ["VPN_PROFILES_FILE"], fallback: "" },
  { group: "VPN", key: "vpnTimezone", label: "Browser timezone on VPN", kind: "string", names: ["VPN_TIMEZONE"], fallback: "" },
  { group: "VPN", key: "vpnLocale", label: "Browser locale on VPN", kind: "string", names: ["VPN_LOCALE"], fallback: "" },
  { group: "Misc", key: "browserRenderFallback", label: "Browser render fallback", kind: "bool", names: ["BROWSER_RENDER_FALLBACK"], fallback: false },
  { group: "Misc", key: "sortQueryParams", label: "Normalize/sort query params", kind: "bool", names: ["NORMALIZE_SORT_QUERY_PARAMS"], fallback: false }
];




const STATUS_KNOWN_UNUSED = [];

const STATUS_IGNORED_VARS = new Set(["VEYRA_THREAD_WORKER", "VEYRA_POOL_IN_TESTS"]);
const STATUS_WATCHED_PREFIXES = ["VPN_", "SESSION_", "CRAWL_", "PARSE_WORKER_", "SERVER_IDLE_", "RENDER_PLAN", "CRAWLER_", "ROBOT_", "MAX_", "PROXY_", "SEARCH_", "INDEX_", "VEYRA_", "ROBOTS_", "SITEMAP_", "CACHE_", "BROWSER_", "NORMALIZE_", "FRONTEND_", "PUBLIC_", "PORT", "PROCESS_ROLE", "SERVER_LOG_LEVEL", "REQUEST_TIMEOUT_MS", "BODY_TIMEOUT_MS", "DNS_TIMEOUT_MS", "HOST_BACKOFF_MS", "RETRY_BASE_MS", "BING_", "BRAVE_"];

function buildStatusReport() {
  const vars = STATUS_VAR_DEFS.map(def => {
    let d;
    if (def.kind === "number") d = diagNumber(def.names, def.fallback, def.min, def.max);
    else if (def.kind === "bool") d = diagBool(def.names, def.fallback);
    else if (def.kind === "enum") d = diagEnum(def.names, def.fallback, def.allowed);
    else if (def.kind === "csv") d = diagCsv(def.names, def.fallback);
    else d = diagString(def.names, def.fallback, !!def.secret);
    return { group: def.group, key: def.key, label: def.label, note: def.note || "", secret: !!def.secret, ...d };
  });

  for (const v of vars) {
    const src = VEYRA_CONFIG.applied?.[v.name];
    if (src && v.present) { v.source = src; v.detail = `${v.detail || ""} Value comes from ${src} (a real env var would override it).`.trim(); }
    else if (v.present) v.source = "env";
  }
  const knownNames = new Set(STATUS_VAR_DEFS.flatMap(d => d.names).concat(STATUS_KNOWN_UNUSED));
  const unrecognized = Object.keys(process.env)
    .filter(name => STATUS_WATCHED_PREFIXES.some(p => name.startsWith(p)) && !knownNames.has(name) && !STATUS_IGNORED_VARS.has(name))
    .sort()
    .map(name => ({ name, raw: name.includes("KEY") || name.includes("SECRET") || name.includes("AUTH") ? "(hidden)" : process.env[name] }));

  const setUnused = STATUS_KNOWN_UNUSED.filter(name => process.env[name] !== undefined && String(process.env[name]).trim() !== "");

  const byKey = Object.fromEntries(vars.map(v => [v.key, v]));
  const issues = [];
  const addIssue = (severity, message) => issues.push({ severity, message });

  const provider = byKey.searchProvider.effective;
  if (provider === "brave" && !byKey.braveKey.present) addIssue("error", "SEARCH_PROVIDER is \"brave\" but BRAVE_SEARCH_API_KEY is not set — search requests will fail at query time.");
  if (provider === "bing" && !byKey.bingKey.present) addIssue("error", "SEARCH_PROVIDER is \"bing\" but BING_SEARCH_API_KEY is not set — search requests will fail at query time.");
  if (provider === "custom" && !byKey.searchEndpoint.present) addIssue("error", "SEARCH_PROVIDER is \"custom\" but SEARCH_ENDPOINT is not set — search requests will fail at query time.");
  if (provider === "auto" && !byKey.braveKey.present && !byKey.bingKey.present) addIssue("info", "SEARCH_PROVIDER is \"auto\" with no external provider keys set — Veyra will rely entirely on the local index until BRAVE_SEARCH_API_KEY or BING_SEARCH_API_KEY is added.");

  if (!byKey.publicApiOrigin.present) addIssue("warn", "PUBLIC_API_ORIGIN is not set — proxied pages won't reliably know this backend's public URL for their own resource/API calls. Set it to this Render service's URL.");
  if (Array.isArray(byKey.frontendOrigin.effective) && byKey.frontendOrigin.effective.includes("*")) addIssue("warn", "FRONTEND_ORIGIN is not set (defaulting to \"*\") — CORS currently allows any origin. Fine for testing, but set it to your actual frontend URL before relying on this in production.");

  if (byKey.perHostConcurrency.effective > byKey.maxActiveFetches.effective) addIssue("info", `CRAWLER_PER_HOST_CONCURRENCY (${byKey.perHostConcurrency.effective}) is higher than MAX_ACTIVE_FETCHES (${byKey.maxActiveFetches.effective}) — the per-host cap can never actually be reached.`);
  if (byKey.logicalRobots.effective > byKey.maxActiveFetches.effective) addIssue("info", `CRAWLER_ROBOTS (${byKey.logicalRobots.effective}) is a logical fleet larger than MAX_ACTIVE_FETCHES (${byKey.maxActiveFetches.effective}) — extra robots wait for shared network slots instead of opening extra sockets.`);
  if (byKey.robotActiveTasks.effective > byKey.robotTaskCapacity.effective) addIssue("warn", `ROBOT_ACTIVE_TASKS (${byKey.robotActiveTasks.effective}) exceeds ROBOT_TASK_CAPACITY (${byKey.robotTaskCapacity.effective}) — active task capacity will be capped to the task capacity.`);
  if (byKey.robotWorksetSize.effective < Math.min(byKey.logicalRobots.effective, Math.ceil(byKey.maxActiveFetches.effective / Math.max(1, byKey.robotActiveTasks.effective)))) addIssue("info", `ROBOT_WORKSET_SIZE (${byKey.robotWorksetSize.effective}) is smaller than the number of robots needed to fill the network ceiling; additional idle robots will rely more heavily on help handoffs.`);
  if (byKey.browserMaxActiveFetches.effective > byKey.maxActiveFetches.effective) addIssue("info", `BROWSER_MAX_ACTIVE_FETCHES (${byKey.browserMaxActiveFetches.effective}) is larger than crawler MAX_ACTIVE_FETCHES (${byKey.maxActiveFetches.effective}); the browser lane is intentionally independent.`);
  if (process.env.CRAWLER_ROBOTS && process.env.MAX_GLOBAL_CONCURRENCY && process.env.CRAWLER_ROBOTS !== process.env.MAX_GLOBAL_CONCURRENCY) addIssue("info", `Both CRAWLER_ROBOTS (${process.env.CRAWLER_ROBOTS}) and legacy MAX_GLOBAL_CONCURRENCY (${process.env.MAX_GLOBAL_CONCURRENCY}) are set — the robot fleet and network fetch ceiling are intentionally separate in this build.`);
  if (process.env.CRAWLER_PER_HOST_CONCURRENCY && process.env.MAX_PER_HOST_CONCURRENCY && process.env.CRAWLER_PER_HOST_CONCURRENCY !== process.env.MAX_PER_HOST_CONCURRENCY) addIssue("info", `Both CRAWLER_PER_HOST_CONCURRENCY (${process.env.CRAWLER_PER_HOST_CONCURRENCY}) and legacy MAX_PER_HOST_CONCURRENCY (${process.env.MAX_PER_HOST_CONCURRENCY}) are set with different values — CRAWLER_PER_HOST_CONCURRENCY wins.`);

  if (byKey.indexSeedCrawl.effective && (!Array.isArray(byKey.indexSeeds.effective) || byKey.indexSeeds.effective.length === 0)) addIssue("info", "INDEX_SEED_CRAWL is on but INDEX_SEEDS is empty — there's nothing to auto-seed yet; the index will only grow as people browse pages through Veyra.");
  if (CFG.resourceProfile === "free" && CFG.requestedMaxActiveFetches > CFG.maxActiveFetches) addIssue("info", `Resource profile "free" reduced MAX_ACTIVE_FETCHES from ${CFG.requestedMaxActiveFetches} to ${CFG.maxActiveFetches} to protect the instance memory budget.`);

  for (const v of vars) if (v.status === "invalid") addIssue("error", `${v.name}="${v.raw}" is invalid for ${v.label} — the server silently fell back to the default (${JSON.stringify(v.effective)}). Fix or remove this variable.`);
  for (const v of vars) if (v.status === "clamped") addIssue("warn", `${v.name}="${v.raw}" for ${v.label} is outside the allowed range — clamped to ${v.effective}.`);

  for (const name of setUnused) addIssue("warn", `${name} is set but this server build never reads it — it has no effect. Remove it or check you're deploying the version of the code that's supposed to use it.`);
  for (const u of unrecognized) addIssue("warn", `${u.name} looks like a Veyra config variable but isn't recognized by this server build (raw value: ${u.raw}). Check for a typo, e.g. did you mean one of: ${STATUS_VAR_DEFS.flatMap(d => d.names).filter(n => n.slice(0, 4) === u.name.slice(0, 4)).join(", ") || "(no close match found)"}.`);

  for (const e of VEYRA_CONFIG.errors) addIssue("error", `Config: ${e}`);
  for (const w of VEYRA_CONFIG.warnings) addIssue("warn", `Config: ${w}`);
  if (CFG.vpnEnabled && !vpnManager.profiles?.size) addIssue("error", "VPN_ENABLED is on but no valid VPN profile was loaded — check VPN_PROFILES_JSON / VPN_PROXY_SERVER / VPN_WIREGUARD_CONFIG.");
  if (CFG.vpnEnabled && [...(vpnManager.profiles?.values() || [])].some(p => p.type === "wireguard") && !vpnManager.wireproxyBin) addIssue("error", "A WireGuard VPN profile is configured but the wireproxy binary is missing — add `node scripts/install-wireproxy.js` to the Render build command.");
  if (CFG.vpnEnabled && !CFG.vpnKillSwitch) addIssue("warn", "VPN_KILL_SWITCH is off — if a tunnel fails, traffic falls back to the Render server IP.");
  if (CFG.adminToken && CFG.adminToken.length < 16) addIssue("warn", "VEYRA_ADMIN_TOKEN is shorter than 16 characters.");
  if (rewriteFailures.length) addIssue("warn", `${rewriteFailures.length} page(s) failed HTML/CSS/JS rewriting since boot and were served unrewritten as a fallback (links on those pages may point outside Veyra). Most recent: ${rewriteFailures[rewriteFailures.length - 1].url} — ${rewriteFailures[rewriteFailures.length - 1].message}`);


  const severityRankNum = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => severityRankNum[a.severity] - severityRankNum[b.severity]);

  return {
    generatedAt: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    runtime: { resourceProfile: CFG.resourceProfile, memoryLimitMb: CFG.memoryLimitMb, requestedCrawlerFetches: CFG.requestedMaxActiveFetches, configuredCrawlerFetches: CFG.maxActiveFetches, effectiveCrawlerFetches: effectiveCrawlerConcurrency(), browserKeepWarm: CFG.browserKeepWarm },
    processRole: byKey.processRole.effective,
    port: byKey.port.effective,
    crawlerRobotsInEffect: byKey.logicalRobots.effective,
    logicalRobotsInEffect: byKey.logicalRobots.effective,
    maxActiveFetchesInEffect: byKey.maxActiveFetches.effective,
    perHostConcurrencyInEffect: byKey.perHostConcurrency.effective,
    robotWorksetSizeInEffect: byKey.robotWorksetSize.effective,
    robotQueueCapacityInEffect: byKey.robotQueueCapacity.effective,
    counts: {
      error: issues.filter(i => i.severity === "error").length,
      warn: issues.filter(i => i.severity === "warn").length,
      info: issues.filter(i => i.severity === "info").length
    },
    browser: browserEngine.status(),
    failover: failoverController ? failoverController.report() : null,
    snapshots: snapshotStore ? snapshotStore.report() : null,
    config: veyraConfigModule.publicSummary(VEYRA_CONFIG),
    capacity: runtimeConfigSummary(),
    sessions: sessionManager.report(),
    vpn: vpnManager.status(),
    issues,
    groups: STATUS_VAR_DEFS.reduce((acc, def) => { (acc[def.group] ||= []).push(byKey[def.key]); return acc; }, {}),
    unrecognizedVars: unrecognized,
    unusedButSetVars: setUnused,
    recentRewriteFailures: rewriteFailures.slice(-20)
  };
}

function statusPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Veyra Status</title><style>
body{margin:0;background:#0e1116;color:#e7edf5;font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}
header{padding:16px 20px;border-bottom:1px solid #2a313b;position:sticky;top:0;background:#11151b;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px}
h1{font:700 18px system-ui;margin:0}
.pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font:600 12px system-ui;margin-left:8px}
.pill.err{background:#3a1a1a;color:#ff9f9f}.pill.warn{background:#3a2f14;color:#e9c36f}.pill.info{background:#122a3a;color:#8fc3ea}.pill.ok{background:#123a1e;color:#8fea9f}
main{padding:16px 20px;max-width:1100px;margin:0 auto}
section{margin-bottom:22px}
h2{font:700 14px system-ui;margin:0 0 10px;color:#c7d3e0}
.issue{display:flex;gap:10px;padding:9px 10px;border-radius:8px;margin-bottom:6px;align-items:flex-start}
.issue.error{background:#1c1010;border:1px solid #4a2020}
.issue.warn{background:#1c1710;border:1px solid #4a3a18}
.issue.info{background:#0f1a22;border:1px solid #204058}
.badge{font:700 10px system-ui;text-transform:uppercase;padding:2px 7px;border-radius:5px;white-space:nowrap}
.badge.error{background:#ff9f9f;color:#2a0d0d}.badge.warn{background:#e9c36f;color:#2a2005}.badge.info{background:#8fc3ea;color:#08202f}
table{width:100%;border-collapse:collapse;margin-bottom:14px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #1c2229;vertical-align:top}
th{color:#8b97a7;font-weight:600;font-size:11px;text-transform:uppercase}
.status-set{color:#8fea9f}.status-default{color:#8b97a7}.status-clamped{color:#e9c36f}.status-invalid{color:#ff9f9f}
.mono{font-family:inherit}
.empty{color:#5b6675;font-style:italic}
button{background:#1a2029;color:#dce5ef;border:1px solid #343d49;border-radius:7px;padding:7px 11px;cursor:pointer;font:600 12px system-ui}
</style></head><body>
<header><h1>Veyra — /status</h1><div id="pills"></div><button id="refresh">Refresh</button></header>
<main id="app">Loading…</main>
<script>
function esc(s){return String(s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]))}
function fmtVal(v){ if (Array.isArray(v)) return v.length ? esc(v.join(', ')) : '<span class="empty">(none)</span>'; if (v === '' || v === undefined || v === null) return '<span class="empty">(empty)</span>'; return esc(String(v)) }
async function load(){
  const r = await fetch('/api/debug/status');
  const d = await r.json();
  document.getElementById('pills').innerHTML =
    '<span class="pill err">'+d.counts.error+' error'+(d.counts.error===1?'':'s')+'</span>'+
    '<span class="pill warn">'+d.counts.warn+' warn'+(d.counts.warn===1?'':'s')+'</span>'+
    '<span class="pill info">'+d.counts.info+' info</span>'+
    '<span class="pill ok">'+d.crawlerRobotsInEffect+' logical robots · '+d.maxActiveFetchesInEffect+' network slots · '+d.perHostConcurrencyInEffect+'/host</span>';
  let html = '';
  html += '<section><h2>Real Browser Engine</h2><table><tbody>'+
    '<tr><td>Enabled</td><td>'+esc(String(d.browser.enabled))+'</td></tr>'+
    '<tr><td>Available</td><td>'+esc(String(d.browser.available))+'</td></tr>'+
    '<tr><td>Sessions</td><td>'+esc(d.browser.sessions+' / '+d.browser.maxSessions)+'</td></tr>'+
    '<tr><td>Pages</td><td>'+esc(d.browser.pages+' / '+d.browser.maxPages)+'</td></tr>'+
    '<tr><td>Contexts</td><td>'+esc(d.browser.contexts+' / '+d.browser.maxContexts)+'</td></tr>'+
    '</tbody></table></section>';
  html += '<section><h2>Issues</h2>';
  if (!d.issues.length) html += '<p class="empty">No configuration issues detected.</p>';
  else html += d.issues.map(i => '<div class="issue '+i.severity+'"><span class="badge '+i.severity+'">'+i.severity+'</span><div>'+esc(i.message)+'</div></div>').join('');
  html += '</section>';
  for (const [group, items] of Object.entries(d.groups)) {
    html += '<section><h2>'+esc(group)+'</h2><table><thead><tr><th>Variable</th><th>Raw value</th><th>Effective value</th><th>Status</th><th>Detail</th></tr></thead><tbody>';
    for (const v of items) {
      html += '<tr><td class="mono">'+esc(v.name)+(v.note?'<br><span class="empty">'+esc(v.note)+'</span>':'')+'</td><td class="mono">'+(v.present ? (v.secret ? '(hidden)' : fmtVal(v.raw)) : '<span class="empty">(not set)</span>')+'</td><td class="mono">'+fmtVal(v.secret ? (v.present ? '(hidden)' : '') : v.effective)+'</td><td class="status-'+v.status+'">'+esc(v.status)+'</td><td>'+esc(v.detail)+'</td></tr>';
    }
    html += '</tbody></table></section>';
  }
  document.getElementById('app').innerHTML = html;
}
document.getElementById('refresh').onclick = load;
load();
</script>
</body></html>`;
}
// The report names every live proxy session and its cookie count, which makes
// each id a browsing capability. It used to be public: one unauthenticated GET
// handed out the whole session table. It is an operator view, so it must be
// behind the same gate as the rest of /api/debug.
app.get("/api/debug/status", requireAdmin, (req, res) => res.json(buildStatusReport()));


app.get("/api/debug/jobs", requireAdmin, (req, res) => {
  res.json({ ok: true, jobs: [...jobs.values()].slice(-100).reverse().map(j => ({
    id: j.id, url: j.url, status: j.status, statusText: j.statusText, done: !!j.done, seed: !!j.seed,
    pageAccelerator: !!j.pageAccelerator, processed: j.counts?.processed ?? 0, linkCount: j.linkCount ?? j.links?.size ?? 0,
    createdAt: j.createdAt, finishedAt: j.finishedAt, sessionId: j.sessionId || null,
  })) });
});
app.get("/api/debug/requests", requireAdmin, (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 120));
  res.json({ ok: true, requests: requestLog.slice(-limit).reverse() });
});
app.get("/api/debug/metrics-history", requireAdmin, (req, res) => {
  const requested = Math.min(720, Math.max(1, Number(req.query.limit) || 180));
  const since = Number(req.query.since);
  const rows = metricsHistory.filter(x => !Number.isFinite(since) || Date.parse(x.at) >= since).slice(-requested);
  const recentErrors = serverLogs.filter(x => x.level === 'error').slice(-40).map(x => ({ at: x.time, source: x.source, message: String(x.message || '').slice(0, 240) }));
  res.json({ ok: true, intervalMs: 10000, samples: rows, current: rows.at(-1) || metricsSample(), issues: { pressure: !!runtimeGuard.pressure, critical: !!runtimeGuard.critical, recentErrors } });
});
app.get("/api/debug/logs", requireAdmin, (req, res) => {
  const level = String(req.query.level || "").toLowerCase();
  const source = String(req.query.source || "").toLowerCase();
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  
  let logs = source === "browser" ? clientLogBuffer : serverLogs;
  if (["error", "warn", "info", "debug"].includes(level)) logs = logs.filter(l => l.level === level);
  res.json({ ok: true, logs: logs.slice(-limit).reverse() });
});




const clientLogBuffer = [];
app.post("/api/debug/client-log", (req, res) => {
  try {
    const entry = req.body && typeof req.body === "object" ? req.body : {};
    const level = ["error", "warn", "info", "debug"].includes(String(entry.level)) ? String(entry.level) : "info";
    clientLogBuffer.push({ time: new Date().toISOString(), source: "CLIENT", level, message: String(entry.message || "").slice(0, 2000), url: String(entry.url || "").slice(0, 500), sessionId: String(entry.sessionId || "").slice(0, 64) });
    if (clientLogBuffer.length > 500) clientLogBuffer.splice(0, clientLogBuffer.length - 500);
    res.json({ ok: true, buffered: clientLogBuffer.length });
  } catch (e) { respondError(res, 400, "Invalid client log entry.", "CLIENT_LOG_INVALID"); }
});
app.get("/api/debug/client-log", requireAdmin, (req, res) => res.json({ ok: true, logs: clientLogBuffer.slice(-200) }));




app.get("/api/devtools/bridge.js", (req, res) => {
  try {
    const { source } = require("./browser/devtools-bridge");
    res.type("application/javascript").setHeader("Cache-Control", "public, max-age=300").send(`${source}\nwindow.installVeyraDevtools = installVeyraDevtools;\n`);
  } catch (e) { respondError(res, 500, "DevTools bridge unavailable.", "DEVTOOLS_BRIDGE_UNAVAILABLE"); }
});


app.get("/api/debug/system", requireAdmin, (req, res) => {
  const mem = process.memoryUsage();
  res.json({ ok: true, generatedAt: new Date().toISOString(), uptimeSec: Math.floor(process.uptime()),
    version: VEYRA_VERSION, node: process.version,
    memory: { rssMb: Math.round(mem.rss / 1048576), heapUsedMb: Math.round(mem.heapUsed / 1048576), heapTotalMb: Math.round(mem.heapTotal / 1048576), externalMb: Math.round(mem.external / 1048576) },
    load: { crawlerJobs: jobs.size, activeCrawls: activeCrawlCount(), queueDepth: crawlQueue.length, browserSessions: browserEngine.sessions.size, vpnConnections: vpnManager.status().connections },
    fullPageProxy: { enabled: true, version: fullPage.VERSION } });
});



const neuralRobotPool = new NeuralRobotPool({
  maxWorkers: 8,
  neuralModel,
  onCrawlObservation: observePublicCrawl,
  fetchPage: async (url, opts = {}) => acquisitionManager.fetch(url, {
    engine: "neural-crawler", timeoutMs: Math.min(CFG.requestTimeoutMs, Math.max(1000, Number(opts.timeoutMs) || CFG.requestTimeoutMs)),
    maxBytes: Math.min(CFG.maxProxyTextBytes, Math.max(65536, Number(opts.maxBytes) || CFG.maxProxyTextBytes)), retries: 0,
    skipRobots: new URL(url).pathname.toLowerCase() === "/robots.txt",
    observeCrawlResponses: learnFromPublicCrawls
  }),
  log: (level, source, msg) => serverLog(level, source, msg),
  onPageFound: page => indexNeuralPage(page, page?.query || "")
});
app.get("/api/neural/stats", (req, res) => res.json({ ok: true, mongo: mongoStore.status(), model: neuralModel.report(), trainer: { ...neuralTrainer.report(), publicCrawlTraining: learnFromPublicCrawls } }));
app.post("/api/neural/feedback", async (req, res) => {
  if (!trainingUrl(req.body?.url) || typeof req.body?.positive !== "boolean" || req.body?.accepted === false) {
    return res.status(400).json({ ok: false, error: "A public HTTP(S) URL and a boolean feedback value are required." });
  }
  const accepted = await neuralTrainer.enqueuePersistent({
    url: req.body?.url,
    positive: req.body?.positive,
    weight: req.body?.weight,
    source: "browser-feedback"
  });
  if (!accepted) return res.status(429).json({ ok: false, error: "The training queue is full. Try again later." });
  res.json({ ok: true, queued: neuralTrainer.report().queueSize, durable: mongoStore.connected });
});
function requireNeuralOperator(req, res, next) {
  res.set("Cache-Control", "no-store");
  if (isAdminRequest(req)) return next();
  return respondError(res, 403, "Only Veyra administrators can manage the neural crawler and model.", "ADMIN_REQUIRED");
}
app.post("/api/neural/reset", requireNeuralOperator, (req, res) => { neuralTrainer.queue.length = 0; neuralModel.reset(); neuralModel.save(); res.json({ ok: true }); });
app.get("/api/robots/status", requireNeuralOperator, (req, res) => res.json(neuralRobotPool.report()));
app.get("/api/robots/log", requireNeuralOperator, (req, res) => res.json(neuralRobotPool.getLog(Math.min(100, Number(req.query.limit) || 50))));
app.post("/api/robots/crawl", async (req, res) => {
  try {
    const seeds = req.body.seeds || (req.body.seed ? [req.body.seed] : []);
    if (!seeds.length) return res.status(400).json({ error: "No seed URLs provided" });
    const query = req.body.query || "";
    const opts = { maxDepth: Number(req.body.maxDepth ?? 3), maxPages: Number(req.body.maxPages ?? 50) };
    const result = await neuralRobotPool.startCrawl(seeds, query, opts);
    res.json({ ok: true, results: result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/neural/index", async (req, res) => {
  try {
    const seeds = req.body?.seeds || (req.body?.seed ? [req.body.seed] : []);
    if (!Array.isArray(seeds) || !seeds.length) return res.status(400).json({ ok: false, error: "No seed URLs provided" });
    const query = String(req.body?.query || "").slice(0, CFG.maxSearchQueryChars);
    const maxPages = Math.min(CFG.indexAiMaxPages, Math.max(1, Number(req.body?.maxPages) || CFG.indexAiMaxPages));
    const requestedDepth = req.body?.maxDepth == null ? CFG.indexAiMaxDepth : Number(req.body.maxDepth);
    const maxDepth = Number.isInteger(requestedDepth) ? Math.min(CFG.indexAiMaxDepth, Math.max(0, requestedDepth)) : CFG.indexAiMaxDepth;
    const normalized = [...new Set(seeds.map(seed => normalizeUrl(seed)).filter(Boolean))].slice(0, 8);
    if (!normalized.length) return res.status(400).json({ ok: false, error: "No public HTTP(S) seed URLs provided" });
    const result = await neuralRobotPool.startCrawl(normalized, query, { maxPages: Math.ceil(maxPages / normalized.length), maxDepth });
    res.json({ ok: true, indexed: true, provider: "veyra-index", seeds: normalized.length, results: result.map(x => ({ seed: x.seed, status: x.status, stats: x.result?.stats || null, error: x.error || null })), index: searchIndexStats() });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post("/api/robots/feedback", async (req, res) => {
  try {
    if (!trainingUrl(req.body?.url) || typeof req.body?.clicked !== "boolean") {
      return res.status(400).json({ ok: false, error: "A public HTTP(S) URL and a boolean click value are required." });
    }
    const accepted = await neuralTrainer.enqueuePersistent({ url: req.body.url, positive: req.body.clicked, weight: req.body.relevance || 0.5, source: "robot-feedback" });
    if (!accepted) return res.status(429).json({ ok: false, error: "The training queue is full. Try again later." });
    res.json({ ok: true, queued: neuralTrainer.report().queueSize, durable: mongoStore.connected });
  }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/robots/reset", requireNeuralOperator, (req, res) => { neuralRobotPool.resetAll(); res.json({ ok: true }); });



app.get("/api/challenge/status", (req, res) => res.json({
  status: "disabled", detectionEnabled: true, cookieDomains: 0, totalCookies: 0, challengeCacheSize: 0
}));
app.post("/api/challenge/solve", (req, res) => {
  return respondError(res, 410, "Automatic challenge solving is disabled. Complete the security check on the original site.", "CHALLENGE_SOLVER_DISABLED");
});
app.get("/api/challenge/check", (req, res) => {
  const html = req.query.html || "";
  const statusCode = Number(req.query.statusCode) || 200;
  res.json({ isChallenge: isChallengePage(html, statusCode), type: detectChallengeType(html) });
});



let castServer = null;
let wsRelay = null;
let relayTunnel = null;



let internetManager = new InternetConnectionManager();


app.get("/api/cast/stats", requireAdmin, (req, res) => res.json(castServer ? castServer.getStats() : { error: "Cast server not available" }));
app.get("/api/cast/sessions", requireAdmin, (req, res) => res.json(castServer ? castServer.listSessions() : { error: "Cast server not available" }));
// A cast session is controlled by whichever client created it. The pairing code
// is what the phone uses to join, and it used to be published by the listing
// endpoint, so anyone could join another user's cast as its display. Creation
// now mints a cast token that the controlling client must present; the code is
// returned only in this response.
function castSessionFor(req, res) {
  const id = String(req.params.sessionId || "");
  const session = castServer?.sessions?.get(id);
  const token = String(req.get("x-veyra-cast-token") || "");
  if (!session || !session.castToken || token.length !== session.castToken.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(session.castToken))) {
    respondError(res, 404, "Cast session not found.", "CAST_SESSION_NOT_FOUND");
    return null;
  }
  return session;
}
app.post("/api/cast/create", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  const session = castServer.createSessionViaPoll();
  session.castToken = crypto.randomBytes(24).toString("base64url");
  res.json({ ok: true, sessionId: session.id, pairingCode: session.pairingCode, castToken: session.castToken, qrPayload: castServer.buildQrPayload(session.id, session.pairingCode), qrUrl: castServer.buildQrUrl(session.id, session.pairingCode) });
});
app.get("/api/cast/poll/:sessionId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  if (!castSessionFor(req, res)) return;
  const msgs = castServer.pollSession(req.params.sessionId);
  if (msgs === null) return res.status(404).json({ ok: false, error: "Cast session not found", code: "CAST_SESSION_NOT_FOUND" });
  res.json({ ok: true, messages: msgs });
});
app.post("/api/cast/push/:sessionId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  if (!castSessionFor(req, res)) return;
  const result = castServer.browserPush(req.params.sessionId, req.body);
  if (!result.ok) return res.status(404).json(result);
  res.json(result);
});
app.post("/api/cast/send/:sessionId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  if (!castSessionFor(req, res)) return;
  const result = castServer.sendToDevice(req.params.sessionId, req.body || {});
  if (!result.ok) return res.status(404).json(result);
  res.json(result);
});
app.post("/api/cast/close/:sessionId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  if (!castSessionFor(req, res)) return;
  res.json(castServer.closeSession(req.params.sessionId, String(req.body?.reason || "client_closed")));
});

app.post("/api/cast/device/join", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  const { sessionId, code, deviceId, name, type, connection } = req.body || {};
  const result = castServer.joinDeviceViaPoll(sessionId, code, deviceId, { name, type, connectionType: connection });
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
});
app.get("/api/cast/device/poll/:deviceId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  const result = castServer.pollDevice(req.params.deviceId);
  if (!result.ok) return res.status(404).json(result);
  res.json(result);
});
app.post("/api/cast/device/push/:deviceId", (req, res) => {
  if (!castServer) return res.status(503).json({ error: "Cast server not available" });
  castServer.pushToDevicePoll(req.params.deviceId, req.body);
  res.json({ ok: true });
});




const internetSessionId = req => String(req.body?.sessionId || req.body?.sid || req.query?.sessionId || req.query?.sid || "ui").trim().slice(0, 128) || "ui";
app.get("/api/internet", (req, res) => {
  if (!internetManager) return res.status(503).json({ ok: false, error: "Internet manager not available", code: "INTERNET_UNAVAILABLE" });
  const sid = internetSessionId(req), selected = internetManager.getProfile(sid);
  res.json({ ok: true, sessionId: sid, selected, currentProfile: selected?.profileId || internetManager.getCurrentProfile(), profiles: internetManager.getAvailableProfiles(), report: internetManager.report() });
});
app.get("/api/internet/report", (req, res) => res.json(internetManager ? { ok: true, ...internetManager.report() } : { ok: false, error: "Internet manager not available", code: "INTERNET_UNAVAILABLE" }));
app.get("/api/internet/profile", (req, res) => res.json(internetManager ? { ok: true, sessionId: internetSessionId(req), profile: internetManager.getProfile(internetSessionId(req)) } : { ok: false, error: "Internet manager not available", code: "INTERNET_UNAVAILABLE" }));
app.post("/api/internet/profile", async (req, res) => {
  if (!internetManager) return res.status(503).json({ ok: false, error: "Internet manager not available", code: "INTERNET_UNAVAILABLE" });
  try {
    const sid = internetSessionId(req), id = String(req.body?.profile || req.body?.profileId || "auto").trim().toLowerCase();
    const config = req.body?.config && typeof req.body.config === "object" ? req.body.config : {};
    const selected = internetManager.setProfile(sid, id, config);
    
    
    
    if (["auto", "lan"].includes(id)) {
      vpnManager.disconnect(sid);
      res.json({ ok: true, sessionId: sid, profile: selected, transport: { mode: "direct", connected: false } });
      return;
    }
    const transportId = `internet_${crypto.createHash("sha256").update(sid).digest("hex").slice(0, 16)}`;
    const raw = config.wireguard || config.config
      ? { id: transportId, name: `${id} internet`, type: "wireguard", config: String(config.wireguard || config.config), provider: id }
      : { id: transportId, name: `${id} internet`, type: String(config.type || "").toLowerCase(), server: String(config.proxy || config.server || ""), username: String(config.username || ""), password: String(config.password || ""), provider: id };
    const parsed = vpnManager.addProfile(raw);
    if (!parsed) return respondError(res, 400, "A valid proxy URL or WireGuard configuration is required for this internet profile.", "INTERNET_TRANSPORT_REQUIRED");
    const health = await vpnManager.checkProfile(parsed.id);
    const connected = vpnManager.connect(sid, parsed.id, { source: "internet" });
    sessionRecord(sid).vpnProfileId = parsed.id;
    res.json({ ok: true, sessionId: sid, profile: selected, transport: { mode: parsed.type, connected: true, vpn: connected, health } });
  } catch (e) { respondError(res, e.status || vpnErrStatus(e.code), e.message, e.code || "INTERNET_PROFILE_ERROR"); }
});
const testInternet = async (req, res) => {
  if (!internetManager) return res.status(503).json({ ok: false, error: "Internet manager not available", code: "INTERNET_UNAVAILABLE" });
  try {
    const sid = internetSessionId(req), vpn = vpnManager.sessionInfo?.(sid);
    if (vpn?.connected) return res.json({ ok: true, sessionId: sid, transport: "vpn", ...(await vpnManager.exitIpForSession(sid)) });
    res.json({ ok: true, sessionId: sid, transport: "direct", ...internetManager.testConnection(sid) });
  }
  catch (e) { respondError(res, 400, e.message, e.code || "INTERNET_TEST_ERROR"); }
};
app.get("/api/internet/test", testInternet);
app.post("/api/internet/test", testInternet);
app.get("/status", (req, res, next) => {
  if (!CFG.adminGate || isAdminRequest(req)) return next();
  
  
  
  
  const acceptsHtml = /text\/html/i.test(String(req.get("Accept") || ""));
  if (!acceptsHtml) return res.status(403).type("html").send("<!doctype html><title>Veyra</title><body style=\"font:15px system-ui;background:#0e1014;color:#e8eaee;display:grid;place-items:center;min-height:100vh;margin:0\"><p>This page is for Veyra administrators. Open it from the Veyra app while signed in as an admin, or send the X-Veyra-Admin-Token header.</p></body>");
  
  
  
  try {
    const target = new URL(CFG.frontendUrl);
    target.searchParams.set("veyra_route", "/dev");
    return res.redirect(302, target.toString());
  } catch {
    return res.status(403).type("html").send("<!doctype html><title>Veyra</title><body style=\"font:15px system-ui;background:#0e1014;color:#e8eaee;display:grid;place-items:center;min-height:100vh;margin:0\"><p>This page is for Veyra administrators. Open it from the Veyra app while signed in as an admin, or send the X-Veyra-Admin-Token header.</p></body>");
  }
});
app.get("/status", (req, res) => res.type("html").send(statusPage()));

app.get("/console", (req, res) => res.set("Cache-Control", "no-store").type("html").send(renderConsolePage()));






function proxyRoutingPair(url, session) {
  const sid = liveSessionId(session);
  const pageUrl = sid && typeof url === "string" && normalizeUrl(url);
  return pageUrl ? { pageUrl, sid } : null;
}
function proxiedPageFromReferer(req) {
  const raw = String(req.get("Referer") || "");
  if (!raw) return null;
  try {
    const r = new URL(raw);
    // Same-host is the trust condition here; requestOrigin() is for redirects
    // and deliberately ignores an unvalidated Host.
    if (r.host.toLowerCase() !== String(req.get("host") || "").toLowerCase()) return null;
    const q = r.searchParams;
    if (r.pathname.startsWith("/api/form-get/")) {
      const [, , , target, sid] = r.pathname.split("/");
      return proxyRoutingPair(decodePathToken(target || ""), decodePathToken(sid || ""));
    }
    if (r.pathname === "/api/view" || r.pathname === "/api/resource") {
      return proxyRoutingPair(q.get("url") || q.get("target") || q.get("u"), q.get("sid"));
    }
    return proxyRoutingPair(q.get("__veyra_url"), q.get("__veyra_sid"))
      || proxyRoutingPair(q.get("url"), q.get("sid"));
  } catch { return null; }
}




const scriptDirsBySession = new Map();
// Asset directories seen recently, across sessions. Cookie-less chunk requests
// from a sandboxed frame arrive with no session, but the sibling bundle they
// are importing is usually served from a directory this process fetched
// seconds earlier; each candidate is HEAD-probed before use.
const scriptDirsRecent = [];
function noteScriptDirGlobal(dir) {
  const at = scriptDirsRecent.indexOf(dir);
  if (at >= 0) scriptDirsRecent.splice(at, 1);
  scriptDirsRecent.unshift(dir);
  if (scriptDirsRecent.length > 40) scriptDirsRecent.length = 40;
}
function noteScriptDir(sid, url) {
  try { const u = new URL(url); noteScriptDirGlobal(u.origin + u.pathname.replace(/[^/]*$/, "")); } catch {}
  if (!sessionManager.has(sid) || sessionManager.checkLimit(sid)) return;
  let dir; try { const u = new URL(url); dir = u.origin + u.pathname.replace(/[^/]*$/, ""); } catch { return; }
  const list = (scriptDirsBySession.get(sid) || []).filter(d => d !== dir);
  list.unshift(dir); if (list.length > 8) list.length = 8;
  scriptDirsBySession.delete(sid); scriptDirsBySession.set(sid, list);
  while (scriptDirsBySession.size > 2000) scriptDirsBySession.delete(scriptDirsBySession.keys().next().value);
}
// Candidate directories for a chunk the page imported by a relative path.
// Same-origin directories go first, but they must not consume the whole
// candidate window: a page that loads several of its own scripts fills the
// pool with same-origin directories, so the CDN that actually serves the
// chunk (store.fastly.steamstatic.com for Steam, github.githubassets.com for
// GitHub) was never probed and the chunk 404'd in the browser. Reserve part
// of the window for other origins.
function rankScriptDirs(pool, origin) {
  const sameOriginDirs = pool.filter(dir => new URL(dir).origin === origin);
  const otherOriginDirs = pool.filter(dir => new URL(dir).origin !== origin);
  return [...new Set([...sameOriginDirs.slice(0, 4), ...otherOriginDirs.slice(0, 4), ...sameOriginDirs, ...otherOriginDirs])];
}
// A chunk can only be served if the candidate is really that kind of file.
// Sites answer an unknown path with their home page (200 text/html), so a
// status check alone accepted HTML for a `.js` import and the browser
// executed a document as a script. Match the content type to the request.
function chunkContentTypeMatches(relative, contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (!ct) return true;
  if (/\.css(?:[?#]|$)/i.test(relative)) return /^text\/css\b/.test(ct);
  if (/\.(?:m?js|jsx)(?:[?#]|$)/i.test(relative)) return /(?:javascript|ecmascript)/.test(ct);
  return true;
}
async function resolveEscapedChunk(sid, relative, pageUrl) {
  const origin = new URL(pageUrl).origin;
  // Bundles are often hosted on a CDN origin (GitHub keeps its chunks on
  // github.githubassets.com). Prefer the page's own origin, then any other
  // origin this session actually loaded a script from; each candidate is
  // validated with a HEAD probe, so an unrelated guess costs nothing.
  const allDirs = scriptDirsBySession.get(sid) || [];
  const pool = allDirs.length ? [...allDirs, ...scriptDirsRecent] : scriptDirsRecent;
  const candidates = rankScriptDirs(pool, origin).slice(0, 8).map(dir => {
    try { return normalizeUrl(new URL(relative, dir).href); } catch { return null; }
  }).filter(Boolean);
  // A sequential probe made a missing ChatGPT/module chunk wait up to six
  // upstream timeouts. Probe the small candidate set concurrently and cap each
  // request; the first valid response wins, otherwise normal fallback proceeds.
  const probes = candidates.map(async candidate => {
    const probe = await fetchCached(candidate, {
      method: "HEAD", sessionId: sid, retries: 0, limit: 0, referrer: pageUrl,
      timeout: Math.min(CFG.requestTimeoutMs, 1800), noCache: true
    });
    if (probe.status >= 400) throw new Error("Escaped chunk candidate not found");
    if (!chunkContentTypeMatches(relative, probe.contentType)) throw new Error("Escaped chunk candidate is not this file type");
    return candidate;
  });
  try { return await Promise.any(probes); } catch { return null; }
}
// Multiple tabs can share a session. Recover only complete routing pairs
// from this request or its own referer, never another tab's last page.
function liveSessionId(value) {
  const sid = String(value || "").trim();
  return /^[A-Za-z0-9_-]{16,80}$/.test(sid) && !sessionManager.isTerminated(sid) && sessionManager.has(sid) ? sid : "";
}
function escapedPageContext(req, { allowLegacyQuery = true } = {}) {
  const q = req.query || {};
  return proxyRoutingPair(q.__veyra_url, q.__veyra_sid)
    || proxiedPageFromReferer(req)
    || (allowLegacyQuery ? proxyRoutingPair(q.url, q.sid) : null);
}
// Orphaned subresources: pages loaded inside the app's sandboxed third-party
// iframe send asset requests with an origin-only (or missing) Referer and no cookies
// (Chrome blocks third-party iframe cookies), so no session context can be
// recovered from the request itself and the asset 404s — YouTube's
// dynamically-injected chunks are the canonical case. Remember the last
// page each client resolved, and resolve these orphaned requests against it
// as a GUEST fetch: a fresh guest session per request (empty sid), no
// session cookies, so nothing leaks across sessions or clients.
const clientLastResolvedPage = new Map();
function noteClientResolvedPage(req, pageUrl, sid) {
  const key = String(req.ip || "");
  if (!key || !sid) return;
  const rec = sessionManager.peek(sid);
  if (!rec || sessionManager.checkLimit(sid)) return;
  // Never retain a private page at IP scope. A short-lived YouTube origin
  // hint is enough for its cookie-less public app bundles, not its video URL.
  let url;
  try { url = new URL(pageUrl); } catch { return; }
  if (rec.incognito) return;
  clientLastResolvedPage.delete(key);
  clientLastResolvedPage.set(key, { origin: url.origin, sid, expires: Date.now() + 15_000 });
  while (clientLastResolvedPage.size > 4000) clientLastResolvedPage.delete(clientLastResolvedPage.keys().next().value);
}
function orphanedPageContext(req) {
  const key = String(req.ip || "");
  const context = clientLastResolvedPage.get(key);
  if (!context) return null;
  if (Date.now() >= context.expires || !liveSessionId(context.sid)) {
    clientLastResolvedPage.delete(key);
    return null;
  }
  // Any asset request can arrive without a referer: pages that declare
  // `referrer: origin` (chatgpt.com among them) send the proxy origin and no
  // path, and third-party iframes have no cookies, so the chunk cannot be
  // tied back to a page from the request alone. Only file-like paths are
  // resolved this way, always as a cookie-less guest fetch against the
  // origin, so nothing a session owns can leak.
  const path = req.path || "";
  const fileLike = /\.(?:m?js|css|wasm|json|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|mp4|webm|mp3|m4a)$/i.test(path);
  const youtubeApp = /^\/s\/(?:desktop|player)\//.test(path);
  if (!fileLike && !youtubeApp) return null;
  return { pageUrl: context.origin + "/", sid: "" };
}
// Resolve an escaped (path-based) request path onto the real site URL. The
// site copies its own query string when it builds links, and the runtime's
// escaped URLs keep Veyra's routing params in it — strip the ones that
// belong to Veyra (a live session id / from marker) so the real target URL
// does not inherit them.
function resolveEscapedTarget(escaped, pageUrl) {
  try {
    const parsed = new URL(escaped, "http://veyra.escaped.invalid");
    if (parsed.search) {
      const popupRoute = parsed.searchParams.has("__veyra_url") && parsed.searchParams.has("__veyra_sid");
      const strip = new Set([...parsed.searchParams.keys()].filter(k => /^__veyra/i.test(k) || (popupRoute && k === "veyra_popup")
        || ((k === "sid" || k === "from") && liveSessionId(parsed.searchParams.get(k)))));
      if (strip.size) {
        parsed.search = parsed.search.slice(1).split("&").filter(value => {
          try { return !strip.has(decodeURIComponent(value.split("=")[0].replace(/\+/g, " "))); }
          catch { return true; }
        }).join("&");
      }
    }
    return normalizeUrl(new URL(parsed.pathname + parsed.search + parsed.hash, pageUrl).href);
  } catch { return null; }
}
const VEYRA_API_ROUTES = new Set(["view", "resource", "download", "form-get", "open", "crawl", "search", "suggest", "browser", "debug", "session", "sessions", "config", "vpn", "extensions", "status", "health"]);
app.use(async (req, res, next) => {
  if (!CFG.proxyRelativeFallback || res.headersSent) return next();
  
  
  
  let escaped = req.originalUrl;
  if (req.path.startsWith("/api/")) {
    const first = req.path.slice(5).split("/")[0];
    if (VEYRA_API_ROUTES.has(first)) return next();
    escaped = req.originalUrl.replace(/^[/]api[/]/, "");
  }
  
  
  
  
  
  const isDocument = documentNavigation(req);
  const reserved = isReservedOriginPath(req.path);
  let ctx = escapedPageContext(req, { allowLegacyQuery: !reserved });
  // Orphaned subresource fallback: remember the page this client last
  // resolved so cookie-less, origin-only-referer asset requests can still
  // be resolved (as guest fetches) instead of 404ing.
  if (ctx && isDocument) noteClientResolvedPage(req, ctx.pageUrl, ctx.sid);
  if (!ctx && !isDocument && !reserved) ctx = orphanedPageContext(req);
  if (!ctx) return next();
  let target = null;
  if (escaped !== req.originalUrl && /[.](m?js|css|wasm|json|map)([?#]|$)/i.test(req.path)) target = await resolveEscapedChunk(ctx.sid, escaped, ctx.pageUrl);
  if (!target) target = resolveEscapedTarget(escaped, ctx.pageUrl);
  if (!target) return next();
  const mode = isDocument ? "view" : "resource";
  // Mark referer-only navigations before returning HTML. Browsers can start
  // loading relative assets before any injected runtime updates the URL.
  const mark = isDocument && req.method === "GET" && !req.query?.__veyra_url && !req.query?.__veyra_sid && escapedPathFor(target);
  if (mark && ctx.sid) return markEscapedNavigation(req, res, mark, ctx.sid);
  const exact = isDocument && req.query?.__veyra_youtube_inline === "1"
    ? proxyRoutingPair(req.query?.__veyra_url, req.query?.__veyra_sid) : null;
  const exactVideo = exact && watchVideo(exact.pageUrl);
  const inline = exactVideo && watchVideo(target)?.videoId === exactVideo.videoId ? "1" : undefined;
  Object.defineProperty(req, "query", { value: { url: target, sid: ctx.sid, from: ctx.pageUrl, __veyra_youtube_inline: inline }, writable: true, configurable: true });
  try {
    if (mode === "view" && req.method === "GET") await proxyViewGet(req, res);
    else await proxyRequest(req, res, mode);
  } catch (e) {
    if (res.headersSent) return next(e);
    const isView = mode === "view";
    respondError(res, e.code === "VPN_KILL_SWITCH" ? 503 : 502,
      `${isView ? "Veyra could not load this page" : "Veyra resource error"}: ${e.upstreamMessage || e.message}`,
      isView && /^UPSTREAM_[A-Z0-9_]+$/.test(String(e.code || "")) ? e.code : "PROXY_RELATIVE_FALLBACK_ERROR",
      { requestId: req.veyraRequestId, upstreamCode: e.upstreamCode || networkErrorCode(e) || null });
  }
});
// User-facing search links on the API hostname are not API endpoints.
// Try proxy recovery first so an upstream site's own /search stays in its tab.
app.get(["/search", "/browse"], (req, res, next) => {
  const destination = String(req.get("Sec-Fetch-Dest") || "").toLowerCase();
  if ((destination && destination !== "document") || !documentNavigation(req)) return next();
  if (Object.hasOwn(req.query, "__veyra_url") || Object.hasOwn(req.query, "__veyra_sid") || proxiedPageFromReferer(req)) return next();
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 600) : "";
  if (/^\/browse\/?$/i.test(req.path) && !q) return next();
  let target;
  try { target = new URL(CFG.frontendUrl); } catch { return next(); }
  if (!/^https?:$/.test(target.protocol) || target.origin === requestOrigin(req)) return next();
  target.searchParams.set("veyra_route", "search");
  if (q) target.searchParams.set("q", q);
  if (["web", "index", ...SEARCH_VERTICALS].includes(req.query.type)) target.searchParams.set("type", req.query.type);
  if (req.query.incognito === "1") target.searchParams.set("incognito", "1");
  return res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" }).redirect(302, target.href);
});

app.use((req, res, next) => {
  if (res.headersSent) return next();
  if (req.path.startsWith("/api/")) return respondError(res, 404, "Unknown Veyra API route.", "NOT_FOUND");
  res.status(404).type("html").send(brandNotFoundHtml(CFG.frontendUrl));
});


app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const isApi = req.path.startsWith("/api/") || req.path === "/health";
  if (err.type === "entity.parse.failed" && err.status === 400) {
    if (isApi) return respondError(res, 400, "Malformed request body.", "INVALID_REQUEST_BODY", { requestId: req.veyraRequestId });
    return res.status(400).type("text/plain").send("Malformed request body.");
  }
  if (err.type === "entity.too.large" && err.status === 413) {
    if (isApi) return respondError(res, 413, "Request body exceeds Veyra's size limit.", "REQUEST_BODY_TOO_LARGE", { requestId: req.veyraRequestId });
    return res.status(413).type("text/plain").send("Request body too large.");
  }
  serverLog("error", "HTTP", err.stack || err.message || String(err), { requestId: req.veyraRequestId });
  if (isApi) return respondError(res, 500, "Veyra encountered an internal server error.", "INTERNAL_ERROR", { requestId: req.veyraRequestId });
  res.status(500).type("text/plain").send("Veyra server error.");
});
process.on("uncaughtException", err => { serverLog("error", "SYSTEM", `Uncaught exception: ${err.stack || err}`); });
process.on("unhandledRejection", reason => { serverLog("error", "SYSTEM", `Unhandled rejection: ${reason?.stack || reason}`); });

if (!IS_THREAD_WORKER) setInterval(async () => {
  sweepAbandonedCrawls();
  const cutoff = Date.now() - CFG.maxJobAgeMs;
  for (const [id, job] of jobs) {
    if (job.done && Date.parse(job.finishedAt || job.createdAt) < cutoff) {
      await sourceStore.delete(job);
      jobs.delete(id);
      if (activeByRoot.get(job.root) === id) activeByRoot.delete(job.root);
    }
  }
}, 60000).unref();

async function hydrateSearchFromMongo() {
  if (!mongoStore.enabled) return 0;
  try { const rows = await mongoStore.loadSearchDocuments(CFG.maxIndexDocs); let loaded = 0; for (const row of rows) { if (!row?.url) continue; const doc = { ...row, termFreq: new Map(Object.entries(row.termFreq || {})) }; delete doc._id; addIndexedDocument(doc); loaded += 1; } mongoStore.stats.hydrated += loaded; if (loaded) serverLog("info", "MONGO", `Hydrated ${loaded} search document(s) from MongoDB.`); return loaded; } catch (e) { serverLog("warn", "MONGO", `Search index hydration skipped: ${e.message}`); return 0; }
}

async function hydrateNeuralFromMongo() {
  if (!mongoStore.enabled || !mongoStore.connected) return { model: false, feedback: 0 };
  let modelLoaded = false, feedbackLoaded = 0;
  try {
    const snapshot = await mongoStore.loadNeuralModel("relevance-v1");
    if (snapshot && neuralModel.loadData(snapshot)) modelLoaded = true;
    const qualitySnapshot = await mongoStore.loadNeuralModel("answer-quality-v1");
    const qualityLoaded = !!(qualitySnapshot && aiAnswerEngine.qualityModel.loadData(qualitySnapshot));
    const queued = await mongoStore.loadQueuedNeuralFeedback(neuralTrainer.maxQueue, { publicCrawlTraining: learnFromPublicCrawls });
    for (const item of queued) if (neuralTrainer.enqueue(item)) feedbackLoaded += 1;
    if (modelLoaded || feedbackLoaded || qualityLoaded) serverLog("info", "NEURAL", `Hydrated relevance=${modelLoaded}, answer-quality=${qualityLoaded}, queued feedback=${feedbackLoaded} from MongoDB.`);
  } catch (e) { serverLog("warn", "NEURAL", `Mongo neural hydration skipped: ${e.message}`); }
  return { model: modelLoaded, feedback: feedbackLoaded };
}

let veyraServerStarted = false;
// A sleeping backend is the slowest possible first page: the platform has to
// boot the container before it can even answer /health, which is tens of
// seconds the visitor spends staring at a spinner. Cron from CI is not reliable
// enough on a free plan (an "every 5 minutes" schedule runs every few hours), so
// an always-on deployment can keep a sleeping one awake instead: point
// VEYRA_WARM_URL at the backend and this process pings its /health on a short
// interval. No-op unless the variable is set, and never on the target itself.
function startBackendWarm() {
  const target = String(process.env.VEYRA_WARM_URL || "").trim().replace(/\/+$/, "");
  if (!target) return;
  const self = String(process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_API_ORIGIN || "").trim().replace(/\/+$/, "");
  if (self && self === target) return;
  const everyMs = Math.max(60000, numberEnv("VEYRA_WARM_INTERVAL_MS", 240000, 60000, 3600000));
  const ping = () => fetch(`${target}/health`, { headers: { "cache-control": "no-cache", "user-agent": "Veyra-Keepwarm/1.0" }, signal: AbortSignal.timeout(20000) })
    .then(r => { if (!r.ok) serverLog("warn", "SYSTEM", `Keep-warm ping to ${target} answered ${r.status}`); r.body?.cancel?.(); })
    .catch(e => serverLog("warn", "SYSTEM", `Keep-warm ping to ${target} failed: ${e.message}`));
  serverLog("info", "SYSTEM", `Keep-warm enabled: ${target} every ${Math.round(everyMs / 1000)}s`);
  void ping();
  setInterval(ping, everyMs).unref();
}

function startVeyraServer() {
  if (veyraServerStarted) return false;
  veyraServerStarted = true;

  if (CFG.processRole !== "worker") {
    let shuttingDown = false;
    let httpServer = null;
    const hydratePersistence = async () => {
    try {
      // Keep durable state fail-open: an unavailable or slow MongoDB instance must
      // never prevent Render from detecting this process's HTTP listener.
      await authStore.ready;
      await mongoStore.connect();
      await hydrateNeuralFromMongo();
      neuralTrainer.start();

      if (mongoStore.enabled) {
        try {
          await loadConfiguredVpnProfiles();
        } catch (e) { serverLog('warn', 'VPN', `Failed to load VPN profiles from MongoDB: ${e.message}`); }
      }
      await hydrateSearchFromMongo();
      serverLog("info", "SYSTEM", "Persistence hydration completed.");
      if (boolEnv("INDEX_REFERENCE_BOOTSTRAP", process.env.RENDER === "true") && CFG.indexSeedCrawl && !sessionManager.sleeping) {
        // A small deployment-time baseline, independent of guest searches.
        // The existing public crawler enforces robots, URL safety and noindex.
        const sources = [
          "https://docs.python.org/3/tutorial/datastructures.html",
          "https://pandas.pydata.org/docs/reference/index.html",
          "https://developer.mozilla.org/en-US/docs/Web/JavaScript",
          "https://www.indianrail.gov.in/enquiry/StaticPages/StaticEnquiry.jsp?StaticPage=index.html",
          "https://www.india.gov.in/services/details/passport-seva-apply-for-ordinary-passport",
          "https://www.isro.gov.in/LaunchMissions.html",
          "https://www.tajmahal.gov.in/"
        ].filter(url => !searchIndex.has(normalizeUrl(url)));
        // One short crawl per source, sequential to leave workers for user requests.
        void (async () => {
          for (const url of sources) await neuralRobotPool.startCrawl([url], "", { maxDepth: 1, maxPages: 5 });
        })().catch(error => serverLog("warn", "SEARCH", `Reference bootstrap skipped: ${error.message}`));
      }
    } catch (err) {
      serverLog("warn", "SYSTEM", `Persistence hydration skipped: ${err.stack || err}`);
    }
    };
    const startServer = () => {
      httpServer = app.listen(PORT, "0.0.0.0", () => {
      // Keep client keep-alive connections open much longer than Node's 5 s
      // default so the browser reuses one warm TCP/TLS connection across
      // navigations and API calls instead of re-handshaking each time.
      httpServer.keepAliveTimeout = 65000;
      httpServer.headersTimeout = 70000;
      serverLog("info", "SYSTEM", `Veyra server listening on ${PORT}`);
      serverLog("info", "CONFIG", `Plan ${VEYRA_CONFIG.plan.label} (${CFG.plan}, ${VEYRA_CONFIG.plan.ramMb}MB / ${VEYRA_CONFIG.plan.cpu} CPU, via ${VEYRA_CONFIG.planSource}) — ${CFG.maxActiveJobs} crawlers × ${CFG.maxActiveFetches} fetches, ${CFG.parseWorkers} parse workers, ${CFG.maxProxySessions} sessions, ${CFG.maxBrowserSessions} browser sessions.`);
      serverLog("info", "MONGO", mongoStore.status().configured ? `MongoDB configured (${CFG.mongoDb}); persistence/cache is fail-open.` : "MongoDB not configured; using local/ephemeral persistence where applicable.");
      // Say plainly where relay identities live. On a container deploy the
      // application directory is replaced, so an identity kept there is gone on
      // the next release and a permanent relay using its code stops. That is a
      // hosting configuration problem, and it should be visible in the log
      // rather than discovered when a relay dies.
      const relayStore = relayIdentities.report();
      if (relayStore.backing === "app-directory") {
        serverLog("warn", "RELAY", "Relay identities are stored inside the application directory; a redeploy discards them. Set VEYRA_DATA_DIR to a persistent disk, or MONGODB_URI, so a permanent relay survives a release.");
      } else {
        const where = relayStore.backing === "mongodb" ? "MongoDB" : "the configured data directory";
        serverLog("info", "RELAY", `Relay identities persist via ${where} (${relayStore.identities} live, ${relayStore.accounts} account).`);
      }
      for (const e of VEYRA_CONFIG.errors) serverLog("error", "CONFIG", e);
      for (const w of VEYRA_CONFIG.warnings) serverLog("warn", "CONFIG", w);
      pumpIndexSeeds().catch(e => serverLog("warn", "SEARCH", `Seed startup failed: ${e.message}`));
      if (CFG.indexRefreshMs > 0) setInterval(() => pumpIndexSeeds().catch(e => serverLog("warn", "SEARCH", `Seed scheduler failed: ${e.message}`)), 30000).unref();
      startBackendWarm();
      
      
      try {
        castServer = new CastServer(httpServer, (level, source, msg) => serverLog(level, source, msg), { frontendUrl: CFG.frontendUrl, allowUpgrade: () => accessPolicy.loaded && !accessGate.staffOnly });
        serverLog("info", "CAST", `Cast server upgraded to ${castServer.useWebSocket ? "WebSocket" : "HTTP polling"} mode`);
      } catch (e) { serverLog("warn", "CAST", `Cast WebSocket upgrade kept polling mode: ${e.message}`); }
      try {
        // WebSocket relay for the fast proxy (poxel.io, games, chat) — proxied via
        // the session's VPN exit and cookie jar, so real-time apps work without
        // Chromium. Shares the same HTTP server as the cast server.
        wsRelay = new WsRelay({
          log: (level, source, msg) => serverLog(level, source, msg),
          allowUpgrade: () => accessPolicy.loaded && !accessGate.staffOnly,
          sessionManager: { checkLimit: sid => sessionManager.checkLimit(sid), touch: sid => sessionManager.touch(sid) },
          vpnManager,
          forwardHeaders: ({ sid, target }) => {
            try {
              const cookies = cookieHeader(sid, target);
              return cookies ? { cookie: cookies } : {};
            } catch { return {}; }
          },
          // A relay session's sockets belong to the visitor's machine, not ours.
          // Anything else would hand the site Veyra's address and bind the
          // socket to the wrong IP, which is exactly how a relay session ends up
          // worse than Chromium.
          openTunnelSocket: ({ sid, target, origin, protocols, headers }) => {
            if (!relayOnlyFor(sid)) return null;
            const code = relayCodeFor(sid);
            if (!code) return null;
            return deviceEgress.openWebSocket(code, {
              url: target,
              protocols,
              headers: { ...(origin ? { origin } : {}), ...headers }
            });
          },
        });
        const attached = wsRelay.attach(httpServer);
        serverLog("info", "WS-RELAY", `WebSocket relay ${attached ? "attached at /ws/relay" : "unavailable (ws library missing)"}.`);
      } catch (e) { serverLog("warn", "WS-RELAY", `WebSocket relay not attached: ${e.message}`); }
      try {
        // The relay's persistent connection: jobs go down this socket instead of
        // waiting for the relay's next poll. Polling keeps working, so a relay
        // that never opens it behaves exactly as before.
        relayTunnel = new RelayTunnel({
          deviceEgress,
          log: (level, source, msg) => serverLog(level, source, msg),
          // The tunnel is a live relay: every frame it sends proves the program
          // is still there, so the sessions it answers for stay held (and are
          // never timed out) until the visitor disconnects.
          onSeen: code => {
            for (const sid of deviceEgress.sessionsForCode(code)) sessionManager.markRelay(sid);
          },
          authorize: async req => {
            const url = new URL(String(req.url || "/"), "http://localhost");
            const fake = {
              get: name => req.headers[String(name).toLowerCase()] || "",
              query: { code: url.searchParams.get("code") || "" }
            };
            const verdict = await relayAccessFor(fake.query.code, fake);
            if (verdict.ok) noteRelayLiveness(verdict);
            return verdict;
          }
        });
        const tunnel = relayTunnel.attach(httpServer);
        serverLog("info", "RELAY-TUNNEL", `Relay tunnel ${tunnel ? "attached at /ws/device-relay" : "unavailable (ws library missing)"}.`);
      } catch (e) { serverLog("warn", "RELAY-TUNNEL", `Relay tunnel not attached: ${e.message}`); }
      });
      httpServer.once("error", err => {
        serverLog("error", "SYSTEM", `HTTP listener failed: ${err.stack || err}`);
        process.exitCode = 1;
      });
      void hydratePersistence();
    };
    startServer();
  
    const shutdown = async signal => {
      if (shuttingDown) return; shuttingDown = true;
      serverLog("info", "SYSTEM", `${signal} received — shutting down.`);
      await neuralTrainer.stop();
      for (const j of jobs.values()) if (!j.done) { j.stopRequested = true; j.stopReason = "shutdown"; j.controller?.abort?.(); }
      const force = setTimeout(() => process.exit(0), 8000); force.unref();
      await Promise.allSettled([
        vpnManager.close?.(),
        workerPool?.close(),
        browserEngine.shedIdle(0).then(() => browserEngine.browser?.close()),
        DIRECT_HTTP_AGENT.close(),
        GOOGLE_ACCOUNTS_HTTPS_AGENT.destroy(),
        mongoStore.close()
      ]);
      process.exit(0);
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  } else {
    pumpIndexSeeds().catch(e => serverLog("warn", "SEARCH", `Seed startup failed: ${e.message}`));
    if (CFG.indexRefreshMs > 0) setInterval(() => pumpIndexSeeds().catch(e => serverLog("warn", "SEARCH", `Seed scheduler failed: ${e.message}`)), 30000).unref();
    serverLog("info", "SYSTEM", "PROCESS_ROLE=worker selected; no HTTP listener started.");
  }
  return true;
}

if (require.main === module) startVeyraServer();


const __workerOps = {
  rewriteHtml: (text, base, sid, watchPlayer) => rewriteHtml(text, base, sid, watchPlayer),
  rewriteCss: (text, base, sid) => rewriteCssText(text, base, sid),
  rewriteJs: (text, base, sid) => rewriteJsText(text, base, sid),
  rewriteMedia: (text, base, sid, from) => rewriteMediaManifest(text, base, sid, from),
  harvestMediaCandidates: (text, failingUrl, limit) => harvestMediaCandidates(text, failingUrl, limit),
  discover: (text, kind, base, contentType) => collectDiscovery(text, kind, base, contentType)
};

module.exports = { app, platformBillingWaived, rankScriptDirs, chunkContentTypeMatches, relayIdentities, relayFirstPolicy, deviceEgress, relayOnlyFor, relayActiveFor, relayCodeFor, RELAY_MODE, subscriptions, authStore, get accessGate() { return accessGate; }, browserEngine, mongoStore, mergeStrayProxyParams, detectChallenge, maybeCompressProxyPayload, proxyCompressibleContentType, CFG, browserCapabilitySignals, canRenderHtmlWithBrowser, renderHtmlWithBrowser, __workerOps, sessionManager, vpnManager, workerPool, scheduleCrawl, crawlQueue, activeCrawlCount, effectiveMaxActiveJobs, sweepAbandonedCrawls, createJob, jobs, collectDiscovery, VEYRA_CONFIG, Semaphore, normalizeUrl, resolveNavigation, resolveResource, makeViewUrl, makeResourceUrl, rewriteHtml, rewriteCssText, rewriteJsText, rewriteMediaManifest, harvestMediaCandidates, injectRuntime, detectChallenge, PriorityFrontier, BrowserTaskScheduler, CooperativeRobotPool, robotsAllowed, crawlPriority, crawlLimitForContentType, tokenizeSearch, parseSearchQuery, localSearch, searchIndexStats, indexDocument, localSearchSuggestions, normalizeOpenEngineMode, shouldStartCrawlerForEngineMode, startVeyraServer, cacheSafeUrl, cacheSafeResponse, staticAssetMaxAge, fetchBuffer, escapedPageContext, escapedPathFor, requestOrigin, liveSessionId, resolveEscapedTarget, workerScopePrelude, noteClientResolvedPage, orphanedPageContext, DIRECT_HTTP_AGENT, UPSTREAM_MAX_HEADER_BYTES: require("./network/header-cap").UPSTREAM_MAX_HEADER_BYTES };
