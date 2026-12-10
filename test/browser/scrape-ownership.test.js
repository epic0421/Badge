import { test } from "node:test";
import assert from "node:assert/strict";

import { createScrapeClaim, ownsScrape } from "../../public/js/lib/scrape-ownership.js";

// The question this answers: when a page is watching a profile read, is its Cancel button allowed to
// stop the job on the server, or only to stop watching it? Getting it wrong in the permissive
// direction means a second tab silently cancels a read the first tab is waiting on.

/** A minimal sessionStorage stand-in, so the claim's storage rules are testable without a DOM. */
const memoryStorage = (initial = {}) => {
  const data = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => (data[k] = String(v)),
    removeItem: (k) => delete data[k],
    _dump: () => data,
  };
};

const attached = (job, joined) => ({ status: "attached", job, joined });

test("the tab that started the read owns it", () => {
  // A POST that started the scrape is told so explicitly.
  assert.equal(ownsScrape(attached("j1", false), ""), true);
});

test("a tab that joined someone else's read does not own it", () => {
  // A POST that joined an existing scrape is told so explicitly.
  assert.equal(ownsScrape(attached("j1", true), "j1"), false, "not even a stale claim overrides the server");
});

test("a reconnecting tab that did NOT start the read cannot cancel it", () => {
  // The case the whole mechanism exists for. A second tab opens mid-read and attaches with a bare
  // `GET`, which carries no `joined` at all. The server cannot tell it apart from a reload, so the
  // tab's own claim is the only evidence — and a freshly opened tab has none.
  const secondTab = "";
  assert.equal(ownsScrape(attached("j1", undefined), secondTab), false);
});

test("a reconnecting tab that DID start the read still owns it", () => {
  // Same `GET`, same missing `joined` — but this tab claimed the id before it reloaded.
  assert.equal(ownsScrape(attached("j1", undefined), "j1"), true);
});

test("a missing `joined` is not the same as `joined: false`", () => {
  // The trap: coercing the server's silence to `false` makes every reconnecting tab believe it
  // started the scrape, and the claim is never consulted.
  const noClaim = "";
  assert.equal(ownsScrape(attached("j1", undefined), noClaim), false, "silence falls back to the claim");
  assert.equal(ownsScrape(attached("j1", false), noClaim), true, "an explicit `false` is an answer");
});

test("nothing is owned when there's nothing attached", () => {
  for (const status of ["idle", "gone", "error", "busy"]) {
    assert.equal(ownsScrape({ status, job: "j1", joined: false }, "j1"), false);
  }
});

test("a claim survives a reload but not a new tab", () => {
  // sessionStorage is what gives the claim its reach: shared with the reloaded tab, invisible to a
  // newly opened one. This is the storage behaviour the design leans on, pinned here so a switch to
  // localStorage (which would break it) shows up as a failure.
  const tab = memoryStorage();
  const claim = createScrapeClaim(tab);

  claim.claim("j1");
  const reloaded = createScrapeClaim(tab); // same storage: the tab came back
  assert.equal(reloaded.claimed(), "j1");

  const newTab = createScrapeClaim(memoryStorage()); // separate storage: a different tab
  assert.equal(newTab.claimed(), "");
});

test("releasing only clears this scrape's claim", () => {
  const claim = createScrapeClaim(memoryStorage());
  claim.claim("j1");

  claim.release("j2"); // a late release from an older scrape
  assert.equal(claim.claimed(), "j1", "must not clear a newer scrape's claim");

  claim.release("j1");
  assert.equal(claim.claimed(), "");
});

test("storage that throws degrades to 'not mine', which is the safe side", () => {
  const hostile = {
    getItem: () => {
      throw new Error("SecurityError: storage disabled");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  const claim = createScrapeClaim(hostile);

  claim.claim("j1");
  assert.equal(claim.claimed(), "");
  assert.equal(ownsScrape(attached("j1", undefined), claim.claimed()), false);
});
