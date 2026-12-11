"use strict";

/**
 * Signs the macOS app when the build has no Developer ID certificate.
 *
 * Apple Silicon will not run code that has no signature at all: the app is
 * killed at launch and Finder reports the download as damaged, which reads like
 * a broken file rather than a missing signature. Signing ad hoc is enough for
 * macOS to load every binary in the bundle, so the app starts; it is not enough
 * to tell Gatekeeper the app is known, so the first launch from a download still
 * asks the visitor to confirm.
 *
 * A build that has a real certificate has already been signed by the time this
 * runs, and a signature that verifies is left exactly as it is.
 */

const { execFileSync } = require("node:child_process");
const path = require("node:path");

function verifies(appPath) {
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  if (verifies(appPath)) return;

  // --deep signs the frameworks and helpers inside the bundle as well. They are
  // separate binaries as far as macOS is concerned, and an unsigned helper is
  // enough to make the whole app fail to launch.
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], { stdio: "inherit" });
  if (!verifies(appPath)) throw new Error(`the ad-hoc signature on ${appPath} did not verify`);
  console.log(`ad-hoc signed ${appPath}`);
};
