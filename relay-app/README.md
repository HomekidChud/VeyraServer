# Veyra Relay on your computer

Veyra runs on Windows, macOS, Linux and Android. This document describes the
desktop app; the phone app is in `android/` and ships as an APK. Each desktop
build is the same Electron program with the same relay script inside it, so a
fix or a feature lands on every platform at once instead of drifting.

The relay used to be a command you pasted into a console and watched by reading
text. This is the same relay as a program: one window that says whether it is
connected, what it has carried, what it has downloaded, and which browser it
uses when a site runs a security check — and it keeps running in the tray when
the window is closed.

## What it does

- **Pairs once.** Paste the command from Veyra (Settings → Veyra VPN → Veyra
  Relay → Copy command) and the computer stays paired. It picks up the next
  session on its own; there is nothing to paste again.
- **Carries pages.** Every page Veyra cannot reach from the server is fetched
  and, when a site challenges it, rendered in a real browser on this computer.
  The window counts jobs, pages rendered, bytes, reconnects and checks passed.
- **Fetches files.** Paste a link into Downloads and this computer fetches it —
  through the same connection that carries pages — into the Veyra folder, with
  progress, then opens or reveals it.
- **Uses a real browser.** Chrome, Edge or Chromium is found automatically;
  Settings lets you choose a different one, can show its window while it works,
  and has **Test browser**, which opens a real page and tells you whether this
  machine can render at all — the difference between "the relay is broken" and
  "this browser will not start".
- **Browses here.** A Browser tab runs Chromium on this computer with this
  computer's connection, after checking the cores, memory and disk it can spare.
  The grade is Super fast, Fast, Medium, Slow or Ultra slow, and every person who
  uses the relay gets a session folder of their own.
- **Stays out of the way.** Closing the window hides it to the tray, or the menu
  bar on macOS. It starts at login if you leave that on, and a crash restarts it.

## Background mode

Settings → Background mode hides the app as an application rather than just
closing it: no window on start, no taskbar button, no Alt-Tab entry, and
optionally no tray icon. It is still running and still carrying pages.

What is left is the hotkey, **Ctrl + Alt + V** by default (**Cmd + Option + V**
on macOS) and editable in Settings. Pressing it brings the window back from
anywhere; changing the per-window switches rebuilds the window so Windows drops
stale taskbar and Alt-Tab entries instead of keeping a phantom one.

The taskbar and Alt-Tab switches are Windows behaviour: other desktops do not
have either concept, so there they are simply left alone. Hiding the tray icon,
hiding when unfocused and the hotkey work the same everywhere. Anything that would normally
announce itself — a tray balloon, a notification — is suppressed while
background mode is on, so the app stays silent until it is asked for.

| Switch | What it removes |
| --- | --- |
| Hide the taskbar button | `skipTaskbar` on the window |
| Hide from Alt-Tab | a Win32 tool window (`type: "toolbar"`), rebuilt on change |
| Hide the tray icon | the tray icon and its menu, leaving only the hotkey |
| Hide when unfocused | the window hides itself when focus is lost |

## Updates

Veyra checks for a new build every minute and does nothing else until it has an
answer to give. When one exists, the window asks — *Update Veyra to 1.5.x?* —
with **Update now** and **Not now**, and only Update now downloads anything. Tick
**Update automatically** in Settings → Updates and the question stops being
asked: the build downloads and installs itself, waiting for the relay to be idle
so a file in flight is not cut in half. **Check now** in the same card asks
immediately instead of waiting for the next minute.

## Downloads

Downloads is a queue, not one request at a time: links are fetched with a
configurable concurrency, resumable through HTTP Range when a transfer drops,
written to a `.part` file and renamed when complete, and each row can be paused,
resumed, cancelled, removed, opened, revealed, or handed to Veyra. Files land in
the `Veyra` folder inside your Downloads folder; anything the relay's own
browser downloads lands there too.

## Apps: opening and sending

Anything downloaded can be opened in its own window, without leaving the app:

- images, video and audio play in the viewer
- PDFs and text files are read rather than handed to an external program
- a folder with an `index.html` in it opens as an app window, which is how a
  downloaded web game or tool runs locally
- archives offer to unpack into the `Veyra/Apps` folder and open what is inside
- installers ask before running, every time

Any file can also be sent back to Veyra: the app uploads it through the pairing
it already holds, the server keeps it for a few hours, and the link is copied to
the clipboard so another machine can open it.

## Browser: Chromium on this PC

The Browser tab runs a real Chromium window inside the relay. Pages are loaded by
this computer, with this computer's connection and this computer's memory — no
remote renderer sits in between, so a page that renders here is a page that
renders.

Before the first session opens, and again whenever **Recheck PC** is pressed, the
relay measures the machine: logical cores, free and total memory, free disk, the
graphics adapter, and the current load average. The result is a grade in the
words the app uses everywhere else:

| Grade | What it means | Chromium |
| --- | --- | --- |
| Super fast | 8+ cores, 6 GB free, disk and GPU in good shape | up to 4 sessions, ~1280 MB each, 640 MB cache |
| Fast | 4+ cores, 3 GB free | up to 3 sessions, ~960 MB each, 448 MB cache |
| Medium | 2+ cores, 1.4 GB free | up to 2 sessions, ~720 MB each, lighter animations |
| Slow | under 1.4 GB free, or too few cores for Medium | 1 session, ~520 MB, no animations, no preloading |
| Ultra slow | under 2 GB total, under 450 MB free, or under 400 MB disk | 1 session, ~360 MB, 48 MB cache, no animations, no preloading |

The card under the grade lists the readings behind it and the reasons that
raised or lowered the grade, so a Slow verdict is never a mystery. There is no
grade that shuts the browser out: a machine that is too small for Slow is graded
**Ultra slow**, which still opens one session with the cache, animations and
preloading cut away, so Chromium works on every PC that can run the relay. The
grade is cached for 15 seconds and session slots are counted across every open
window, so four tabs cannot each believe they are the only one.

## One folder per person

Several people can use one relay, so every session is a folder and a browser
profile of its own, under the app's data folder in `sessions/<id>/`, with
`Downloads/` and `Notes/` inside it, and the Chromium profile held in a `persist:veyra-<id>`
partition. Cookies, logins, history, cache and downloads stay inside that folder.
A session opened by one person is invisible to another, renaming a session keeps
its folder, and removing a session deletes the folder after a plain Yes/No.

Downloads made inside the browser are tagged with the session that made them, so
the Downloads tab shows which folder a file belongs to, and the file itself is
written into that session's `Downloads/` rather than a shared dump.

## Veyra VPN exits

The VPN tab asks this server which exits exist and lists all of them with their
region, protocol and measured latency. Nothing connects quietly: choosing an
exit opens a plain question — *Connect this to Veyra?* — with **Yes** and **No**,
and only Yes points the session at that exit. The exit in use is marked, can be
disconnected from the same list, and every change is written to the Log.

## Running it from source

```
npm install
npm start
```

`npm run dist` builds the Windows installer and a portable executable into
`dist/`; `npm run dist:mac` builds disk images and zips for Intel and Apple
Silicon; `npm run dist:linux` builds AppImages and `.deb` packages for x64 and
arm64. Every build carries `../relay/veyra-relay.js` inside the app, so the app
is never a version behind the console relay.

macOS builds are signed ad hoc when the build machine has no Developer ID
certificate. Apple Silicon will not run a bundle with no signature at all, so
without one the app looks damaged; the ad-hoc signature lets it start, but
Gatekeeper still asks the visitor to confirm the first launch of a download. If
the build machine has a certificate (`CSC_LINK` or `CSC_NAME`), electron-builder
signs with it instead and the ad-hoc step leaves that signature alone.

The macOS build uses a hardened runtime (`build/entitlements.mac.plist` allows
the JIT and unsigned-memory exceptions Chromium needs), because that is what
notarization checks. `build/notarize.js` submits the signed bundle to Apple and
staples the ticket when the build machine holds these secrets:

| Secret | What it is |
| --- | --- |
| `APPLE_ID` | the Apple developer account email |
| `APPLE_APP_SPECIFIC_PASSWORD` | an app-specific password for that account |
| `APPLE_TEAM_ID` | the developer team identifier |

Without them the build still succeeds, the log says the bundle is not
notarized, and Gatekeeper refuses the first launch until the visitor allows it.
That refusal is the dialog below, and the relay never starts while it is up —
which is why Relay Chromium has no browser to offer in that state.

Windows SmartScreen has the same first-run question, and signing it is the same
kind of build-machine concern.

## Where things live

- Settings: `config.json` in the app's data folder — `%APPDATA%\Veyra Relay` on
  Windows, `~/Library/Application Support/Veyra Relay` on macOS,
  `~/.config/Veyra Relay` on Linux (code, secret, server, browser, background
  mode)
- Downloads: your Downloads folder, inside `Veyra/`
- Browser sessions: `sessions/<id>/` in the same data folder — one folder and
  one Chromium profile per person
- Log: `relay-app.log` in the same data folder — the same lines the Log tab shows

The pairing credential in `config.json` is what lets this computer act for the
session. It is stored locally and never sent anywhere except the Veyra server
you set in Settings.

## Compatibility Mode

Relay Chromium is a whole browser, and some PCs cannot carry the full one: the
graphics driver crashes, a page runs the machine out of memory, or a 2 GB laptop
gets a tab that never paints. Compatibility mode changes Chromium's own shape
instead of refusing to open it.

The Browser view has one control, **Off / Auto / On**:

- **Auto** reads the same machine check the browser tier comes from, plus what
  Chromium has already failed at on this PC.
- **On** starts at software rendering and stays there.
- **Off** leaves Chromium exactly as it ships.

There are four shapes, and Auto only ever moves up:

| Level | What changes |
| --- | --- |
| normal | nothing |
| trimmed | smaller disk and media caches, fewer background jobs, no spellcheck work |
| software | graphics acceleration, GPU compositing and WebGL off; pages paint on the CPU |
| minimal | one renderer process, site isolation relaxed, caches at their smallest |

The ladder moves on evidence: one dead graphics process moves it to software
rendering, a second to the smallest Chromium; two renderer crashes or
out-of-memory kills move it a step, three take it to the smallest. A person who
switches it Off is not argued with.

The choice, the level and the failures behind it live in `compatibility.json`
beside `config.json`, so the next launch starts the same way.

Chromium reads command-line switches only at startup, so web preferences apply to
the next session opened and switches to the next launch. When a restart is needed
the window says so and offers **Restart to apply**.

## If macOS says "Veyra" Not Opened

A build without a Developer ID certificate is signed ad hoc: macOS will run it,
but it does not vouch for who made it, so Gatekeeper shows *"Apple could not
verify 'Veyra' is free of malware that may harm your Mac"* the first time the
download is opened. **Done** dismisses it and leaves the app unopened, so the
relay never starts and Relay Chromium has nothing to render with.

Any one of these opens it:

- **System Settings > Privacy & Security**, then **Open Anyway** for Veyra
- right-click the app and choose **Open** (macOS 14 and earlier)
- clear the download flag:

```
xattr -dr com.apple.quarantine /Applications/Veyra.app
```

A notarized build needs none of these steps.

## Download

Every push that touches this app builds a new desktop program for all three
platforms and publishes each under a release of its own. File names stay fixed,
so the same link always gives the newest build:

- Windows installer: https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-latest/Veyra-Setup.exe
- Windows portable: https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-latest/Veyra.exe
- macOS Intel: https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-macos-latest/Veyra-x64.dmg
- macOS Apple Silicon: https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-macos-latest/Veyra-arm64.dmg
- Linux AppImage (x64): https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-linux-latest/Veyra-x86_64.AppImage
- Linux AppImage (arm64): https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-linux-latest/Veyra-arm64.AppImage
- Android: https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-android-latest/Veyra-Android.apk
