"use strict";

// A relay app folder belongs to a Veyra session. When that session ends, the
// server stops listing it, and the folder used to sit there forever: the list
// filled with sessions nobody could open and a new folder was refused once the
// cap was reached. Pruning must remove exactly those folders, and nothing a
// person made or a different relay paired.

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sessions = require("../relay-app/src/sessions");

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "veyra-prune-"));
const code = "relaycode123456";

function makeVeyraFolder(id, { origin = "veyra", folderCode = code } = {}) {
  const made = sessions.ensureSession(userData, { id, name: id, code: folderCode });
  assert.ok(made.ok, made.error);
  if (origin !== "veyra") {
    const dir = sessions.folderFor(sessions.sessionsRoot(userData), id);
    const record = JSON.parse(fs.readFileSync(path.join(dir, sessions.SESSION_FILE), "utf8"));
    fs.writeFileSync(path.join(dir, sessions.SESSION_FILE), JSON.stringify({ ...record, origin }, null, 2));
  }
  return sessions.folderFor(sessions.sessionsRoot(userData), id);
}

// One live owner folder, one ended owner folder, one folder this person made
// themselves, one folder for a different relay, and one live guest session.
const liveOwner = makeVeyraFolder("u-42");
const endedOwner = makeVeyraFolder("u-99");
const personal = makeVeyraFolder("s-personal", { origin: "local" });
const otherRelay = makeVeyraFolder("u-77", { folderCode: "anothercode99" });
const liveGuest = makeVeyraFolder("s-guest1");

const removed = sessions.pruneEndedSessions(userData, {
  code,
  liveIds: ["u-42", "s-guest1"],
  keepId: "u-42"
});

assert.deepStrictEqual(removed, ["u-99"], "only the ended session's folder is removed");
assert.ok(fs.existsSync(liveOwner), "a live session keeps its folder");
assert.ok(fs.existsSync(liveGuest), "a live guest session keeps its folder");
assert.ok(fs.existsSync(personal), "a folder the person made is never touched");
assert.ok(fs.existsSync(otherRelay), "another relay's folder is never touched");
assert.ok(!fs.existsSync(endedOwner), "an ended session's folder is gone");

// A failed request must not look like "every session ended": no list means no
// pruning at all.
assert.deepStrictEqual(sessions.pruneEndedSessions(userData, { code }), [], "no list, no prune");
assert.deepStrictEqual(sessions.pruneEndedSessions(userData, { liveIds: [] }), [], "no code, no prune");
assert.ok(fs.existsSync(liveOwner), "an unanswered request leaves every folder alone");

// The folder of the session that is live right now is kept even if the server's
// answer raced behind its creation.
makeVeyraFolder("u-55");
const kept = sessions.pruneEndedSessions(userData, { code, liveIds: [], keepId: "u-55" });
assert.deepStrictEqual(kept.sort(), ["s-guest1", "u-42"], "everything else under this code is pruned");
assert.ok(fs.existsSync(sessions.folderFor(sessions.sessionsRoot(userData), "u-55")), "the kept folder survives");

fs.rmSync(userData, { recursive: true, force: true });
console.log("relay-session-prune: ok");
