#!/usr/bin/env node
// Puts everything the Android build needs in place: Node itself as a shared
// library per architecture, its headers, and a copy of the relay script the
// desktop app runs. Nothing here is committed as a binary — the download is
// cached between builds, and the app is built from the same source as the rest.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const android = path.join(repo, "relay-app", "android");
const cache = path.join(android, ".cache");
const nodeVersion = "18.20.4";
const archive = path.join(cache, `nodejs-mobile-v${nodeVersion}-android.zip`);
const url = `https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v${nodeVersion}/nodejs-mobile-v${nodeVersion}-android.zip`;
const abis = ["arm64-v8a", "armeabi-v7a", "x86_64"];

function say(line) {
  process.stdout.write(`${line}\n`);
}

function download() {
  if (fs.existsSync(archive) && fs.statSync(archive).size > 40 * 1024 * 1024) {
    say(`node ${nodeVersion} already downloaded`);
    return;
  }
  fs.mkdirSync(cache, { recursive: true });
  say(`downloading node ${nodeVersion} for android`);
  execFileSync("curl", ["-sSL", "--retry", "3", "-o", archive, url], { stdio: "inherit" });
}

function extract() {
  const listing = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).split("\n");
  const wanted = listing.filter(name =>
    abis.some(abi => name === `bin/${abi}/libnode.so`) ||
    name.startsWith("include/node/"));
  if (!wanted.length) throw new Error("the node archive had nothing this app could use");

  // One unzip for everything: a shared library is large and the archive is read
  // once rather than once per file.
  const staging = path.join(cache, "staging");
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  execFileSync("unzip", ["-q", "-o", archive, ...wanted, "-d", staging], { stdio: "inherit" });

  for (const abi of abis) {
    const from = path.join(staging, "bin", abi, "libnode.so");
    if (!fs.existsSync(from)) {
      say(`!   no libnode.so for ${abi}, that architecture will not be packaged`);
      continue;
    }
    const to = path.join(android, "app", "src", "main", "jniLibs", abi, "libnode.so");
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    say(`libnode.so ${abi} ${(fs.statSync(to).size / (1024 * 1024)).toFixed(1)} MB`);
  }

  const headersFrom = path.join(staging, "include", "node");
  if (!fs.existsSync(path.join(headersFrom, "node.h"))) throw new Error("the node archive had no headers");
  const headersTo = path.join(android, "app", "src", "main", "cpp", "libnode", "include", "node");
  fs.rmSync(path.join(android, "app", "src", "main", "cpp", "libnode"), { recursive: true, force: true });
  fs.mkdirSync(headersTo, { recursive: true });
  fs.cpSync(headersFrom, headersTo, { recursive: true });
  say(`node headers ${fs.readdirSync(headersTo).length} files`);
  fs.rmSync(staging, { recursive: true, force: true });
}

function copyRelay() {
  const from = path.join(repo, "relay", "veyra-relay.js");
  const to = path.join(android, "app", "src", "main", "assets", "nodejs", "relay.js");
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  say(`relay script ${(fs.statSync(to).size / 1024).toFixed(0)} kB`);
}

// The app's version is the desktop app's version, so a phone and a computer
// running the same release say the same thing. A newer APK has to carry a
// higher version code to install over an older one, and the third number in the
// desktop version already rises with every build, so it is used as-is.
function stamp() {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, "relay-app", "package.json"), "utf8"));
  const given = String(process.env.VEYRA_APP_VERSION || "").trim();
  const base = given || String(pkg.version || "1.0.0");
  const [major, minor, third] = base.split(".").map(part => Number.parseInt(part, 10) || 0);
  const run = Number.parseInt(process.env.VEYRA_BUILD || process.env.GITHUB_RUN_NUMBER || "0", 10);
  const versionName = given ? base : `${major || 1}.${minor || 0}.${run}`;
  const versionCode = (major || 1) * 100000 + (minor || 0) * 1000 + (third || run || 0) % 1000;
  const file = path.join(android, "gradle.properties");
  const lines = fs.readFileSync(file, "utf8").split("\n")
    .filter(line => !/^veyra\.(versionCode|versionName)=/.test(line));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  lines.push(`veyra.versionCode=${versionCode}`, `veyra.versionName=${versionName}`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  say(`version ${versionName} (${versionCode})`);
}

download();
extract();
copyRelay();
stamp();
say("android sources are ready");
