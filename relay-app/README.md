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

## Background mode

Settings → Background mode hides the app as an application rather than just
closing it: no window on start, no taskbar button, no Alt-Tab entry, and
optionally no tray icon. It is still running and still carrying pages.

What is left is the hotkey, **Ctrl + Alt + V** by default and editable in
Settings. Pressing it brings the window back from anywhere; changing the
per-window switches rebuilds the window so Windows drops stale taskbar and
Alt-Tab entries instead of keeping a phantom one. Anything that would normally
announce itself — a tray balloon, a notification — is suppressed while
background mode is on, so the app stays silent until it is asked for.

| Switch | What it removes |
| --- | --- |
| Hide the taskbar button | `skipTaskbar` on the window |
| Hide from Alt-Tab | a Win32 tool window (`type: "toolbar"`), rebuilt on change |
| Hide the tray icon | the tray icon and its menu, leaving only the hotkey |
| Hide when unfocused | the window hides itself when focus is lost |

## Downloads

Downloads is a queue, not one request at a time: links are fetched with a
configurable concurrency, resumable through HTTP Range when a transfer drops,
written to a `.part` file and renamed when complete, and each row can be paused,
resumed, cancelled, removed, opened, revealed, or handed to Veyra. Files land in
`Downloads\Veyra`; anything the relay's own browser downloads lands there too.

## Apps: opening and sending

Anything downloaded can be opened in its own window, without leaving the app:

- images, video and audio play in the viewer
- PDFs and text files are read rather than handed to an external program
- a folder with an `index.html` in it opens as an app window, which is how a
  downloaded web game or tool runs locally
- archives offer to unpack into `Downloads\Veyra\Apps` and open what is inside
- installers ask before running, every time

Any file can also be sent back to Veyra: the app uploads it through the pairing
it already holds, the server keeps it for a few hours, and the link is copied to
the clipboard so another machine can open it.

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
`dist/`. The build carries `../relay/veyra-relay.js` inside the app, so the app
is never a version behind the console relay.

## Where things live

- Settings: `%APPDATA%\Veyra Relay\config.json` (code, secret, server, browser,
  background mode)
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
