"use strict";

/**
 * Veyra's work done on the visitor's own computer.
 *
 * Two things stopped being Veyra's job: a file the visitor downloads is fetched
 * and written on their own disk, and a file they open is opened by their own
 * programs. Veyra sends the job through the relay and gets the answer back —
 * the path, the size, whether it opened — instead of keeping a copy.
 *
 * Everything here stays offline: the target guard is checked before any fetch,
 * and the egress path is driven by polling directly.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-tasks-"));
process.env.VEYRA_DOWNLOAD_DIR = path.join(ROOT, "Downloads");

const relay = require("../relay/veyra-relay.js");
const sessions = require("../relay-app/src/sessions.js");
const { DeviceEgress } = require("../src/network/device-egress.js");

const CODE = "b7c1d2e3f405162738495a6b7c8d9e0f";

(async () => {
  // ── a name is a name, never a path ───────────────────────────────────────
  assert.equal(relay.cleanFileName("../../etc/passwd", "download"), "passwd",
    "a name that climbs directories keeps only its last part");
  assert.equal(relay.cleanFileName("..\\..\\windows\\system32\\cmd.exe", "download"), "cmd.exe",
    "a Windows path is cut the same way");
  assert.equal(relay.cleanFileName("", "download"), "download", "an empty name falls back");
  assert.equal(relay.cleanFileName("...", "download"), "download", "a name of dots is no name");
  assert.equal(relay.cleanFileName("Track 01 (radio edit).mp3", "download"), "Track 01 (radio edit).mp3",
    "an ordinary name survives untouched");

  const dir = path.join(ROOT, "unique");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "report.pdf"), "x");
  const second = relay.uniquePath(dir, "report.pdf");
  assert.equal(path.basename(second), "report (2).pdf", "a second download of the same name does not overwrite the first");
  fs.writeFileSync(second, "y");
  assert.equal(path.basename(relay.uniquePath(dir, "report.pdf")), "report (3).pdf", "and the next one counts up");

  // ── nothing private is fetched, and nothing outside the folder is opened ──
  const refused = await relay.saveDownload({ id: "j1", url: "http://127.0.0.1/secret", name: "x" });
  assert.equal(refused.errorCode, "DEVICE_TARGET_REFUSED", "a loopback download is refused before any request");
  const lan = await relay.saveDownload({ id: "j2", url: "http://192.168.1.9/secret" });
  assert.equal(lan.errorCode, "DEVICE_TARGET_REFUSED", "a LAN address is refused too");

  const outside = await relay.openOnComputer({ id: "j3", path: "/etc/passwd" });
  assert.equal(outside.errorCode, "DEVICE_OPEN_REFUSED", "a file outside the download folder is refused");
  const escape = await relay.openOnComputer({ id: "j4", path: path.join(process.env.VEYRA_DOWNLOAD_DIR, "..", "..", "elsewhere.sh") });
  assert.equal(escape.errorCode, "DEVICE_OPEN_REFUSED", "a path that walks out with .. is refused");
  const missing = await relay.openOnComputer({ id: "j5", path: path.join(process.env.VEYRA_DOWNLOAD_DIR, "gone.exe") });
  assert.equal(missing.errorCode, "DEVICE_OPEN_MISSING", "a file this computer no longer has says so");
  assert.equal((await relay.openOnComputer({ id: "j6" })).errorCode, "DEVICE_OPEN_PATH_REQUIRED", "an open with no path is refused");

  // On a phone there is no `open` to call. The relay hands the file to the app
  // that hosts it instead, and waits for that app to say what happened.
  fs.mkdirSync(process.env.VEYRA_DOWNLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.VEYRA_DOWNLOAD_DIR, "annual-report.pdf"), "x");
  const asked = [];
  const host = require("node:http").createServer((request, response) => {
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", () => {
      asked.push({ url: request.url, body });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(done => host.listen(0, "127.0.0.1", done));
  process.env.VEYRA_ANDROID_OPEN = `http://127.0.0.1:${host.address().port}/api/open`;
  const onPhone = await relay.openOnComputer({ id: "j7", path: path.join(process.env.VEYRA_DOWNLOAD_DIR, "annual-report.pdf") });
  assert.equal(onPhone.ok, true, "the phone's app is asked to open it");
  assert.equal(asked.length, 1, "exactly once");
  assert.deepEqual(JSON.parse(asked[0].body), { name: "annual-report.pdf" },
    "the app is given a name inside its own folder, never a path");
  host.close();
  delete process.env.VEYRA_ANDROID_OPEN;

  // A relay without a browser still holds files and opens them: the disk and
  // the programs are why these two exist, and neither needs Chromium.
  const caps = relay.relayCaps().split(",");
  assert.ok(caps.includes("download"), "the relay advertises that it can hold a download");
  assert.ok(caps.includes("open"), "and that it can open one");
  assert.ok(caps.includes("share"), "and that it can send one back to Veyra");

  // ── the return leg is guarded like the other two ──────────────────────────
  assert.equal((await relay.shareWithVeyra({ id: "s1", path: "/etc/passwd" })).errorCode, "DEVICE_SHARE_REFUSED",
    "a file outside the download folder is never uploaded");
  assert.equal((await relay.shareWithVeyra({ id: "s2", path: path.join(process.env.VEYRA_DOWNLOAD_DIR, "..", "..", "notes.txt") })).errorCode, "DEVICE_SHARE_REFUSED",
    "a path that walks out with .. is refused too");
  assert.equal((await relay.shareWithVeyra({ id: "s3", path: path.join(process.env.VEYRA_DOWNLOAD_DIR, "gone.zip") })).errorCode, "DEVICE_OPEN_MISSING",
    "a file this computer no longer has says so");
  assert.equal((await relay.shareWithVeyra({ id: "s4" })).errorCode, "DEVICE_SHARE_PATH_REQUIRED",
    "a share with no path is refused");

  // ── the server side: one job, the right kind, the relay's own answer ──────
  const egress = new DeviceEgress({ timeoutMs: 2_000, staleMs: 30_000 });
  await assert.rejects(
    egress.task(CODE, { kind: "download", url: "https://example.com/a.pdf" }),
    error => error.code === "DEVICE_RELAY_OFFLINE",
    "a task for a code with no relay fails clearly"
  );

  const poll = egress.poll(CODE, 1_000);
  const work = egress.task(CODE, { kind: "download", url: "https://example.com/a.pdf", name: "a.pdf" });
  const job = await poll;
  assert.ok(job && job.id, "the task reaches the relay as a job");
  assert.equal(job.kind, "download", "the job keeps its kind");
  assert.equal(job.url, "https://example.com/a.pdf", "the job carries the address");
  assert.equal(job.name, "a.pdf", "and the name it was given");
  assert.ok(job.priority > 0, "a person waiting on a download is not behind page assets");

  egress.complete(CODE, job.id, { id: job.id, ok: true, kind: "download", path: "/home/user/Downloads/Veyra/a.pdf", name: "a.pdf", size: 2048 });
  const answer = await work;
  assert.equal(answer.ok, true, "the relay's answer comes back whole rather than as a page record");
  assert.equal(answer.size, 2048, "the size the computer wrote is reported");
  assert.equal(answer.bytes, undefined, "it is a size, not a page body length: a big file must not take the large-answer path");

  const refusedJob = await (async () => {
    const waiting = egress.poll(CODE, 1_000);
    const open = egress.task(CODE, { kind: "open", path: "/home/user/Downloads/Veyra/a.pdf" });
    const next = await waiting;
    egress.complete(CODE, next.id, { id: next.id, error: "That file is outside the folder this relay downloads into.", errorCode: "DEVICE_OPEN_REFUSED" });
    return { next, open };
  })();
  assert.equal(refusedJob.next.kind, "open", "an open travels the same path");
  await assert.rejects(refusedJob.open, error => error.code === "DEVICE_OPEN_REFUSED", "a refused open surfaces as an error, not a success");

  // ── pressing a page is still pressing, not a task ─────────────────────────
  // Both used to be called `act` on one class, and the task version silently
  // replaced the press: the button re-fetched the page instead of pressing it.
  // The relay says what it can do when it polls; a press needs the browser.
  await egress.poll(CODE, 1_000, "render,act");
  const pressed = (async () => {
    const waiting = egress.poll(CODE, 1_000);
    const press = egress.act(CODE, { url: "https://example.com/", actions: [{ selector: "#accept" }] });
    const job = await waiting;
    egress.complete(CODE, job.id, { id: job.id, status: 200, headers: {}, bodyB64: Buffer.from("<html>ok</html>").toString("base64"), acted: [{ selector: "#accept" }] });
    return { job, record: await press };
  })();
  const press = await pressed;
  assert.equal(press.job.kind, "act", "a press reaches the relay as a press");
  assert.equal(press.record.status, 200, "and comes back as a page record");
  assert.deepEqual(press.record.acted, [{ selector: "#accept" }], "with the element the browser actually pressed");

  // ── a folder for the session behind a pairing code ────────────────────────
  const userData = path.join(ROOT, "userData");
  const made = sessions.ensureSession(userData, { id: "s-4a91c2ff", name: "Jamie", code: CODE });
  assert.equal(made.ok, true, "a paired session gets a folder");
  assert.equal(made.created, true, "the first time it is made");
  assert.equal(made.session.name, "Jamie", "and keeps the name it was given");
  assert.ok(fs.existsSync(made.session.folder), "the folder is on disk");
  assert.ok(fs.existsSync(path.join(made.session.folder, "Downloads")), "with a Downloads folder inside it");
  assert.ok(fs.existsSync(path.join(made.session.folder, "Notes")), "and somewhere for notes");

  const again = sessions.ensureSession(userData, { id: "s-4a91c2ff", code: CODE });
  assert.equal(again.created, false, "asking twice does not make a second folder");
  assert.equal(again.session.name, "Jamie", "and does not lose the name");
  assert.equal(sessions.listSessions(userData).length, 1, "there is still exactly one folder");

  const odd = sessions.ensureSession(userData, { id: "s/../../etc" });
  assert.equal(odd.ok, true, "an id with punctuation in it is still usable");
  assert.ok(odd.session.folder.startsWith(path.join(userData, "sessions") + path.sep),
    "the folder for a hostile-looking id still sits inside the sessions root");
  assert.doesNotMatch(odd.session.id, /[./\\]/, "the id keeps no character that could climb a directory");
  assert.equal(sessions.ensureSession(userData, {}).ok, false, "an id is required");

  // A session that lands here is named for Veyra when Veyra gave no name.
  const unnamed = sessions.ensureSession(userData, { id: "s-77aa00bb" });
  assert.match(unnamed.session.name, /^Veyra /, "an unnamed session is labelled as Veyra's");

  // ── the wiring: server endpoint, app adoption, download folder ────────────
  const server = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const egressSource = fs.readFileSync(path.join(__dirname, "..", "src", "network", "device-egress.js"), "utf8");
  assert.match(server, /app\.get\('\/api\/relay\/session'/, "the server answers which session a code holds");
  assert.match(server, /app\.post\('\/api\/relay\/task'/, "and takes the work Veyra hands the computer");
  assert.match(server, /kind === 'download'/, "a download is one kind of that work");
  assert.match(server, /kind === 'open'/, "an open is the other");
  assert.match(server, /deviceEgress\.task\(verdict\.code, \{ kind: 'download'/, "downloads go out through the relay queue");
  assert.match(server, /deviceEgress\.task\(verdict\.code, \{ kind: 'share'/, "and so do files sent back");
  assert.match(server, /type:'veyra:download',url:u,name:/, "a page's file link starts a tracked download instead of a silent frame download");
  assert.match(server, /if\(!a\|\|!a\.hasAttribute\('download'\)\)return;/, "only a link marked as a download is taken");
  // One `act` on the class, and it is the press: a task method of the same name
  // used to replace it, so every press re-fetched the page instead.
  assert.equal((egressSource.match(/\n  async act\(code, payload = \{\}\) \{/g) || []).length, 1, "pressing a page is defined exactly once");
  assert.equal((egressSource.match(/\n  task\(code, job\) \{/g) || []).length, 1, "and running a task is a different method");

  const appMain = fs.readFileSync(path.join(__dirname, "..", "relay-app", "src", "main.js"), "utf8");
  assert.match(appMain, /adoptVeyraSession/, "the app asks which session its code holds");
  assert.match(appMain, /sessionsStore\.ensureSession/, "and makes that folder itself");
  assert.match(appMain, /VEYRA_DOWNLOAD_DIR/, "the relay is told where to write a download");
  assert.match(appMain, /watchVeyraSession/, "the question is asked again while the relay runs");

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log("relay-tasks: ok");
})().catch(error => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
