import { test } from "node:test";
import assert from "node:assert/strict";

import { createJobClaim, ownsJob, SCRAPE_JOB_KEY, LINK_JOB_KEY } from "../../public/js/lib/job-claim.js";

// The question this answers: when a page is watching a long-running server job, is its Cancel button
// allowed to stop the job, or only to stop watching it? Getting it wrong in the permissive direction
// means a second tab silently cancels work the first tab is waiting on.
//
// Two kinds of job are claimed — a profile scrape and a link walk — and the cases below are written
// against the scrape's key. The link walk's is a different string and nothing else: a shared key would
// let whichever job started second erase the other tab's claim, which is the one thing the two keys
// are for.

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
  assert.equal(ownsJob(attached("j1", false), ""), true);
});

test("a tab that joined someone else's read does not own it", () => {
  // A POST that joined an existing scrape is told so explicitly.
  assert.equal(ownsJob(attached("j1", true), "j1"), false, "not even a stale claim overrides the server");
});

test("a reconnecting tab that did NOT start the read cannot cancel it", () => {
  // The case the whole mechanism exists for. A second tab opens mid-read and attaches with a bare
  // `GET`, which carries no `joined` at all. The server cannot tell it apart from a reload, so the
  // tab's own claim is the only evidence — and a freshly opened tab has none.
  const secondTab = "";
  assert.equal(ownsJob(attached("j1", undefined), secondTab), false);
});

test("a reconnecting tab that DID start the read still owns it", () => {
  // Same `GET`, same missing `joined` — but this tab claimed the id before it reloaded.
  assert.equal(ownsJob(attached("j1", undefined), "j1"), true);
});

test("a missing `joined` is not the same as `joined: false`", () => {
  // The trap: coercing the server's silence to `false` makes every reconnecting tab believe it
  // started the scrape, and the claim is never consulted.
  const noClaim = "";
  assert.equal(ownsJob(attached("j1", undefined), noClaim), false, "silence falls back to the claim");
  assert.equal(ownsJob(attached("j1", false), noClaim), true, "an explicit `false` is an answer");
});

test("nothing is owned when there's nothing attached", () => {
  for (const status of ["idle", "gone", "error", "busy"]) {
    assert.equal(ownsJob({ status, job: "j1", joined: false }, "j1"), false);
  }
});

test("a claim survives a reload but not a new tab", () => {
  // sessionStorage is what gives the claim its reach: shared with the reloaded tab, invisible to a
  // newly opened one. This is the storage behaviour the design leans on, pinned here so a switch to
  // localStorage (which would break it) shows up as a failure.
  const tab = memoryStorage();
  const claim = createJobClaim(tab, SCRAPE_JOB_KEY);

  claim.claim("j1");
  const reloaded = createJobClaim(tab, SCRAPE_JOB_KEY); // same storage: the tab came back
  assert.equal(reloaded.claimed(), "j1");

  const newTab = createJobClaim(memoryStorage(), SCRAPE_JOB_KEY); // separate storage: a different tab
  assert.equal(newTab.claimed(), "");
});

test("releasing only clears this scrape's claim", () => {
  const claim = createJobClaim(memoryStorage(), SCRAPE_JOB_KEY);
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
  const claim = createJobClaim(hostile, SCRAPE_JOB_KEY);

  claim.claim("j1");
  assert.equal(claim.claimed(), "");
  assert.equal(ownsJob(attached("j1", undefined), claim.claimed()), false);
});

test("the two kinds of job are claimed under separate keys", () => {
  // The bug this exists for: a tab that started a profile read and then joined a link walk must not
  // lose its claim on the read — and the walk's owner must not be able to cancel the read by
  // releasing what it thinks is its own claim.
  assert.notEqual(SCRAPE_JOB_KEY, LINK_JOB_KEY);

  const tab = memoryStorage();
  const scrape = createJobClaim(tab, SCRAPE_JOB_KEY);
  const links = createJobClaim(tab, LINK_JOB_KEY);

  scrape.claim("s1");
  links.claim("l1");
  assert.equal(scrape.claimed(), "s1", "the scrape's claim survives the walk starting");
  assert.equal(links.claimed(), "l1");

  links.release("l1");
  assert.equal(scrape.claimed(), "s1", "releasing the walk's claim leaves the scrape's alone");
});
