// Normalises the Server field in the relay app's settings.
//
// The field used to take anything the visitor typed and hand it to the relay
// child as `--server`. A value like "localhost://1000" was saved happily and the
// relay then polled an address no fetch can open, which looks identical to a
// relay that is not running: the window said "Not paired" with nothing to act
// on. A bare host and port is the shape people type, so give it http://, and
// refuse anything that is not an http(s) address instead of storing it.

function trimPath(pathname) {
  return String(pathname || "").replace(/\/+$/, "");
}

function normalizeServerText(input) {
  const text = String(input == null ? "" : input).trim();
  // An empty field means "use the built-in server", which is a valid choice.
  if (!text) return { value: "" };
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const withScheme = hasScheme ? text : `http://${text}`;
  let url;
  try { url = new URL(withScheme); } catch {
    return { error: "That is not a server address. Use the one Veyra printed, like http://localhost:10000." };
  }
  if (!/^https?:$/.test(url.protocol)) {
    return { error: "The relay needs an http:// or https:// address, like http://localhost:10000." };
  }
  if (!url.hostname) {
    return { error: "That address has no host. Use something like http://localhost:10000." };
  }
  if (url.username || url.password) {
    return { error: "Leave the username and password out of the server address." };
  }
  if (url.search || url.hash) {
    return { error: "Use the server's base address, without a query string or #fragment." };
  }
  return { value: `${url.origin}${trimPath(url.pathname)}` };
}

module.exports = { normalizeServerText };
