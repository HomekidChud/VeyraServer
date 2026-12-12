#!/bin/bash
# Installs Veyra on a Mac without the "Veyra is damaged" / "cannot verify"
# message.
#
# That message is Gatekeeper reacting to the quarantine flag a browser puts on
# every download. Veyra is signed ad hoc rather than notarised, so a flagged
# copy is refused. A file fetched by curl never gets the flag, and this script
# also clears it from the installed app, so Veyra opens like any other app.
set -euo pipefail

BASE="https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-macos-latest"
case "$(uname -m)" in
  arm64) FILE="Veyra-arm64.dmg" ;;
  x86_64) FILE="Veyra-x64.dmg" ;;
  *) echo "This Mac's processor ($(uname -m)) is not supported." >&2; exit 1 ;;
esac

WORK="$(mktemp -d)"
MOUNT="$WORK/mount"
cleanup() {
  hdiutil detach "$MOUNT" -quiet >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "Downloading Veyra ($FILE)..."
curl -fL --progress-bar "$BASE/$FILE" -o "$WORK/$FILE"

mkdir -p "$MOUNT"
hdiutil attach "$WORK/$FILE" -nobrowse -readonly -mountpoint "$MOUNT" -quiet

APP="$(find "$MOUNT" -maxdepth 2 -name 'Veyra.app' -print -quit)"
if [ -z "$APP" ]; then echo "Veyra.app was not found in the disk image." >&2; exit 1; fi

# A running copy would be half replaced, so close it first.
osascript -e 'tell application "Veyra" to quit' >/dev/null 2>&1 || true
sleep 1

DEST="/Applications/Veyra.app"
rm -rf "$DEST" 2>/dev/null || sudo rm -rf "$DEST"
ditto "$APP" "$DEST" 2>/dev/null || sudo ditto "$APP" "$DEST"
xattr -cr "$DEST" 2>/dev/null || sudo xattr -cr "$DEST"

echo "Veyra is installed. Opening it..."
open "$DEST"
