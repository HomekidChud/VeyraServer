# Veyra for Windows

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
- **Stays out of the way.** Closing the window hides it to the tray. It starts
  with Windows if you leave that on, and a crash restarts it.

## Running it from source

```
npm install
npm start
```

`npm run dist` builds the Windows installer and a portable executable into
`dist/`. The build carries `../relay/veyra-relay.js` inside the app, so the app
is never a version behind the console relay.

## Where things live

- Settings: `%APPDATA%\Veyra Relay\config.json` (code, secret, server, browser)
- Downloads: your Downloads folder, inside `Veyra\`
- Log: `%APPDATA%\Veyra Relay\relay-app.log` — the same lines the Log tab shows

The pairing credential in `config.json` is what lets this computer act for the
session. It is stored locally and never sent anywhere except the Veyra server
you set in Settings.

## Download

Every push that touches this app builds a new Windows executable and publishes
it to the `relay-app-latest` release. The files keep one name — `Veyra-Setup.exe`
and `Veyra.exe` — so the same link always gives the newest build:

- https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-latest/Veyra-Setup.exe
- https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-latest/Veyra.exe (portable)
