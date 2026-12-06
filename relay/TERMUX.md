# Veyra Relay on Android (Termux)

`relay/veyra-relay.js` runs on a phone exactly as it does on a laptop: same
script, same command, no dependencies beyond Node. Termux is just the shell
Android gives you, so a phone can be the machine whose connection a refused
site sees.

There is nothing to build for Termux. The script detects Termux from
`TERMUX_VERSION`/`PREFIX`, prints `Android (Termux)` instead of a hostname,
holds a wake lock when it can, and keeps three long polls instead of six so it
is lighter on battery and mobile data.

## Install once

Install Termux (Play Store or F-Droid), open it, then:

```bash
pkg update
pkg install -y nodejs
node --version    # needs 18 or newer; Termux ships a current Node
```

`termux-api` is optional but recommended: it provides `termux-wake-lock`,
which is the only thing that stops Android from freezing the relay when the
screen goes off.

```bash
pkg install -y termux-api
```

Install the Termux:API app from the store as well, otherwise the commands are
present but do nothing useful.

## Start the relay

In Veyra: Settings → Veyra VPN → Veyra Relay → **Copy for Termux**, then paste
that line into Termux. It installs Node if it is missing, downloads the script,
and starts it with this session's code and secret.

The same thing by hand:

```bash
curl -fsSL https://raw.githubusercontent.com/HomekidChud/VeyraServer/main/relay/veyra-relay.js -o ~/veyra-relay.js
node ~/veyra-relay.js --code <CODE> --secret <SECRET>
```

A healthy start prints:

```
Veyra Relay on Android (Termux) — paired as abcd…wxyz
server https://… · 3 connections · runs until you stop it (Ctrl+C)
lock   wake lock held — this keeps answering with the screen off
ready — sites that refused Veyra will now come through your connection
```

If it says `no wake lock`, the relay still works while Termux is open in the
foreground; install `termux-api` (and the Termux:API app) to keep it answering
with the screen off.

## Keep it running

- Run `termux-wake-lock` yourself if you start the relay some other way; the
  script does it for you when the command exists.
- Turn off battery optimisation for Termux in Android settings. With
  optimisation on, Android can still kill the process after long idle periods.
- For an unattended phone, run it inside `tmux` (`pkg install tmux`,
  `tmux new -s relay`) so closing the Termux window does not stop it. Closing
  the session sends `SIGHUP`, which the relay treats as a normal stop and it
  releases the wake lock.
- The Termux notification stays visible while the wake lock is held; that is
  Android showing you the relay is alive, not an error.

## What to expect on a phone

- **The exit address is the phone's.** A site that refuses Veyra's datacenter
  address may accept a mobile carrier address, which is the point. A site that
  blocks the carrier too will still refuse it.
- **Data use is small while idle.** Polls are long-lived requests that carry no
  page bytes; only the pages Veyra sends through the relay cost data, up to the
  script's 12 MB per-response limit.
- **Mobile networks drop.** The relay backs off up to 30 s between retries and
  prints one line per outage instead of one per poller, so a tunnel or a lift
  does not fill the terminal.
- **Android can still end it.** There is no foreground service behind this; if
  Android kills Termux, the relay stops and Veyra simply stops using it. Start
  it again with the same command — a signed-in relay identity is durable.
- **The phone can relay for other devices.** A relay answers for the session
  its code belongs to, so a phone can carry requests while you browse on a
  laptop, not only on the phone itself.

## Troubleshooting

| Message | Meaning |
| --- | --- |
| `no wake lock` | `termux-api` or the Termux:API app is missing; see above. |
| `cannot reach the server` | No network, or a private server URL the phone cannot reach. It keeps retrying. |
| `This relay code is not active any more` | The code was revoked in Settings, or it never existed. Copy a fresh command. |
| `Veyra Relay is part of a paid plan` | The account behind the code is on Free. Upgrade, then start again with a fresh code. |
| `This pairing code needs the secret` | The code was copied without its secret. Use the whole line. |

## Security

The pairing link and the command both contain the code and the secret. Together
they let a relay answer for that browsing session, including its cookies. Treat
them like a password: do not paste them into a chat, a screenshot or a public
issue. Revoke from Settings → Veyra VPN → Veyra Relay when a phone is lost or
you are done with it.
