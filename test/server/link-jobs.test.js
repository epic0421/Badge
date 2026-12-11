import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The link walk is the server paying for clip pages on its own clock, so what these tests are about
// is the two promises that make it worth anything at all: an answer is written into the stored grid
// the moment it's known (that's what lets a closed tab still find the clip resolved), and a second
// caller joins the walk rather than starting a second one over the same pages.
//
// The walk asks Medal for one clip page per clip, which is covered against the live shape by
// clip-url.test.js and url-cache.test.js; here the network is stubbed so a case can say "this clip
// answers with a url", "Medal refused it" or "the connection died".
//
// Stamping goes to the grid singleton, which persists to DATA_DIR. Point it at a throwaway folder so
// a stamp here can't create a `data/` folder in the repo.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-links-state-"));
process.env.DATA_DIR = STATE_DIR;

const {
  startLinkJob,
  findJob,
  runningJob,
  cancelLinkJob,
  shutdownJobs,
  snapshotPayload,
  activeLinkJobCount,
  resetLinkJobs,
} = await import("../../src/jobs/link-jobs.js");
const { collectionStore } = await import("../../src/collection/store.js");
// Medal's url cache is module-global and keyed by clip id, so a clip resolved by one case would be
// handed to the next for free and never reach the stub.
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

const REAL = "https://cdn.medal.tv/mediac/1QLxRlWt5E64o4.mp4?auth=exp=9999999999~hmac=abc";
const link = (id) => `https://medal.tv/clips/${id}`;
const clipIdOf = (href) => href.match(/clips\/([^/?]+)/)?.[1] ?? "";

/**
 * Stubs the clip pages so each clip id answers the way a case needs. `answer(id)` returns the url,
 * `""` for a page that names no clip file (Medal refused), or `null` for a connection that never
 * completed.
 */
function stubClipPages(answer = () => REAL) {
  const original = globalThis.fetch;
  const asked = [];

  globalThis.fetch = async (href) => {
    const id = clipIdOf(href);
    asked.push(id);
    const result = await answer(id);
    if (result === null) {
      // A 200 whose body dies part way through: the page was paid for and never arrived. That is a
      // different thing from a page that came back and named nothing, and the walk must not confuse
      // them — see the three-valued note in src/jobs/link-jobs.js.
      return new Response(
        new ReadableStream({ start(controller) { controller.error(new Error("body died")); } }),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "VideoObject",
      name: "lag",
      contentUrl: result,
    })}</script>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  };

  return { asked, restore: () => (globalThis.fetch = original) };
}

/** Waits for a walk's own workers to come home, so a case never hands the next one a job in flight. */
async function settle(job) {
  await job.settled;
  return findJob(job.id);
}

/** Fresh grid, empty registry and empty url cache, so nothing leaks between cases. */
function reset(cards = []) {
  resetLinkJobs();
  collectionStore.reset();
  clearUrlCache();
  if (cards.length) collectionStore.set(cards);
}

function card(id, extra = {}) {
  return { link: link(id), title: `clip ${id}`, selected: true, ...extra };
}

test("a resolved url is stamped into the stored grid as it lands", async () => {
  reset([card("aaa"), card("bbb")]);
  const pages = stubClipPages(() => REAL);

  try {
    const { job } = startLinkJob([link("aaa"), link("bbb")]);
    await settle(job);

    assert.deepEqual(collectionStore.get().map((c) => c.url), [REAL, REAL], "both clips hold the url");
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.done, 2);
    assert.equal(snap.failed, 0);
    assert.equal(snap.unanswered, 0);
    // The answers are still sent, because the page that *started* the walk doesn't have them: the
    // server wrote them into its copy of the grid, and an empty answer here is a page whose cards sit
    // saying "getting link…" over clips it could download.
    assert.deepEqual(snap.urls.map((u) => u.url), [REAL, REAL]);
  } finally {
    pages.restore();
  }
});

test("a clip that isn't on the grid is still answered, and nothing is stamped", async () => {
  reset([card("aaa")]);
  const pages = stubClipPages(() => REAL);

  try {
    const { job } = startLinkJob([link("aaa"), link("ghost")]);
    await settle(job);

    assert.equal(collectionStore.get().length, 1, "a walk must not invent cards");
    assert.equal(snapshotPayload(findJob(job.id)).done, 2, "both clips were still walked");
  } finally {
    pages.restore();
  }
});

test("the three answers are counted apart, because they mean different things downstream", async () => {
  reset([card("ok"), card("no"), card("silent")]);
  const pages = stubClipPages((id) => {
    if (id === "ok") return REAL;
    if (id === "no") return "";
    return null;
  });

  try {
    const { job } = startLinkJob([link("ok"), link("no"), link("silent")]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.done, 3);
    assert.equal(snap.failed, 1, "a refusal is a permanent no");
    assert.equal(snap.unanswered, 1, "a fetch that never completed says nothing about the clip");

    const stored = Object.fromEntries(collectionStore.get().map((c) => [c.link, c.url]));
    assert.equal(stored[link("ok")], REAL);
    assert.equal(stored[link("no")] || "", "", "a refusal is deliberately not stamped as a blank");
    assert.equal(stored[link("silent")] || "", "", "an unanswered clip stays chaseable");
  } finally {
    pages.restore();
  }
});

test("a second caller joins the running walk and only the new clips are queued", async () => {
  reset([card("aaa"), card("bbb"), card("ccc")]);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const pages = stubClipPages(async () => {
    await gate;
    return REAL;
  });

  try {
    const first = startLinkJob([link("aaa"), link("bbb")]);
    // Same clip spelled the way the other end spells it, plus one the walk hasn't got to.
    const second = startLinkJob(["https://medal.tv/games/valorant/clips/aaa?x=1", link("ccc")]);

    assert.equal(second.joined, true);
    assert.equal(second.job.id, first.job.id, "one walk at a time");
    assert.equal(second.added, 1, "the clip already queued must not be paid for twice");
    assert.equal(runningJob().id, first.job.id);

    release();
    await settle(first.job);

    const snap = snapshotPayload(findJob(first.job.id));
    assert.equal(snap.total, 3, "aaa, bbb and ccc — not aaa twice");
    assert.equal(snap.done, 3);
    assert.equal(pages.asked.filter((id) => id === "aaa").length, 1, "one clip page per clip");
    assert.equal(collectionStore.get().filter((c) => c.url === REAL).length, 3);
  } finally {
    pages.restore();
  }
});

test("a caller arriving after the walk finished gets a new job, not a revived one", async () => {
  reset([card("aaa"), card("bbb")]);
  const pages = stubClipPages(() => REAL);

  try {
    const first = startLinkJob([link("aaa")]);
    await settle(first.job);
    assert.equal(activeLinkJobCount(), 0);

    // A finished walk has no workers left to read a pushed link, so joining it would leave a page
    // watching a bar that can never move. A fresh job over the new clips is the honest answer, and
    // the first walk's stamps stay in the grid either way.
    const second = startLinkJob([link("bbb")]);
    assert.equal(second.joined, false);
    assert.notEqual(second.job.id, first.job.id);

    await settle(second.job);
    assert.equal(collectionStore.get().find((c) => c.link === link("aaa")).url, REAL);
    assert.equal(collectionStore.get().find((c) => c.link === link("bbb")).url, REAL);
  } finally {
    pages.restore();
  }
});

test("`seen` returns only the answers a caller hasn't reported yet", async () => {
  reset([card("aaa"), card("bbb"), card("ccc")]);
  const pages = stubClipPages((id) => `${REAL}#${id}`);

  try {
    const { job } = startLinkJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    const done = findJob(job.id);
    assert.equal(snapshotPayload(done, 0).urls.length, 3, "a caller that has seen nothing gets all");
    assert.equal(snapshotPayload(done, 1).urls.length, 2);
    assert.equal(snapshotPayload(done, 3).urls.length, 0, "one that is caught up gets nothing");
    // A `seen` past the end is a caller that has heard more than there is; it gets nothing rather
    // than the whole list again.
    assert.equal(snapshotPayload(done, 99).urls.length, 0);
    // The same slicing applies after the walk is over, which is the case that matters most: the page
    // that started it and only now got round to asking.
    assert.equal(collectionStore.get().filter((c) => c.url).length, 3);
  } finally {
    pages.restore();
  }
});

test("a cancelled walk stops pulling new pages and reports where it stopped", async () => {
  const links = Array.from({ length: 60 }, (_, i) => link(`clip${i}`));
  reset(links.map((_, i) => card(`clip${i}`)));
  const pages = stubClipPages(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return REAL;
  });

  try {
    const { job } = startLinkJob(links);
    cancelLinkJob(job.id);
    await settle(job);

    assert.ok(
      pages.asked.length < links.length,
      `cancelled walk asked for ${pages.asked.length} of ${links.length} pages`,
    );
    assert.equal(findJob(job.id).state, "cancelled");
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.running, false);
    assert.equal(snap.total, links.length, "the total stays honest about what was asked for");
    // A page already paid for is still worth stamping into the grid.
    assert.ok(snap.done > 0, "an in-flight clip should still be answered");
    assert.equal(collectionStore.get().filter((c) => c.url === REAL).length, snap.done);
  } finally {
    pages.restore();
  }
});

test("cancelling a walk that already ended is not an error", () => {
  reset([card("aaa")]);
  assert.equal(cancelLinkJob("000000000000000000000000"), null);
});

test("an empty request starts nothing", () => {
  reset([card("aaa")]);
  assert.equal(startLinkJob([]).ok, false);
  assert.equal(startLinkJob(["", "  "]).ok, false);
  assert.equal(startLinkJob(null).ok, false);
  assert.equal(runningJob(), null);
});

test("shutdown stops a walk and waits for it to notice", async () => {
  reset([card("aaa")]);
  const pages = stubClipPages(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return REAL;
  });

  try {
    const { job } = startLinkJob(Array.from({ length: 40 }, (_, i) => link(`sd${i}`)));
    await shutdownJobs();

    assert.equal(findJob(job.id).state, "cancelled");
    assert.equal(activeLinkJobCount(), 0, "nothing is still walking after shutdown");
    // A second SIGTERM must not restart the wait.
    await shutdownJobs();
  } finally {
    pages.restore();
  }
});
