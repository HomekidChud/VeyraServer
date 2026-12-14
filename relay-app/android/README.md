# Veyra for Android

The relay, on a phone. It is the same `relay/veyra-relay.js` the desktop app
runs — copied into the APK at build time — with a window around it that matches
the desktop one.

## Why it is built this way

Android refuses to start a program from an app's own storage, so a phone cannot
run a Node binary the way a computer does. Instead:

- **Node is a library.** `nodejs-mobile` (Node 18.20.4) ships `libnode.so` for
  each architecture. `app/src/main/cpp/veyra_node.cpp` is the whole seam: it
  turns one Java call into `node::Start(argc, argv)` on a background thread and
  pipes stdout and stderr into a log file.
- **The relay script is an asset.** It is copied out of the APK into the app's
  files folder on the first launch after an update, next to a small bootstrap
  (`assets/nodejs/index.js`) that fills in the environment it needs.
- **The window is a web page the app serves itself.** `BridgeServer` listens on
  `127.0.0.1:4788` only, serves `assets/ui`, and answers a handful of local
  requests: status, pairing, start, stop, open, share.
- **Opening a file goes through the app.** The relay cannot call `open` or
  `xdg-open` here, so it posts the file's name to the app, which hands it to
  whichever app on the phone opens that kind of file.

## Relay Chromium on a phone

Android has no browser program to start, but it ships one: the System WebView
is Chromium. The app lends it to the relay over a loopback bridge, so a page
that needs JavaScript — a sign-in check, a bot wall, a consent gate — is opened
on this phone's connection and this phone's cookie jar instead of being handed
back to Veyra unfinished.

- `RenderBridge.java` runs one WebView at a time, waits for the page to settle,
  and returns the finished HTML and the cookies that came with it.
- `BridgeServer` answers `POST /render` on `127.0.0.1` only, and only for a
  request carrying the token `RenderBridge` generated in this process. Another
  app on the phone cannot use it as an open proxy. Renders to loopback, private
  and link-local addresses are refused.
- The app writes the bridge's URL and token into the relay's `config.json`, and
  `assets/nodejs/index.js` passes them on as `VEYRA_RELAY_RENDER_URL` and
  `VEYRA_RELAY_RENDER_TOKEN`. With a bridge the relay advertises `render`; with
  none it advertises exactly what it did before.
- A challenge is solved twice before the relay gives up: once after seven
  seconds, once after twelve, and the document is only accepted when its title
  is no longer a challenge.

The renderer cannot press, type or scroll, so the phone advertises `render` but
not `act`, and a click that must happen inside a challenge still belongs on a
computer. There is also no visible window to show or hide the WebView in.

## What it cannot do

- **No acting.** Rendering returns a document; pressing a button on it needs a
  browser the relay can keep and drive, which a phone's WebView is not.
- **No self-supervision.** The desktop relay downloads a newer script and starts
  it as a child process. On a phone the worker runs in place, so a new relay
  script arrives with a new APK (`VEYRA_RELAY_EMBED=1`).
- **The notification stays.** A process holding a network connection open has to
  be visible on Android. It can be stopped from the notification or from the
  app's own Start/Stop button, but it cannot be hidden.

## Building it

```bash
node scripts/prepare-android.mjs          # Node, headers and the relay script
cd relay-app/android && gradle assembleRelease
```

`prepare-android.mjs` downloads `nodejs-mobile-v18.20.4-android.zip` once, copies
`libnode.so` for `arm64-v8a`, `armeabi-v7a` and `x86_64`, and stamps the version
from `relay-app/package.json` (or `VEYRA_APP_VERSION` in CI). Nothing it produces
is committed.

The build needs JDK 17, Android SDK platform 34, build-tools 34.0.0, NDK
26.1.10909125 and CMake 3.22.1. `.github/workflows/relay-android.yml` does all of
that on every push that touches the app and publishes `Veyra-Android.apk` to the
`relay-app-android-latest` release.

## Signing

`keystore/veyra-keystore.p12` is committed on purpose. Android only installs an
update over an existing app when the signature matches, so the key has to be the
same for every build; it signs nothing else.

## Page engines on a phone

The Relay Proxy engine works on a phone: pages and files come through the
phone's connection. Relay Chromium works there too, through the app's System
WebView: when the render bridge is present the relay announces `render` and a
page that needs JavaScript is built on the phone. Relay Chromium + Relay Proxy
still needs a browser the relay can keep and press, so that engine stays on a
computer, and the phone does not announce `act`.
