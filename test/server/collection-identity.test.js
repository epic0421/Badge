import { test } from "node:test";
import assert from "node:assert/strict";

import { CLIENT_COOKIE, clientCookie, isClientId, newClientId, readClientId } from "../../src/collection/identity.js";

// The cookie is the only thing that says "this browser", so it's the only thing standing between one
// browser's clip list and another's. What's pinned down here is that the id is unguessable, that a
// value the page made up is ignored rather than trusted, and that the flags that make it unreachable
// from another site are actually on the wire.

test("an issued id is unguessable and round-trips through the validator", () => {
  const ids = new Set(Array.from({ length: 50 }, newClientId));
  assert.equal(ids.size, 50, "ids must not repeat — a collision would merge two browsers");
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(isClientId(id), true);
  }
});

test("a request with no cookie has no identity", () => {
  assert.equal(readClientId({ headers: {} }), "");
  assert.equal(readClientId({ headers: { cookie: "" } }), "");
  assert.equal(readClientId({}), "");
});

test("an unrelated cookie is not an identity", () => {
  assert.equal(readClientId({ headers: { cookie: "other=1; theme=dark" } }), "");
});

test("a hand-made id is ignored rather than trusted", () => {
  // `document.cookie` is writable for same-origin pages, so a stale or crafted value arriving back is
  // expected. Treating it as an identity would let a page pick which collection it talks to.
  for (const bogus of ["deadbeef", "A".repeat(32), "z".repeat(32), "x".repeat(31), ""] ) {
    assert.equal(readClientId({ headers: { cookie: `${CLIENT_COOKIE}=${bogus}` } }), "", `${bogus} must not pass`);
  }
});

test("a bogus id doesn't hide a good one set on a wider path", () => {
  // Two cookies of the same name is a real situation (one set on `/`, one on a subpath), and the
  // first one being junk shouldn't cost the browser its collection.
  const good = newClientId();
  const header = `${CLIENT_COOKIE}=junk; ${CLIENT_COOKIE}=${good}`;
  assert.equal(readClientId({ headers: { cookie: header } }), good);
});

test("the cookie is wrapped so another site can neither read it nor send it", () => {
  const value = clientCookie(newClientId());
  assert.match(value, new RegExp(`^${CLIENT_COOKIE}=`));
  // HttpOnly: a cross-site script can't exfiltrate the id.
  assert.match(value, /HttpOnly/);
  // SameSite=Strict: the browser withholds it from every cross-site request, so an attacker's page
  // can't even name a collection to overwrite.
  assert.match(value, /SameSite=Strict/);
  // Path=/ so the download and status routes can tell who they're talking to too.
  assert.match(value, /Path=\//);
  // A session cookie: it must die with the browser, so a shared machine doesn't keep a clip list.
  assert.doesNotMatch(value, /Max-Age|Expires/i);
});
