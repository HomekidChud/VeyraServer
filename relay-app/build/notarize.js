"use strict";

/**
 * Notarizes the macOS app when the build machine holds Apple credentials.
 *
 * Signing alone is not enough for a download: a signed but unnotarized bundle
 * still makes Gatekeeper say "Apple could not verify 'Veyra' is free of malware"
 * and refuse to open it, which reads to the visitor as a broken or unsafe app
 * rather than a missing build step. Notarization is Apple's own check of the
 * signed bundle, and a stapled ticket is what lets the first launch open with no
 * dialog at all.
 *
 * The credentials are build-machine secrets and are never in the repository:
 *   APPLE_ID                    the Apple developer account email
 *   APPLE_APP_SPECIFIC_PASSWORD an app-specific password for that account
 *   APPLE_TEAM_ID               the developer team identifier
 * With all three set, this hook submits the signed app to Apple, waits for the
 * verdict and staples the ticket into the bundle. With any of them missing the
 * build still succeeds — it just cannot be opened by Gatekeeper without the
 * visitor confirming it, so say that in the log instead of shipping quietly.
 */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function credentials() {
  const appleId = String(process.env.APPLE_ID || "").trim();
  const password = String(process.env.APPLE_APP_SPECIFIC_PASSWORD || process.env.APPLE_PASSWORD || "").trim();
  const teamId = String(process.env.APPLE_TEAM_ID || "").trim();
  return appleId && password && teamId ? { appleId, password, teamId } : null;
}

exports.default = async function notarize(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const auth = credentials();
  if (!auth) {
    console.warn([
      "",
      "  macOS build is signed but NOT notarized:",
      "  APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID are not set on this machine.",
      "  Gatekeeper will refuse the first launch of this download with",
      "  \"Apple could not verify 'Veyra' is free of malware\", until the visitor allows it by hand.",
      "  Add those three secrets (and a Developer ID Application certificate) to notarize it.",
      ""
    ].join("\n"));
    return;
  }

  // notarytool accepts an archive of the bundle, not the bundle itself.
  const archive = path.join(os.tmpdir(), `veyra-notarize-${process.pid}-${Date.now()}.zip`);
  execFileSync("ditto", ["-c", "-k", "--keepParent", appPath, archive], { stdio: "inherit" });
  try {
    execFileSync("xcrun", [
      "notarytool", "submit", archive,
      "--apple-id", auth.appleId,
      "--password", auth.password,
      "--team-id", auth.teamId,
      "--wait"
    ], { stdio: "inherit" });
    // The ticket has to travel with the app, or the first launch on a machine
    // that cannot reach Apple still asks the visitor to confirm it.
    execFileSync("xcrun", ["stapler", "staple", appPath], { stdio: "inherit" });
    execFileSync("xcrun", ["stapler", "validate", appPath], { stdio: "inherit" });
    console.log(`notarized and stapled ${appPath}`);
  } finally {
    fs.rmSync(archive, { force: true });
  }
};
