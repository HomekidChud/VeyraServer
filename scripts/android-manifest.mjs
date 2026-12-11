#!/usr/bin/env node
// The file a download page reads: what the newest APK is, and where to get it.
// It sits next to the desktop manifest with the same shape, so anything that
// already asks "what is the newest Veyra" can ask about the phone too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const metadataFile = path.join(here, "..", "relay-app", "android", "app", "build",
  "outputs", "apk", "release", "output-metadata.json");

const metadata = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
const apk = metadata.elements?.[0] || {};
const commit = process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : "";
const version = process.env.VEYRA_VERSION || apk.versionName || "1.0.0";

const manifest = {
  version,
  build: Number.parseInt(apk.versionCode, 10) || 0,
  versionCode: Number.parseInt(apk.versionCode, 10) || 0,
  commit,
  releasedAt: new Date().toISOString(),
  notes: `Veyra for Android ${version}${commit ? `, built from ${commit}` : ""}.`,
  apk: "https://github.com/HomekidChud/VeyraServer/releases/download/relay-app-android-latest/Veyra-Android.apk",
  sizeBytes: Number.parseInt(process.env.VEYRA_APK_BYTES || "0", 10) || 0,
  minAndroid: "7.0",
  minSdk: Number.parseInt(apk.minSdkVersion || "24", 10) || 24
};

const target = process.argv[2] || path.join(here, "..", "relay-app", "android", "latest.json");
fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`android manifest ${manifest.version} (${manifest.build})\n`);
