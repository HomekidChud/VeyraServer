// The relay used to be a console window: a script the visitor started from a
// copy-pasted command and watched by reading text. This app is that same relay
// with somewhere to be — a window that shows whether it is connected, what it
// has carried, what it has downloaded, where the browser it uses lives, and a
// tray icon that keeps it running when the window is closed.
//
// The pieces below are what make it an app rather than a wrapper, so each one
// is checked by name: the relay runs as a child in Node mode rather than in the
// window, the page never gets Node, a download this computer fetches is saved
// where the app can open it, and the build produces a Windows installer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appDir = path.join(__dirname, "..", "relay-app");
const read = file => fs.readFileSync(path.join(appDir, file), "utf8");

const pkg = JSON.parse(read("package.json"));
const main = read("src/main.js");
const relayProgram = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");
const preload = read("src/preload.js");
const page = read("src/renderer/index.html");
const renderer = read("src/renderer/app.js");
const styles = read("src/renderer/styles.css");
const viewer = read("src/renderer/viewer.js");
const viewerPage = read("src/renderer/viewer.html");
const server = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
const workflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "relay-app.yml"), "utf8");

// ── it builds a real Windows program ──────────────────────────────────────
assert.match(pkg.build.win.icon, /icon\.ico$/, "the Windows build has an icon of its own");
const targets = pkg.build.win.target.map(entry => entry.target);
assert.ok(targets.includes("nsis"), "there is an installer to run");
assert.ok(targets.includes("portable"), "and a single file that needs no install");
assert.match(pkg.build.nsis.artifactName, /^Veyra-Setup\.\$\{ext\}$/,
  "the installer keeps one name, so a new build replaces the old download instead of piling up");

// The relay script is not copied into the app by hand: the build carries the
// same file the console version runs, so an app can never be a version behind.
const extra = pkg.build.extraResources.find(entry => entry.to === "relay/veyra-relay.js");
assert.ok(extra, "the relay script ships inside the app");
assert.equal(extra.from, "../relay/veyra-relay.js", "and it is the repository's own relay");

// The updater compares version numbers, so a build that ships without a new
// number tells every copy of the app that it is already up to date. The build
// stamps the run number as the patch version and records it in the manifest.
assert.match(workflow, /\$version = "\$\(\$parts\[0\]\)\.\$\(\$parts\[1\]\)\.\$env:GITHUB_RUN_NUMBER"/,
  "each build takes the run number as its patch version");
assert.ok(workflow.indexOf("Give this build its own version") < workflow.indexOf("npm run dist"),
  "the number is set before the app is packaged, so the program carries it");
assert.match(workflow, /build      = \[int\]\$env:GITHUB_RUN_NUMBER/,
  "the manifest names the build");
assert.match(workflow, /commit     = \$env:GITHUB_SHA\.Substring\(0, 7\)/,
  "and the commit it came from, so two builds are never confused");

// ── it runs the relay the same way the console command did ────────────────
assert.match(main, /ELECTRON_RUN_AS_NODE: "1"/,
  "the relay child runs as plain Node, not as a second copy of the window");
assert.match(main, /VEYRA_RELAY_CHROME/, "the browser chosen in Settings reaches the relay");
assert.match(main, /requestSingleInstanceLock/, "a second launch does not start a second relay");
assert.match(main, /app\.setLoginItemSettings/, "it can start with the computer, from the tray");
assert.match(main, /new Tray\(/, "closing the window leaves it running in the tray");

// ── the page cannot reach the machine ─────────────────────────────────────
assert.match(main, /contextIsolation: true/, "the page is isolated from Node");
assert.match(main, /nodeIntegration: false/, "and cannot require anything");
assert.ok(!/require\(["']electron["']\)/.test(page), "the page itself loads no Electron");
assert.ok(!/ipcRenderer\.send\b/.test(preload.replace(/contextBridge[\s\S]*$/, "")),
  "the preload exposes named functions, not the raw IPC channel");

// ── the browser it uses can be proved, not assumed ────────────────────────
assert.match(main, /ipcMain\.handle\("browser:test"/, "the app can launch its browser and report the result");
assert.match(main, /--dump-dom/, "the test loads a page and checks what came back");
assert.match(page, /id="testBrowser"/, "Settings has the button");

// Relay Chromium must not depend on a browser being installed separately: the
// app already contains Chromium, and lends it to the relay child over loopback.
assert.match(main, /function startRenderBridge\(/, "the app can lend its Chromium to the relay");
assert.match(main, /server\.listen\(0, "127\.0\.0\.1"/, "the render bridge listens on loopback only");
assert.match(main, /x-veyra-render-token/, "only the relay child can ask for a render");
assert.match(main, /VEYRA_RELAY_RENDER_URL: bridge\.url/, "the child is told where the bridge is");
assert.match(main, /VEYRA_RELAY_RENDER_TOKEN: bridge\.token/, "and carries the secret to use it");
assert.match(relayProgram, /function renderBridgeTarget\(/, "the relay recognizes the app's embedded Chromium");
assert.match(relayProgram, /if \(target\.protocol !== "http:"\) return null;/, "it refuses a non-loopback bridge");
assert.match(relayProgram, /loadInRenderBridge\(job\.url/, "render jobs use that Chromium when it is available");

// ── a macOS download has to open, not be refused ──────────────────────────
// Gatekeeper refuses a signed-but-unnotarized bundle with "Apple could not
// verify 'Veyra' is free of malware". The visitor sees a blocked app, the relay
// never starts, and Relay Chromium has no browser to render with — the failure
// looks like a broken engine rather than a macOS build step. Signing with a
// hardened runtime and notarizing is what removes that dialog.
assert.equal(pkg.build.mac.hardenedRuntime, true, "the macOS build runs a hardened runtime, which notarization requires");
assert.equal(pkg.build.mac.gatekeeperAssess, false, "the build does not reject its own signed bundle before notarization");
assert.equal(pkg.build.mac.entitlements, "build/entitlements.mac.plist", "the hardened runtime is given Chromium's entitlements");
assert.equal(pkg.build.mac.entitlementsInherit, "build/entitlements.mac.plist", "helpers inherit the same entitlements");
const entitlements = read("build/entitlements.mac.plist");
assert.match(entitlements, /com\.apple\.security\.cs\.allow-jit/, "Chromium needs the JIT exception");
assert.match(entitlements, /com\.apple\.security\.cs\.allow-unsigned-executable-memory/, "and unsigned executable memory");
assert.equal(pkg.build.afterSign, "./build/notarize.js", "a signed bundle is notarized before the disk image is built");
const notarize = read("build/notarize.js");
assert.match(notarize, /notarytool", "submit"/, "notarization goes through Apple's own tool");
assert.match(notarize, /"--wait"/, "the build waits for Apple's verdict instead of shipping an unchecked bundle");
assert.match(notarize, /stapler", "staple"/, "the ticket is stapled so the first launch works offline");
assert.match(notarize, /APPLE_APP_SPECIFIC_PASSWORD/, "credentials come from the build machine, never the repository");
assert.match(notarize, /Gatekeeper will refuse the first launch/, "a build without credentials says so instead of failing silently");
assert.match(workflow, /APPLE_ID: \$\{\{ secrets\.APPLE_ID \}\}/, "the macOS job hands the notarization credentials to the build");
assert.match(workflow, /APPLE_TEAM_ID: \$\{\{ secrets\.APPLE_TEAM_ID \}\}/, "including the team the app belongs to");

// ── downloads belong to this computer ─────────────────────────────────────
assert.match(main, /ipcMain\.handle\("downloads:fetch"/, "a link can be fetched on demand");
assert.match(main, /function fetchFile\(/, "the fetch is a real stream with progress");
assert.match(main, /"content-disposition"/, "the server's own filename is used when it gives one");
assert.match(renderer, /data-act="open"/, "a saved file can be opened from the app");
assert.match(page, /id="fetchUrl"/, "the Downloads view offers somewhere to paste a link");

// ── the state the window shows is the relay's own words ───────────────────
for (const field of ["tunnel", "jobs", "renders", "drops", "recoveries", "bytes"]) {
  assert.ok(new RegExp(`\\b${field}\\b`).test(main), `the app tracks ${field}`);
}
assert.match(main, /function parseLine/, "counters come from the relay's own output");

// ── background mode: running without being an application ─────────────────
// "Hide it in the background so the UI doesn't show, not even as an
// application" is a set of separate Windows behaviours, and each one has to be
// switched deliberately: no taskbar button, no Alt-Tab entry, optionally no
// tray icon, and always a way back.
assert.match(main, /skipTaskbar: Boolean\(/, "the window can leave the taskbar");
assert.match(main, /type: "toolbar"/, "and leave Alt-Tab as a tool window on Windows");
assert.match(main, /globalShortcut\.register\(/, "a global hotkey is what brings it back");
assert.match(main, /hideWhenUnfocused/, "and it can hide itself when focus is lost");
assert.match(page, /id="setHideTaskbar"/, "Settings exposes the taskbar switch");
assert.match(page, /id="setHideAltTab"/, "Settings exposes the Alt-Tab switch");
assert.match(page, /id="setHideTray"/, "Settings exposes the tray switch");
assert.match(page, /id="setHotkey"/, "Settings exposes the way back");
assert.match(renderer, /toggleStealth/, "the window can turn it on without a restart");

// ── downloads are a queue, not one request ────────────────────────────────
assert.match(main, /downloadConcurrency/, "several files can be in flight at once");
assert.match(main, /ipcMain\.handle\("downloads:pause"/, "a download can be paused");
assert.match(main, /ipcMain\.handle\("downloads:resume"/, "and resumed from where it stopped");
assert.match(main, /ipcMain\.handle\("downloads:cancel"/, "and cancelled");
assert.match(renderer, /data-filter/, "the list can be filtered");
assert.match(page, /id="dlFilters"/, "Downloads has its filters");

// ── the apps tab opens what was downloaded ────────────────────────────────
assert.match(main, /function openViewer\(/, "a file opens in a window of its own");
assert.match(main, /viewer\.html/, "that window is the viewer");
assert.match(viewer, /kind === "video"/, "video plays inside it");
assert.match(viewer, /kind === "text"/, "text is read rather than framed");
assert.match(viewerPage, /Content-Security-Policy/, "and the viewer only loads local files");
assert.match(main, /Expand-Archive/, "an archive can be unpacked into the apps folder");
assert.match(renderer, /apps\.launch|window\.veyra\.launch/, "the grid launches what is listed");
assert.match(page, /id="appGrid"/, "Apps has a grid");

// ── sending a file back to Veyra ──────────────────────────────────────────
assert.match(main, /x-veyra-relay-file/, "the app tells the server what it is uploading");
assert.match(server, /app\.post\("\/api\/relay\/share"/, "the server accepts the handoff");
assert.match(server, /app\.get\("\/r\/:id\/:name"/, "and serves it back at a link");
assert.match(server, /SHARE_TTL_MS/, "shares expire instead of living forever");
assert.match(renderer, /sendToVeyra/, "the window offers it per file");

// ── VPN: list every exit, then ask yes or no ──────────────────────────────
assert.match(main, /\/api\/relay\/vpn\?code=/, "the app asks this server which exits exist");
assert.match(server, /app\.get\('\/api\/relay\/vpn'/, "the server answers with the catalogue");
assert.match(server, /app\.post\('\/api\/relay\/vpn\/connect'/, "and can point the session at one");
assert.match(server, /RELAY_NO_SESSION/, "a code with no live session is refused, not guessed at");
assert.match(renderer, /Connect this to Veyra\?/, "the question is asked in words");
assert.match(page, /id="modalYes"/, "with a Yes");
assert.match(page, /id="modalNo"/, "and a No");

// ── the window is styled as one thing, not six pages ──────────────────────
assert.match(styles, /--color-ink:/, "the palette lives in one place");
assert.match(styles, /prefers-reduced-motion/, "animation is optional");
assert.match(styles, /@media \(max-width/, "and the layout narrows with the window");

// ── the same relay, on a phone ────────────────────────────────────────────
// Android will not start a program from app storage, so the phone app cannot be
// a wrapper around a binary. Node is a library the app loads, the relay script
// is copied into the APK, and the window is a page served from inside the app.
const androidDir = path.join(appDir, "android");
const android = file => fs.readFileSync(path.join(androidDir, file), "utf8");
const manifest = android("app/src/main/AndroidManifest.xml");
const bootstrap = android("app/src/main/assets/nodejs/index.js");
const bridge = android("app/src/main/java/app/veyra/relay/BridgeServer.java");
const service = android("app/src/main/java/app/veyra/relay/RelayService.java");
const renderBridge = android("app/src/main/java/app/veyra/relay/RenderBridge.java");
const nativeBridge = android("app/src/main/cpp/veyra_node.cpp");
const gradle = android("app/build.gradle");
const properties = android("gradle.properties");
const prepare = fs.readFileSync(path.join(__dirname, "..", "scripts", "prepare-android.mjs"), "utf8");
const androidWorkflow = fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", "relay-android.yml"), "utf8");
const relayScript = fs.readFileSync(path.join(__dirname, "..", "relay", "veyra-relay.js"), "utf8");

assert.match(properties, /veyra\.abiList=arm64-v8a,armeabi-v7a,x86_64/, "every phone architecture is built");
assert.match(prepare, /nodejs-mobile-v\$\{nodeVersion\}-android\.zip/, "Node comes from a fixed release, not a floating one");
assert.match(prepare, /18\.20\.4/, "and at a version the relay's own code needs");
assert.match(prepare, /app", "src", "main", "assets", "nodejs", "relay\.js"/, "the relay script is the one the desktop app ships");

assert.match(nativeBridge, /node::Start/, "Node is started through its own entry point");
assert.match(nativeBridge, /Java_app_veyra_relay_NodeRuntime_startNode/, "and reached from one Java call");
assert.match(service, /startForeground/, "the relay is a foreground service, so Android does not kill it in a pocket");
assert.match(manifest, /foregroundServiceType="dataSync"/, "declared for the work it does");
assert.match(bootstrap, /VEYRA_RELAY_WORKER/, "it runs as the worker rather than supervising a child process");
assert.match(bootstrap, /VEYRA_RELAY_EMBED/, "and is told it is the entry point, since it is loaded not run");
assert.match(bootstrap, /VEYRA_RELAY_BROWSER: render \? "auto" : "0"/, "a phone claims a browser only when the app lent it one");
assert.match(bootstrap, /VEYRA_RELAY_RENDER_URL/, "the app tells the relay where its Chromium answers");
assert.match(bootstrap, /VEYRA_RELAY_RENDER_TOKEN/, "and the secret that proves a render came from the relay");
assert.match(bootstrap, /VEYRA_ANDROID_OPEN/, "opening a file goes through the app");

assert.match(relayScript, /VEYRA_ANDROID_OPEN/, "the relay knows about the phone's opener");
assert.match(relayScript, /VEYRA_RELAY_EMBED === "1"/, "and runs when the app loads it");
assert.match(bridge, /127\.0\.0\.1/, "the window is served on loopback only");
assert.match(bridge, /api\/open/, "opening a download is one of its requests");
assert.match(bridge, /api\/share/, "sending it to another app is another");
assert.match(bridge, /"\/render"/, "rendering a page is served by the app too");
assert.match(bridge, /x-veyra-render-token/, "and only with the token this process generated");
assert.match(renderBridge, /new WebView\(/, "Relay Chromium on a phone is Android's own System WebView");
assert.match(renderBridge, /CookieManager/, "the cookies that cleared a check travel back with the page");
assert.match(renderBridge, /SecureRandom/, "the render token is generated, never fixed");
assert.match(renderBridge, /getUrl\(\)\.getScheme\(\)/, "a rendered page cannot navigate this WebView off the web");
assert.match(service, /RenderBridge\.TOKEN/, "the running relay is told the same token the bridge checks");
assert.match(relayScript, /solveInRenderBridge/, "a challenge on a phone is solved in the app's Chromium");
// The window and the relay share one loopback port, and whichever starts second
// finds it taken. Closing the window must not take the port away from a relay
// that is still running, or the relay renders against a dead address.
const activity = android("app/src/main/java/app/veyra/relay/MainActivity.java");
assert.match(activity, /!RelayService\.isRunning\(\)\) bridge\.stop\(\)/,
  "the window leaves the bridge listening while the relay still needs it");
assert.match(service, /if \(thread != null\) return;|bridge\.start\(\)/, "the relay serves the bridge itself");
assert.match(manifest, /androidx\.core\.content\.FileProvider/, "another app may read a file this one downloaded");
assert.match(manifest, /networkSecurityConfig/, "cleartext is allowed only where it never leaves the phone");
assert.match(gradle, /keystore\/veyra-keystore\.p12/, "the app is signed with a key that stays the same, so updates install over it");
assert.ok(fs.existsSync(path.join(androidDir, "keystore", "veyra-keystore.p12")), "and that key is in the repository");

assert.match(androidWorkflow, /assembleRelease/, "the phone build is a release build");
assert.match(androidWorkflow, /relay-app-latest/, "it takes the version the desktop build published");
assert.match(androidWorkflow, /relay-app-android-latest/, "and publishes the APK under its own name");
assert.match(androidWorkflow, /apksigner"\s+verify/, "a signature is checked before it is published");
assert.match(androidWorkflow, /Veyra-Android\.apk/, "with one file name, so a new build replaces the old download");

// ── the same app on the other desktops ───────────────────────────────────
// The relay is one program, not a Windows program and two ports of it. macOS
// and Linux are built from this same package, so each has to name its own
// targets, and the update channel has to match the machine asking for it: a
// Mac that downloads a .exe has downloaded something it cannot run.
const macTargets = pkg.build.mac.target.map(entry => entry.target);
assert.ok(macTargets.includes("dmg"), "a Mac gets a disk image");
assert.ok(macTargets.includes("zip"), "and a zip for the people who prefer one");
for (const entry of pkg.build.mac.target) {
  assert.deepEqual(entry.arch, ["x64", "arm64"], "Intel and Apple Silicon are both built");
}
assert.match(pkg.build.mac.artifactName, /Veyra-\$\{arch\}\.\$\{ext\}$/, "each Mac build keeps a name that says which Mac it is for");

// Apple Silicon will not run a bundle with no signature at all: macOS reports
// the download as damaged. A build without a certificate signs ad hoc, and a
// build with one keeps the real signature, so every Mac download can start.
const afterPack = read("build/after-pack.js");
assert.equal(pkg.build.afterPack, "./build/after-pack.js", "the Mac build runs a signing hook");
assert.match(afterPack, /"--force", "--deep", "--sign", "-"/, "the hook signs ad hoc when nothing else has");
assert.match(afterPack, /"--verify", "--deep", "--strict"/, "and checks the result instead of assuming it worked");
assert.match(workflow, /Check the signature/, "the build verifies the signature it ships");
assert.match(workflow, /codesign --verify --deep --strict/, "with the tool that decides whether macOS will run it");

const linuxTargets = pkg.build.linux.target.map(entry => entry.target);
assert.ok(linuxTargets.includes("AppImage"), "a Linux machine can run it without installing");
assert.ok(linuxTargets.includes("deb"), "and Debian and Ubuntu get a package");
for (const entry of pkg.build.linux.target) {
  assert.deepEqual(entry.arch, ["x64", "arm64"], "both common Linux architectures are built");
}

assert.match(main, /relay-app-\$\{UPDATE_CHANNEL\}-latest/, "each platform checks the release named after it");
assert.match(main, /UPDATE_CHANNEL = process\.platform === "darwin" \? "macos"/, "and the Mac channel is the Mac one");
assert.match(main, /Veyra-\$\{process\.arch\}\.dmg/, "the Mac update is a disk image, not an installer for another system");
assert.match(main, /"ditto"/, "macOS unpacks archives with the tool macOS ships");
assert.match(main, /"unzip"/, "and Linux unpacks them with the tools Linux ships");
assert.match(main, /process\.arch === "x64" \? "x86_64"/, "the Linux update asks for the name the AppImage was published under");
assert.match(main, /autostart/, "Linux starts at login through an autostart entry, not a Windows registry");
assert.match(workflow, /dist:mac/, "the workflow builds the Mac app");
assert.match(workflow, /dist:linux/, "and the Linux one");
assert.match(workflow, /relay-app-macos-latest/, "the Mac build is published under a name of its own");
assert.match(workflow, /relay-app-linux-latest/, "and so is the Linux build");

// ── one window, three tabs ────────────────────────────────────────────────
// The phone screen was a single scroll with the log pinned under everything
// else, which on a phone means the log is what you see last and the pairing
// form is one of the things you scroll past. It is three sections behind a tab
// strip now, and it has to stay a real tab strip: named tabs, one panel at a
// time, and the state the accessibility tree reads kept honest.
const phonePage = android("app/src/main/assets/ui/index.html");
const phoneScript = android("app/src/main/assets/ui/app.js");
const phoneStyles = android("app/src/main/assets/ui/styles.css");

assert.match(phonePage, /role="tablist"/, "the phone screen has a tab strip");
for (const name of ["relay", "files", "log"]) {
  assert.match(phonePage, new RegExp(`id="tab-${name}"[^>]*role="tab"`), `the ${name} tab is a tab`);
  assert.match(phonePage, new RegExp(`aria-controls="view-${name}"`), `the ${name} tab says which panel it opens`);
  assert.match(phonePage, new RegExp(`id="view-${name}"[^>]*role="tabpanel"`), `and ${name} is a panel`);
}
assert.equal((phonePage.match(/role="tab"/g) || []).length, 3, "there are exactly three tabs");
assert.equal((phonePage.match(/role="tabpanel"/g) || []).length, 3, "and three panels");
assert.match(phonePage, /aria-selected="true"[^>]*>Relay/, "Relay is the one that opens first");
assert.match(phoneScript, /function showTab/, "one function decides which panel is showing");
assert.match(phoneScript, /tab\.setAttribute\("aria-selected"/, "and keeps the tab strip's state honest");
assert.match(phoneScript, /translateX\(\$\{/, "the underline slides rather than being redrawn");
assert.match(phoneStyles, /\.rail \{[^}]*transform/s, "with a transform, not a width");
assert.match(phoneScript, /localStorage\.setItem\("veyra-relay-tab"/, "the strip remembers which tab was open");
assert.match(phoneStyles, /\[hidden\] \{ display: none !important; \}/, "hiding a panel actually hides it");
assert.match(phoneScript, /api\/status/, "the panels are fed by the same status request as before");
assert.match(phoneScript, /api\/clear-log/, "the log tab can empty the log");

// ── a Mac app once it is installed, not just a Mac build ──────────────────
// The bundle was being produced, but the app inside it was still a Windows app
// wearing a Unix path: no menu bar, a colour icon in a monochrome menu bar, and
// icons the installed copy could not reach at all.
assert.match(main, /Menu\.setApplicationMenu/, "a Mac app has a menu bar");
assert.match(main, /role: "editMenu"/, "with Edit, so Cmd+C and Cmd+V have somewhere to go");
assert.match(main, /role: "quit"/, "and Quit where a Mac user looks for it");
assert.match(main, /setAboutPanelOptions/, "and an About panel that names the build");

const shippedIcons = pkg.build.extraResources.find(entry => entry.to === "build");
assert.ok(shippedIcons && shippedIcons.from === "build",
  "the icons are copied beside the app, because the tray cannot read them from inside the asar");
assert.ok(shippedIcons.filter.includes("trayTemplate.png"), "including the one the menu bar needs");
assert.match(main, /path\.join\(process\.resourcesPath \|\| "", "build", name\)/,
  "and the app looks for them where they were put");
assert.ok(fs.existsSync(path.join(appDir, "build", "trayTemplate.png")), "the menu bar image exists");
assert.ok(fs.existsSync(path.join(appDir, "build", "trayTemplate@2x.png")), "at both pixel densities");
assert.match(main, /setTemplateImage\(true\)/, "and is marked as a template, so macOS paints it black or white");
assert.match(main, /resize\(\{ width: 18, height: 18 \}\)/, "at the size a menu bar icon is");
assert.match(main, /if \(process\.platform === "win32"\) \{\s*settings\.openAsHidden/,
  "the login item stops handing Windows-only arguments to a Mac");

// ── updates: checked often, installed only when allowed ───────────────────
// An update that is checked rarely leaves a fixed bug sitting on a stranger's
// computer for hours. So the check runs every minute — it is a few hundred
// bytes — while the tens of megabytes behind it are only fetched when somebody
// has said yes, either in the permission screen or once and for all with the
// setting in Settings → Updates.
assert.match(main, /setInterval\(\(\) => checkForUpdate\(\{ quiet: true \}\), 60_000\)/,
  "the app looks for a new build every minute");
assert.doesNotMatch(main, /6 \* 60 \* 60_000/,
  "the old six-hour condition is gone, not left lying beside the new one");

const configDefaults = main.slice(main.indexOf("const defaultConfig"), main.indexOf("function configPath"));
assert.match(configDefaults, /autoUpdate: false/,
  "an update is never installed without permission unless the setting is on");
assert.match(main, /function autoUpdateEnabled\(\) \{\s*return readConfig\(\)\.autoUpdate === true;/,
  "the setting is read from the config file, not guessed");
assert.match(main, /if \(autoUpdateEnabled\(\) \|\| hiddenUpdateWanted\(\)\) downloadUpdate\(\{ auto: true \}\)/,
  "only the setting — or background mode, which has no window to ask in — starts a download nobody asked for");
assert.doesNotMatch(main, /if \(available && !state\.update\.downloading && !state\.update\.ready\) downloadUpdate\(\);/,
  "a check on its own no longer downloads a build");

// The permission screen is the window's own modal, and its answer is what
// starts the download.
assert.match(renderer, /askUpdate\(state\)/, "finding an update opens the permission screen");
assert.match(renderer, /title: `Update Veyra to \$\{state\.version\}\?`/, "the screen names the build it is asking about");
assert.match(renderer, /yes: "Update now",\s*no: "Not now"/, "with a plain yes and no");
assert.match(renderer, /window\.veyra\.acceptUpdate\(\)/, "yes starts the update through the app, not the page");
assert.match(renderer, /promptedUpdate === state\.version/, "and the same build is not asked about twice");
assert.match(renderer, /if \(payload\.update\) renderUpdate\(payload\.update\)/,
  "a state broadcast reaches the screen that asks, not just the first paint");
assert.match(preload, /acceptUpdate: \(\) => ipcRenderer\.invoke\("update:accept"\)/,
  "the window can accept an update");
assert.match(main, /ipcMain\.handle\("update:accept"/, "and the app handles that answer");

// The other way to answer: once, in Settings.
assert.match(page, /id="setAutoUpdate"/, "Settings has an update-automatically switch");
assert.match(page, /<h2>Updates<\/h2>/, "in a card of its own");
assert.match(renderer, /saveToggle\("#setAutoUpdate", "autoUpdate"\)/, "the switch is saved to the config");
assert.match(renderer, /set\("#setAutoUpdate", config\.autoUpdate === true\)/, "and reads back what was saved");
assert.match(page, /id="checkUpdates"/, "Settings can check on demand instead of waiting");
assert.match(main, /scheduleAutoInstall/, "with the setting on, the build installs itself when the relay is idle");

console.log("relay-app-structure: ok");
