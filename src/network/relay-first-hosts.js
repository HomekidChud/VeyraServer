"use strict";

/**
 * Hosts that should always leave through the visitor's relay when one is
 * running, instead of waiting to be refused first.
 *
 * The retry-after-refusal path is right for a site that simply does not like
 * Veyra's address. It is wrong for sign-in: an OAuth flow that has already been
 * refused leaves a broken half-session behind, and the cookie it needed was
 * never set from the trusted address. Google's account pages and a chess.com
 * login both fall into that second group — the first request is already the
 * important one, and it must come from home, not from a datacenter.
 *
 * Matching is on whole labels, so `chess.com` covers `www.chess.com` and
 * `login.chess.com` but never `notchess.com`, and `accounts.google.com` does
 * not widen to every Google property.
 *
 * Operators can override the list with VEYRA_RELAY_FIRST_HOSTS (comma or space
 * separated). An empty value disables relay-first and restores the old
 * retry-after-refusal behaviour for every host.
 */

const DEFAULT_HOSTS = Object.freeze([
  "accounts.google.com",
  "accounts.youtube.com",
  "chess.com",
  "login.microsoftonline.com",
  "appleid.apple.com"
]);

function normalizeHost(value) {
  return String(value || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "").replace(/:\d+$/, "");
}

function parseHosts(raw) {
  if (Array.isArray(raw)) return raw.map(normalizeHost).filter(Boolean);
  return String(raw || "")
    .split(/[\s,]+/)
    .map(normalizeHost)
    .filter(host => host && /^[a-z0-9.-]+$/.test(host));
}

function createRelayFirstPolicy({ hosts = process.env.VEYRA_RELAY_FIRST_HOSTS ?? DEFAULT_HOSTS } = {}) {
  const list = parseHosts(hosts);
  return {
    hosts: list,
    matches(host) {
      const name = normalizeHost(host);
      if (!name) return false;
      return list.some(rule => name === rule || name.endsWith(`.${rule}`));
    },
    list: () => [...list]
  };
}

module.exports = { createRelayFirstPolicy, parseHosts, normalizeHost, DEFAULT_HOSTS };
