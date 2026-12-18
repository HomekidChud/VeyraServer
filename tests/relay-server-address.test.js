import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { normalizeServerText } = require("../relay-app/src/server-address.js");

// A bare host and port is what people type into the Server field.
assert.deepEqual(normalizeServerText("localhost:10000"), { value: "http://localhost:10000" });
assert.deepEqual(normalizeServerText("127.0.0.1:10000"), { value: "http://127.0.0.1:10000" });
assert.deepEqual(normalizeServerText(" http://localhost:10000/ "), { value: "http://localhost:10000" });
assert.deepEqual(normalizeServerText("https://veyraserver.example.com"), { value: "https://veyraserver.example.com" });
assert.deepEqual(normalizeServerText(""), { value: "" }, "an empty field keeps the built-in server");

// The value that was silently saved before: "localhost://1000" is not an http
// address, and the relay then polled something no fetch can open.
assert.ok(normalizeServerText("localhost://1000").error, "a bogus scheme is refused with a reason");
assert.match(normalizeServerText("localhost://1000").error, /http:\/\//, "the message shows the shape to use");
assert.ok(normalizeServerText("ftp://localhost:10000").error, "only http(s) is a relay server");
assert.ok(normalizeServerText("http://user:pass@localhost:10000").error, "credentials do not belong in the address");
assert.ok(normalizeServerText("http://localhost:10000/?x=1").error, "a query string is refused");
assert.ok(normalizeServerText("http://").error, "a scheme with no host is refused");

console.log("Relay server address checks passed");
