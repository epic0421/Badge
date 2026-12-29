import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Tests the combined job's handoffs and shutdown: clips, links, and sizes must arrive without losing
// the tail, and late answers must not create or vanish work. Medal/CDN are stubbed with isolated state.
const STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-add-state-"));
process.env.DATA_DIR = STATE_DIR;

const {
  startAddJob,
  findJob,
  runningJob,
  cancelAddJob,
  cancelRunningJobs,
  snapshotPayload,
  activeAddJobCount,
  resetAddJobs,
} = await import("../../src/jobs/add-jobs.js");
const { queueStore } = await import("../../src/queue/store.js");
const { bootState } = await import("../../src/http/boot-state.js");
// Medal's url cache is module-global and keyed by clip id, so a clip resolved by one case would be
// handed to the next for free and never reach the stub.
const { clearUrlCache } = await import("../../src/medal/url-cache.js");
const { MAX_LINKS_PER_JOB } = await import("../../shared/link-walk-limits.js");

const PROFILE = "https://medal.tv/u/exampleuser";
const PAGE_SIZE = 60; // must match src/medal/profile.js
const CDN = "https://cdn.medal.tv/mediac";
const link = (id) => `https://medal.tv/clips/${id}`;
const videoUrl = (id) => `${CDN}/${id}.mp4?auth=exp=9999999999~hmac=abc`;
const clipIdOf = (href) => href.match(/(?:clips|api\/content)\/([^/?#]+)/)?.[1] ?? "";

/**
 * A clip record in the shape Medal's content API sends. `disguised` clips are the ones Medal
 * pretends are private: it sends a stand-in url, and the real file costs a whole clip page.
 *
 * The dates are deliberately scrambled against the feed order — `i * 37` steps through every residue
 * mod the total — so "the finished profile is laid out in the order the read reported" is an
 * assertion rather than a tautology.
 */
function clipRecord(i, { disguised = false, owner = "clip" } = {}) {
  const id = `${owner}-${i}`;
  return {
    contentId: id,
    poster: { displayName: "exampleuser" },
    contentTitle: `Clip ${i}`,
    category: { categoryId: 7, categoryName: "Rocket League" },
    created: Date.UTC(2024, 4, 1) - ((i * 37) % 180) * 60_000,
    contentUrl: disguised ? "https://medal.tv/static/stand-in.mp4" : videoUrl(id),
    thumbnailUrl: `https://cdn.medal.tv/thumbs/${id}.jpg`,
    contentShareUrl: link(id),
    requireLogin: disguised,
  };
}

/**
 * Fake Medal/CDN stub for deterministic job tests. Options control profile pages, held clip pages,
 * URL/refusal outcomes, sizes, and delays—including feed delays that ignore abort for late-response tests.
 */
function fakeMedal({
  profile = { total: 0, disguised: 0 },
  profiles = null,
  holdFrom = Infinity,
  clipUrl = (id) => videoUrl(id),
  pageUrl = (id) => videoUrl(id),
  size = () => 2_048,
  delay = () => 0,
  feedDelay = () => 0,
  sizeDelay = () => 0,
  profileStatus = () => 200,
} = {}) {
  const original = globalThis.fetch;
  const asked = { profile: [], clips: [], pages: [], cdn: [] };
  // With several profiles in one job, each gets its own id and its own feed length. Medal hands out
  // the id from the profile page and then queries by it, so the stub has to remember the pairing.
  const feeds = profiles ?? { clip: profile.total };
  const disguisedOf = profiles ? 0 : profile.disguised;
  const userIds = new Map(Object.keys(feeds).map((name, i) => [`10000${i}`, name]));
  const nameOf = (userId) => userIds.get(userId) ?? "clip";
  const userIdFor = (name) => [...userIds].find(([, n]) => n === name)?.[0] ?? "100000";
  let releaseGate;
  const gate = new Promise((resolve) => (releaseGate = resolve));
  let released = false;
  let inFlight = 0;

  const slow = async (id, wait) => {
    if (!wait) return;
    inFlight += 1;
    await new Promise((resolve) => setTimeout(resolve, wait));
    inFlight -= 1;
  };

  globalThis.fetch = async (href, options = {}) => {
    const target = new URL(href);

    // The CDN's one-byte range request. Matched on the host rather than the path because it's the
    // only thing here that asks for `bytes=0-0`.
    if (target.host === "cdn.medal.tv" && options?.headers?.range) {
      const id = href.match(/mediac\/([^/?#]+)\.mp4/)?.[1] ?? "";
      asked.cdn.push(id);
      await slow(id, sizeDelay(id));
      const bytes = size(id);
      if (!bytes) return new Response("<html>nope</html>", { status: 403 });
      return new Response(new Uint8Array(1), {
        status: 206,
        headers: { "content-range": `bytes 0-0/${bytes}`, "content-length": "1" },
      });
    }

    if (target.pathname.startsWith("/u/")) {
      asked.profile.push(href);
      const status = profileStatus();
      if (status !== 200) return new Response("nope", { status });
      const name = decodeURIComponent(target.pathname.slice(3));
      return new Response(`<html>{"profileId":"${userIdFor(name)}"}</html>`, { status: 200 });
    }
    if (target.pathname === "/api/users") {
      return jsonResponse({ auth: { userId: "999", key: "guest-key" } });
    }

    // A profile's clip feed, one page at a time.
    if (target.pathname === "/api/content" && target.searchParams.has("offset")) {
      const offset = Number(target.searchParams.get("offset"));
      if (offset >= holdFrom && !released) await parked(gate, options?.signal);
      // Deliberately not `parked`: a feed page that ignores the abort signal is a response that was
      // already on the wire when the user cancelled, which is the thing the job has to refuse.
      const feedWait = feedDelay(offset);
      if (feedWait) await new Promise((resolve) => setTimeout(resolve, feedWait));
      const owner = nameOf(target.searchParams.get("userId"));
      const total = feeds[owner] ?? 0;
      const page = [];
      for (let i = offset; i < Math.min(offset + PAGE_SIZE, total); i++) {
        page.push(clipRecord(i, { owner, disguised: i >= total - disguisedOf }));
      }
      return jsonResponse(page);
    }

    // One clip, which is what a pasted link is looked up through.
    const single = target.pathname.match(/^\/api\/content\/([^/]+)$/);
    if (single) {
      const id = decodeURIComponent(single[1]);
      asked.clips.push(id);
      await slow(id, delay(id));
      const url = await clipUrl(id);
      if (!url) return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
      return jsonResponse({
        contentUrl: url,
        contentTitle: `clip ${id}`,
        created: 1_700_000_000,
        poster: { displayName: "exampleuser" },
        category: { categoryName: "game" },
        thumbnailUrl: `https://cdn.medal.tv/thumbs/${id}.jpg`,
      });
    }

    // A clip page: the fallback for a pasted link the API wouldn't answer, and the only way into a
    // disguised clip.
    const page = target.pathname.match(/^\/clips\/([^/]+)$/);
    if (page) {
      const id = decodeURIComponent(page[1]);
      asked.pages.push(id);
      await slow(id, delay(id));
      const url = await pageUrl(id);
      if (url === null) {
        // A 200 whose body dies part way through: the page was paid for and never arrived. That is a
        // different thing from a page that came back and named nothing, and the job must not confuse
        // them — see the three-valued note in src/jobs/add-jobs.js.
        return new Response(
          new ReadableStream({ start: (controller) => controller.error(new Error("body died")) }),
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      const html = `<script type="application/ld+json">${JSON.stringify({
        "@type": "VideoObject",
        name: "lag",
        contentUrl: url,
      })}</script>`;
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }

    return new Response("nope", { status: 404 });
  };

  return {
    asked,
    busy: () => inFlight,
    release: () => {
      released = true;
      releaseGate();
    },
    restore: () => (globalThis.fetch = original),
  };
}

const jsonResponse = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

/**
 * Waits for `gate`, but gives up the moment the caller cancels — which is what a real server does
 * with a parked page request. Without this, a parked stub would sit out a Cancel and the job's own
 * promise would never resolve, so a case about cancelling would be a case about a timeout.
 */
function parked(gate, signal) {
  if (!signal) return gate;
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    gate.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/** Fresh grid, empty registry and empty url cache, so nothing leaks between cases. */
function reset() {
  resetAddJobs();
  queueStore.reset();
  clearUrlCache();
}

/** Waits for a job's own pumps to come home, so a case never hands the next one a job in flight. */
async function settle(job) {
  await job.settled;
  return findJob(job.id);
}

const storedIds = () => queueStore.get().map((card) => clipIdOf(card.link));
const eventsOfType = (snapshot, test) => snapshot.events.filter(test);

test("a pasted clip reaches the grid, and its size is asked about, with no page in the middle", async () => {
  reset();
  const medal = fakeMedal({ size: () => 4_096 });
  try {
    const { job } = startAddJob([link("aaa"), link("bbb")]);
    await settle(job);

    assert.deepEqual(storedIds().sort(), ["aaa", "bbb"], "both clips are on the stored grid");
    assert.ok(
      queueStore.get().every((card) => card.url === videoUrl(clipIdOf(card.link))),
      "each card holds its own video link, so it's savable",
    );
    // The size is the part that used to need a second request from the page. Here the job noticed the
    // clip had a link and went and asked the CDN by itself.
    assert.deepEqual(medal.asked.cdn.sort(), ["aaa", "bbb"], "the CDN was asked about both clips");
    assert.ok(queueStore.get().every((card) => card.size === 4_096 && card.probed), "and the answers landed");

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "finished");
    assert.equal(snap.running, false);
    assert.equal(snap.added, 2);
    assert.equal(snap.failed, 0);
    assert.equal(snap.urlsFailed, 0);
    assert.equal(snap.sizesPending, 0);
    assert.equal(snap.phase, "done");
    // The two back pumps' full widths, so a page can fill a bar during the long resolving and sizing
    // phases rather than sliding an indeterminate one. Both clips were sized, so both totals are 2.
    assert.equal(snap.sizesTotal, 2);
    assert.equal(snap.urlsTotal, 0, "neither clip was disguised, so no clip page was ever owed");
  } finally {
    medal.restore();
  }
});

test("a profile's clips land as its pages arrive, not only when the read is over", async () => {
  reset();
  // Two pages, the second parked: the first must already be on the grid while the read is stuck.
  const medal = fakeMedal({ profile: { total: 90 }, holdFrom: PAGE_SIZE });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to reach the grid");

    assert.equal(snapshotPayload(job).running, true, "and the job still says it's working");
    assert.equal(snapshotPayload(job).phase, "reading");

    medal.release();
    await settle(job);

    assert.equal(queueStore.get().length, 90);
    assert.equal(snapshotPayload(findJob(job.id)).added, 90);
    // Every clip of a profile is sized by the same job that read it. This is the hand-off the page
    // used to arrange, and the one a reload used to lose.
    assert.equal(medal.asked.cdn.length, 90, "the CDN was asked about every clip the profile yielded");
  } finally {
    medal.restore();
  }
});

test("a job waiting on its last size probes still says it is sizing, not reading", async () => {
  // `phase` is the page's only clue about what a fetch is doing, and it drives both the sentence and
  // the bar. Every cursor catches up with its queue the moment the last probe is *handed* to a worker,
  // which is long before the answer lands — so a phase derived from the cursors alone drops back to
  // "reading" for the whole tail of the job. On the page that reads as the bar collapsing from a
  // filled "Checking file sizes… 32 of 40" back to a sliding "Reading Medal links… 40 clips so far",
  // and for a sweep (which has no profiles at all) it is the only phase the job ever reports.
  reset();
  const medal = fakeMedal({ profile: { total: 4 }, sizeDelay: () => 250 });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => medal.asked.cdn.length === 4, "every clip's size to be asked about");

    const snap = snapshotPayload(job);
    assert.equal(snap.running, true, "the four probes are still out");
    assert.equal(snap.sizesPending, 0, "every queued probe has been dispatched, so the cursor has caught up");
    assert.equal(snap.sizesTotal, 4);
    assert.equal(snap.phase, "sizing", "and the job is waiting on those probes, not on Medal's pages");

    await settle(job);
    assert.equal(snapshotPayload(findJob(job.id)).phase, "done");
  } finally {
    medal.restore();
  }
});

test("a queue with URLs does not paint sizing progress on refresh", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 1 }, sizeDelay: () => 250 });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => medal.asked.cdn.length === 1, "the size probe to start");
    const state = bootState();
    assert.equal(state.addPhase, "sizing", "the probe is still running, so cancellation remains available");
    assert.equal(state.status, "", "a ready queue must not show a stale sizing message");
    assert.equal(state.progress, null, "the refresh must not paint a sizing bar");
  } finally {
    medal.restore();
    reset();
  }
});

test("a disguised clip's link is paid for by the job, then its size", async () => {
  reset();
  // The last 2 of 3 clips come back without a usable url, which is what Medal does to a clip it
  // pretends is private.
  const medal = fakeMedal({ profile: { total: 3, disguised: 2 } });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    assert.equal(queueStore.get().length, 3);
    assert.deepEqual(medal.asked.pages.sort(), ["clip-1", "clip-2"], "the two disguised clips each cost a page");
    assert.equal(medal.asked.cdn.length, 3, "and all three were sized once they had a link");
    assert.ok(queueStore.get().every((card) => card.url === videoUrl(clipIdOf(card.link))));

    const urls = eventsOfType(snapshotPayload(findJob(job.id)), (event) => "url" in event);
    assert.equal(urls.length, 2, "the two answers a page has to paint are reported");
  } finally {
    medal.restore();
  }
});

test("a profile's clips end up in the order the finished read reports, not the order they arrived", async () => {
  reset();
  // Two pages, so the clips arrive in feed order while their dates say otherwise.
  const medal = fakeMedal({ profile: { total: 120 } });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    const queued = queueStore.get().map((card) => card.date);
    const sorted = [...queued].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    assert.deepEqual(queued, sorted, "newest first, which is the order a queue is meant to read");

    // The finished event carries the same order, as clip keys, so a page can lay its own copy of the
    // grid over the same slots instead of jumping to the server's order on its next re-read.
    const done = snapshotPayload(job).events.find((event) => typeof event.count === "number");
    assert.ok(Array.isArray(done.order), "the finished profile event carries the order");
    assert.equal(done.order.length, 120);
    assert.equal(done.order[0], "clip:clip-0", "in the order the read reported, not the order they arrived");
  } finally {
    medal.restore();
  }
});

test("a paste keeps the order it was pasted in, even when Medal answers out of order", async () => {
  reset();
  // The first link is the slow one, so the two behind it are answered first.
  const medal = fakeMedal({ delay: (id) => (id === "aaa" ? 40 : 0) });
  try {
    const { job } = startAddJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    assert.deepEqual(storedIds(), ["aaa", "bbb", "ccc"], "the grid reads in paste order, not in answer order");
  } finally {
    medal.restore();
  }
});

test("two profiles each get one block, the last one listed on top", async () => {
  reset();
  // Both feeds are bigger than a page, so both are re-ordered once their read finishes. That's the
  // case that used to interleave: the reorder lifts a profile's newest clip to the top of its run, and
  // if the job's cursor stays on that card the next profile anchors *inside* the block above it.
  const medal = fakeMedal({ profiles: { alice: 70, bob: 70 } });
  try {
    const { job } = startAddJob(["https://medal.tv/u/alice", "https://medal.tv/u/bob"]);
    await settle(job);

    const owners = queueStore.get().map((card) => card.link.match(/clips\/([a-z]+)-/)?.[1] ?? "");
    assert.equal(owners.length, 140, "both profiles landed in full");
    const blocks = owners.filter((owner, i) => owner !== owners[i - 1]);
    // `bob` was the lower line of the paste, so he's read first and his block is the one on page 1.
    assert.deepEqual(blocks, ["bob", "alice"], "one block each, the last one listed at the top");
    assert.equal(owners.filter((owner) => owner === "alice").length, 70);
    assert.equal(owners.filter((owner) => owner === "bob").length, 70);

    // Each finished read reorders only its own cards, so the two `order` arrays must not overlap — a
    // page replays them in the same order and would move the other profile's tiles if they did.
    const orders = snapshotPayload(job)
      .events.filter((event) => Array.isArray(event.order))
      .map((event) => new Set(event.order));
    assert.equal(orders.length, 2, "both reads reported an order");
    assert.equal(orders[0].size, 70);
    assert.equal(orders[1].size, 70);
    assert.equal([...orders[0]].filter((key) => orders[1].has(key)).length, 0, "the two sets are disjoint");
  } finally {
    medal.restore();
  }
});

test("a link that arrives while a job runs joins it rather than starting a second one", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 120 }, holdFrom: PAGE_SIZE, delay: () => 5 });
  try {
    const first = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");

    const second = startAddJob([link("zzz"), PROFILE]);
    assert.equal(second.ok, true);
    assert.equal(second.joined, true, "the second caller is told it joined, not that it started something");
    assert.equal(second.job.id, first.job.id, "and it's the same job");
    assert.equal(second.added, 1, "the profile it repeated isn't counted as new work");
    assert.equal(activeAddJobCount(), 1, "one job, not two");

    medal.release();
    await settle(first.job);

    assert.equal(queueStore.get().length, 121, "the joined clip is there beside the profile's");
    assert.ok(storedIds().includes("zzz"));
  } finally {
    medal.restore();
  }
});

test("a link that arrives after a job has closed starts a fresh job rather than vanishing", async () => {
  reset();
  const medal = fakeMedal();
  try {
    const first = startAddJob([link("aaa")]);
    await settle(first.job);
    assert.equal(snapshotPayload(findJob(first.job.id)).state, "finished");

    const second = startAddJob([link("bbb")]);
    assert.equal(second.ok, true);
    assert.equal(second.joined, false, "a finished job can't be joined — nothing is reading its queues");
    assert.notEqual(second.job.id, first.job.id);
    await settle(second.job);

    assert.deepEqual(storedIds().sort(), ["aaa", "bbb"], "and the late link was worked on, not dropped");
  } finally {
    medal.restore();
  }
});

test("a refused clip is counted, reported, and doesn't hold up the clips behind it", async () => {
  reset();
  const medal = fakeMedal({ clipUrl: (id) => (id === "bbb" ? "" : videoUrl(id)), pageUrl: () => "" });
  try {
    const { job } = startAddJob([link("aaa"), link("bbb"), link("ccc")]);
    await settle(job);

    assert.deepEqual(storedIds().sort(), ["aaa", "ccc"], "the refusal didn't take its neighbours with it");
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.failed, 1);
    assert.equal(snap.added, 2);
    const failed = eventsOfType(snap, (event) => event.failed);
    assert.deepEqual(failed.map((event) => clipIdOf(event.link)), ["bbb"], "and a page is told which one");
    assert.equal(medal.asked.cdn.length, 2, "a clip with no link is never sent to the CDN");
  } finally {
    medal.restore();
  }
});

test("a clip page that never answers is not recorded as a refusal", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 2, disguised: 2 }, pageUrl: () => null });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.urlsFailed, 0, "nobody answering says nothing about the clip");
    const answers = eventsOfType(snap, (event) => "url" in event);
    assert.deepEqual(answers.map((event) => event.url), [null, null]);
    assert.ok(
      queueStore.get().every((card) => !card.linkFailed),
      "so no card is marked unavailable — a card that is would be skipped for a day",
    );
  } finally {
    medal.restore();
  }
});

test("an exhausted clip-page rate limit remains retryable instead of becoming a refusal", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 1, disguised: 1 } });
  const through = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (/^https:\/\/medal\.tv\/clips\//.test(String(url))) {
      return new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } });
    }
    return through(url, options);
  };
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    const card = queueStore.get()[0];
    assert.equal(card.linkFailed, false, "a temporary HTTP failure must not suppress the next lookup");
    assert.equal(snapshotPayload(findJob(job.id)).urlsFailed, 0);
    const answer = eventsOfType(snapshotPayload(findJob(job.id)), (event) => "url" in event && event.link === link("clip-0"))[0];
    assert.equal(answer?.url, null, "the caller receives an unanswered lookup, not a refusal");
  } finally {
    medal.restore();
  }
});

test("a clip Medal refused is marked, and asking again pays for the page a second time", async () => {
  reset();
  let refuse = true;
  const medal = fakeMedal({
    profile: { total: 2, disguised: 2 },
    pageUrl: (id) => (refuse && id === "clip-1" ? "" : videoUrl(id)),
  });
  try {
    const first = startAddJob([PROFILE]);
    await settle(first.job);

    const card = queueStore.get().find((c) => clipIdOf(c.link) === "clip-1");
    assert.equal(card.linkFailed, true, "the refusal is on the card");
    assert.ok(card.linkFailedAt, "with the moment it happened, so a day from now it's owed another try");
    assert.equal(snapshotPayload(findJob(first.job.id)).urlsFailed, 1);

    // The user presses "ask again". Without `force` the job would read the stored refusal and skip
    // the clip, which is the right automatic answer and the wrong one when asked for by hand.
    refuse = false;
    const again = startAddJob([link("clip-1")], { force: true });
    assert.equal(again.ok, true);
    await settle(again.job);

    assert.equal(card.url, videoUrl("clip-1"), "and the clip has a link now");
    assert.equal(card.linkFailed, false, "with the refusal cleared");
  } finally {
    medal.restore();
  }
});

test("a forced re-ask joins a running job with a source-aware target", async () => {
  reset();
  const first = link("first");
  const second = link("second");
  queueStore.addClips([
    { link: first, title: "first", linkFailed: true, linkFailedAt: new Date().toISOString() },
    { link: second, title: "second" },
  ]);

  const originalFetch = globalThis.fetch;
  let releaseSecond = () => {};
  const gate = new Promise((resolve) => { releaseSecond = resolve; });
  let markSecondStarted = () => {};
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve; });
  let firstJob;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes("/clips/second")) {
      markSecondStarted();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
        gate.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      return new Response(
        `<script type="application/ld+json">${JSON.stringify({ contentUrl: videoUrl("second") })}</script>`,
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    firstJob = startAddJob([first, second]);
    assert.equal(firstJob.ok, true);
    await secondStarted;

    const forced = startAddJob([first], { force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.joined, true);
    assert.equal(forced.added, 1, "the forced target must be queued despite the existing source key");
  } finally {
    if (firstJob?.ok) {
      cancelAddJob(firstJob.job.id);
      releaseSecond();
      await firstJob.job.settled;
    }
    releaseSecond();
    globalThis.fetch = originalFetch;
    reset();
  }
});

test("a clip already on the grid is not scraped again, but is still owed its link", async () => {
  reset();
  // The grid holds a disguised clip from an earlier read: no url, and not refused.
  queueStore.addClips([{ link: link("aaa"), title: "already here", url: "", needsUrl: true }]);
  const medal = fakeMedal();
  try {
    const { job } = startAddJob([link("aaa")]);
    await settle(job);

    assert.deepEqual(medal.asked.clips, [], "the clip was not scraped a second time");
    assert.deepEqual(medal.asked.pages, ["aaa"], "but it was sent to the page walk, which is what it owes");
    assert.equal(queueStore.get().length, 1, "and it's still one card, not two");
    assert.equal(queueStore.get()[0].url, videoUrl("aaa"));
  } finally {
    medal.restore();
  }
});

test("a clip on the grid with a link but no size is measured when asked about again", async () => {
  reset();
  // The card a job that ran out of time leaves behind: it has a url, and it was never measured.
  queueStore.addClips([{ link: link("aaa"), title: "already here", url: videoUrl("aaa") }]);
  const medal = fakeMedal({ size: () => 8_192 });
  try {
    const { job } = startAddJob([link("aaa")]);
    await settle(job);

    assert.deepEqual(medal.asked.clips, [], "the clip was not scraped a second time");
    assert.deepEqual(medal.asked.pages, [], "and it wasn't sent to the page walk — it already has a link");
    assert.deepEqual(medal.asked.cdn, ["aaa"], "but the CDN was asked for the size it never got");
    assert.equal(queueStore.get()[0].size, 8_192);
    assert.equal(queueStore.get()[0].probed, true);
  } finally {
    medal.restore();
  }
});

test("a clip on the grid that already has a size is left completely alone", async () => {
  reset();
  queueStore.addClips([{ link: link("aaa"), title: "already here", url: videoUrl("aaa"), size: 123, probed: true }]);
  const medal = fakeMedal();
  try {
    // Nothing to do, and the job says so rather than starting one that answers nothing.
    const refused = startAddJob([link("aaa")]);
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "nothing-new", "it's a finished clip, not a bad link");
    assert.equal(activeAddJobCount(), 0);

    assert.deepEqual(medal.asked.clips, []);
    assert.deepEqual(medal.asked.pages, []);
    assert.deepEqual(medal.asked.cdn, [], "a measured clip is not measured again");
    assert.equal(queueStore.get()[0].size, 123);
  } finally {
    medal.restore();
  }
});

test("cancelling stops the work and keeps what has already landed", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 180 }, holdFrom: PAGE_SIZE, delay: () => 5 });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");

    const cancelled = cancelAddJob(job.id);
    assert.equal(cancelled.id, job.id);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "cancelled");
    assert.equal(snap.running, false);
    // "Stop buying more" is what a Cancel means. The clips that had already arrived are on the grid
    // the user is looking at, and throwing them away would be a Cancel that deleted things.
    assert.equal(queueStore.get().length, PAGE_SIZE, "the clips already read are still on the grid");
    assert.equal(snap.added, PAGE_SIZE, "and the snapshot still counts them");
    medal.release();
  } finally {
    medal.restore();
  }
});

test("cancelling a paste stops the lookups already in flight", async () => {
  reset();
  // Every clip lookup is slow and none of them is watching the abort signal, so all of them answer
  // *after* the Cancel. That's the case: the work is paid for, and the answer is already on the wire.
  const medal = fakeMedal({ delay: () => 60 });
  try {
    const links = Array.from({ length: 30 }, (_, i) => link(`paste-${i}`));
    const { job } = startAddJob(links);
    await waitFor(() => medal.asked.clips.length >= 20, "the lookups to be in flight");
    assert.equal(queueStore.get().length, 0, "nothing has landed yet");

    cancelAddJob(job.id);
    await settle(job);
    // Longer than the slowest stub response, so a late answer has certainly arrived by now.
    await new Promise((resolve) => setTimeout(resolve, 300));

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "cancelled");
    assert.equal(queueStore.get().length, 0, "a lookup that answered after the Cancel wrote nothing");
    assert.equal(snap.added, 0, "and the snapshot doesn't count clips that never landed");
    assert.deepEqual(snap.events, [], "and no tab polling this job is handed them");
  } finally {
    medal.restore();
  }
});

test("cancelling a paste stops the size probes already in flight", async () => {
  reset();
  // The clip lookup is quick so the card lands and its probe starts; the probe itself is slow, so it
  // is still with the CDN when the Cancel lands. A CDN that answers afterwards is a real number, and
  // writing it down would both settle the clip and tell every polling tab about it.
  const medal = fakeMedal({ delay: () => 0, sizeDelay: () => 120 });
  try {
    const { job } = startAddJob([link("probe-1"), link("probe-2")]);
    await waitFor(() => medal.asked.cdn.length === 2, "both probes to be in flight");

    cancelAddJob(job.id);
    await settle(job);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "cancelled");
    assert.ok(
      queueStore.get().every((card) => !card.probed),
      "a probe that answered after the Cancel recorded no size",
    );
    assert.deepEqual(
      eventsOfType(snap, (event) => event.size !== undefined),
      [],
      "and no tab polling this job is told about a late size",
    );
  } finally {
    medal.restore();
  }
});

test("cancelling a profile read stops the lookups already in flight", async () => {
  reset();
  // Every clip the profile yields is disguised, so the first page that lands hands the url pump a
  // batch of clip-page lookups. Those are slow, so they are still in flight when the Cancel lands.
  // (They are aborted on the Cancel now, but the fake answers anyway — which is the useful half of
  // this test: a late answer must still not reach the grid. See the abort test at the end of the file.)
  // The second feed page is parked instead, so it dies with the walk and can't muddy the count.
  const medal = fakeMedal({ profile: { total: 120, disguised: 120 }, holdFrom: PAGE_SIZE, delay: () => 120 });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");
    // Twelve lookups is the pump's width, so this says they're in flight rather than queued.
    await waitFor(() => medal.asked.pages.length >= 10, "the lookups to be in flight");

    cancelAddJob(job.id);
    await settle(job);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "cancelled");
    // The clips that had already arrived are the user's; the ones that landed late are not.
    assert.equal(queueStore.get().length, PAGE_SIZE, "only the page that landed first is on the grid");
    assert.equal(snap.added, PAGE_SIZE, "and the count matches the grid rather than the whole read");
    assert.ok(
      queueStore.get().every((card) => !card.url),
      "a lookup that answered after the Cancel stamped no url into the grid",
    );
    assert.deepEqual(
      eventsOfType(snap, (event) => event.url !== undefined),
      [],
      "and no tab polling this job is told about a late url",
    );
  } finally {
    medal.restore();
  }
});

test("clearing the queue discards the job's clips, even for a tab that's still polling", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 180 }, holdFrom: PAGE_SIZE });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");

    // "Clear queue": the grid is emptied and every job writing into it is stopped.
    queueStore.clearQueue();
    assert.equal(cancelRunningJobs(), 1);
    medal.release();
    await settle(job);

    // The snapshot is what a tab that never saw the clear draws its grid from. If it still carried
    // the clips, any tab still polling — the one that started the read, or one that only joined it —
    // would put clips the user just deleted back on the page.
    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "cancelled");
    assert.deepEqual(snap.events, [], "no card for any clip the job had read");
    assert.equal(snap.added, 0, "and no count claiming it added something");
    assert.equal(queueStore.get().length, 0, "and nothing crept back into the grid");
  } finally {
    medal.restore();
  }
});

test("a job whose clips were cleared doesn't put them back when a page is still in flight", async () => {
  reset();
  // The second page is parked *behind* the clear, so it lands after the grid has been emptied.
  const medal = fakeMedal({ profile: { total: 120 }, holdFrom: PAGE_SIZE });
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");

    queueStore.clearQueue();
    cancelRunningJobs();
    medal.release();
    await settle(job);

    assert.equal(queueStore.get().length, 0, "the page that arrived late wrote nothing into the empty grid");
  } finally {
    medal.restore();
  }
});

test("a job ends when its work runs out, and only then", async () => {
  reset();
  // A profile whose clips all need a page: the job must not close when the *read* finishes, because
  // the page walk and the size pass have only just been handed their work.
  const medal = fakeMedal({ profile: { total: 3, disguised: 3 }, delay: (id) => (id.startsWith("clip-") ? 20 : 0) });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    assert.equal(snapshotPayload(findJob(job.id)).state, "finished");
    assert.equal(activeAddJobCount(), 0, "no pump is left parked on a queue that will never grow");
    assert.equal(queueStore.get().length, 3);
    assert.equal(medal.asked.pages.length, 3);
    assert.equal(medal.asked.cdn.length, 3);
  } finally {
    medal.restore();
  }
});

test("a profile that can't be read says so, rather than looking like a quiet profile", async () => {
  reset();
  // 500 is in Medal's retry set, so this costs the walk its retries and then reports the failure —
  // which is the honest answer, and the point of the case is what the *job* says afterwards.
  const medal = fakeMedal({ profileStatus: () => 404 });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    const failure = eventsOfType(snap, (event) => event.error);
    assert.equal(failure.length, 1, "the failure is reported");
    assert.equal(failure[0].name, "exampleuser", "with the handle the user typed, so they know which one");
    assert.equal(snap.failed, 1);
    assert.equal(snap.added, 0);
    assert.equal(snap.state, "finished", "a profile that couldn't be read isn't the job itself failing");
  } finally {
    medal.restore();
  }
});

test("a profile with nothing public on it is an answer, not a failure", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 0 } });
  try {
    const { job } = startAddJob([PROFILE]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "finished");
    assert.equal(snap.failed, 0, "a quiet profile is not a failure");
    const note = eventsOfType(snap, (event) => "count" in event);
    assert.equal(note.length, 1);
    assert.equal(note[0].count, 0);
    assert.equal(note[0].note, "no public clips");
  } finally {
    medal.restore();
  }
});

test("a second poll is only sent what it hasn't seen", async () => {
  reset();
  const medal = fakeMedal({ size: () => 1_024 });
  try {
    const { job } = startAddJob([link("aaa"), link("bbb")]);
    await settle(job);

    const first = snapshotPayload(job, 0);
    assert.ok(first.events.length >= 4, "a card and a size for each clip");
    const second = snapshotPayload(job, first.events.length);
    assert.deepEqual(second.events, [], "nothing new since the first poll");
    assert.equal(second.added, 2, "while the totals still describe the whole job");

    // A page that reloaded sends no `seen` and is handed the whole log — that's what lets a tab that
    // closed halfway still draw everything the job found while it was gone.
    assert.equal(snapshotPayload(job).events.length, first.events.length);
  } finally {
    medal.restore();
  }
});

test("a job asked for nothing at all is refused rather than started", async () => {
  reset();
  const medal = fakeMedal();
  try {
    assert.equal(startAddJob([]).ok, false);
    assert.equal(startAddJob(["   "]).ok, false);
    assert.equal(startAddJob(["", "  ", ""]).ok, false, "every entry blank");
    assert.equal(activeAddJobCount(), 0, "and no job was left running to poll forever");
  } finally {
    medal.restore();
  }
});

test("a paste of links that aren't Medal's is refused rather than started", async () => {
  reset();
  const medal = fakeMedal();
  try {
    // `clipKey` gives every non-empty string a key (that's what lets links with no clip id dedup
    // against themselves), so it can't be the test for "is this worth asking about". Counting on it
    // turned someone else's site into a clip and answered 202 for a paste of nothing but typos.
    for (const links of [["http://169.254.169.254/latest", "https://evil.com/u/x"], ["https://cdn.medal.tv/v.mp4"], ["not a link"]]) {
      const result = startAddJob(links);
      assert.equal(result.ok, false, `${links.join(", ")} was accepted`);
      assert.equal(result.reason, "empty", "and refused as nothing-to-fetch, not as nothing-new");
    }
    assert.equal(activeAddJobCount(), 0, "and no job was left running");
    assert.equal(medal.asked.profile.length + medal.asked.clips.length, 0, "and nothing was asked of Medal");
  } finally {
    medal.restore();
  }
});

test("a paste mixing Medal links with someone else's queues only the Medal ones", async () => {
  reset();
  const medal = fakeMedal();
  try {
    const { job } = startAddJob([link("aaa"), "https://evil.com/clips/zzz", "https://evil.com/u/x"]);
    await settle(job);

    assert.deepEqual(storedIds(), ["aaa"], "the evil clip never reached the grid");
    assert.equal(job.clips.length, 1, "and it was never queued for a lookup");
    assert.equal(snapshotPayload(findJob(job.id)).failed, 0, "so it isn't counted as a clip Medal refused");
  } finally {
    medal.restore();
  }
});

test("a Medal link pasted without a scheme or with an uppercase host still counts", async () => {
  reset();
  const medal = fakeMedal();
  try {
    // Both spellings name a real clip, and both are things people paste. They're routed as clips, so
    // what matters here is that they were counted as Medal links at all.
    for (const raw of ["medal.tv/clips/abc", "https://MEDAL.TV/clips/abc", "https://MEDAL.TV/u/ExampleUser"]) {
      reset();
      const result = startAddJob([raw]);
      assert.equal(result.ok, true, `${raw} was refused as not a Medal link`);
      await settle(result.job);
    }
  } finally {
    medal.restore();
  }
});

test("a Medal page that isn't a clip is reported as a failure, not swallowed", async () => {
  reset();
  const medal = fakeMedal();
  try {
    // The page's own parser sorts the obvious cases out before it ever asks; this is the one that
    // gets through — a real Medal path that names no clip. It's an answer about a clip the server
    // couldn't read, which is a countable failure rather than silence.
    const { job } = startAddJob(["https://medal.tv/games"]);
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "finished");
    assert.equal(snap.added, 0);
    assert.equal(snap.failed, 1);
    assert.equal(queueStore.get().length, 0);
  } finally {
    medal.restore();
  }
});

test("a cancelled job's in-flight size probe is not recorded as a settled answer", async () => {
  reset();
  const medal = fakeMedal({ size: () => 0, delay: () => 30 });
  try {
    const { job } = startAddJob([link("aaa")]);
    await waitFor(() => medal.asked.cdn.length === 1, "the CDN to be asked");
    cancelAddJob(job.id);
    await settle(job);

    // A probe this job cancelled answers 0, and writing that down would settle the clip for good:
    // the next pass would skip it and it would never be measured.
    assert.equal(queueStore.get()[0].probed, false, "the card is still owed a size");
  } finally {
    medal.restore();
  }
});

/** Polls `check` until it's true, so a case asserts on a state rather than on a sleep. */
async function waitFor(check, what, limit = 400) {
  for (let i = 0; i < limit; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a sweep finishes what the stored grid still owes, without the page naming it", async () => {
  reset();
  // A grid left behind by an earlier job: one clip with a link that was never measured, and one
  // disguised clip with no link at all. This is the state a reload or a sibling tab finds, and the
  // page can't ask about it without sending a copy of the grid — which is what the sweep is for.
  queueStore.addClips([
    { link: link("sized-never"), url: videoUrl("sized-never"), title: "t", date: null },
    { link: link("no-link"), url: "", title: "t", date: null },
  ]);
  const medal = fakeMedal({ size: () => 8_192 });
  try {
    const { job } = startAddJob([], { sweep: true });
    await settle(job);

    assert.deepEqual(medal.asked.cdn.sort(), ["no-link", "sized-never"], "both clips end up sized — the unmeasured one directly, the disguised one once its page unlocked a link");
    assert.deepEqual(medal.asked.pages.sort(), ["no-link"], "and only the disguised clip's page was paid for");
    const byId = Object.fromEntries(queueStore.get().map((card) => [clipIdOf(card.link), card]));
    assert.equal(byId["sized-never"].size, 8_192);
    assert.equal(byId["sized-never"].probed, true);
    assert.equal(byId["no-link"].url, videoUrl("no-link"), "the unlocked link was stamped");
  } finally {
    medal.restore();
  }
});

test("a sweep leaves a clip refused inside the wait alone", async () => {
  reset();
  // A clip Medal refused an hour ago. The retry rule (shared/link-retry.js) says a clip page isn't
  // worth another clip page yet, and the sweep has to apply that rule rather than re-paying for every
  // refusal the grid has ever been given.
  const at = new Date(Date.now() - 60 * 60_000).toISOString();
  queueStore.addClips([{ link: link("refused"), url: "", linkFailed: true, linkFailedAt: at, title: "t", date: null }]);
  const medal = fakeMedal();
  try {
    const { ok, reason } = startAddJob([], { sweep: true });
    assert.equal(ok, false);
    assert.equal(reason, "nothing-new", "a grid with nothing owed is an ordinary nothing-to-do");
    assert.equal(medal.asked.pages.length, 0, "and no clip page was spent");
  } finally {
    medal.restore();
  }
});

test("a sweep joins the job that's already running rather than starting a second", async () => {
  reset();
  // A profile read is mid-flight, and a page arrives asking the server to finish the grid. The sweep
  // goes onto the running job's queues; a second job would double the traffic and the two would fight
  // over the same clips.
  const medal = fakeMedal({ profile: { total: 90 }, holdFrom: PAGE_SIZE });
  try {
    const first = startAddJob([PROFILE]);
    await waitFor(() => queueStore.get().length === PAGE_SIZE, "the first page to land");

    const joined = startAddJob([], { sweep: true });
    assert.equal(joined.joined, true);
    assert.equal(joined.job.id, first.job.id, "the same job");
    assert.equal(activeAddJobCount(), 1, "and still only one job");

    medal.release();
    await settle(first.job);
    assert.equal(activeAddJobCount(), 0);
  } finally {
    medal.restore();
  }
});

test("a running job is the one a poll finds when it names no id", async () => {
  reset();
  const medal = fakeMedal({ profile: { total: 120 }, holdFrom: PAGE_SIZE });
  try {
    const { job } = startAddJob([PROFILE]);
    assert.equal(runningJob().id, job.id);
    medal.release();
    await settle(job);
    assert.equal(runningJob(), null, "and once it's over, nothing is running");
  } finally {
    medal.restore();
  }
});

// The two ways a pump can end that nothing else in this file reaches, moved here from the shared
// worker loop that used to own them. Both are about the *pumps*, not about Medal: the grid is seeded
// directly and the sweep is what hands the pumps their work.

test("a walk stops at its link limit, counting items started rather than the queue's length", async () => {
  reset();
  // Past the cap, so the walk has to stop *at* it. Every card is url-less, which is what makes the
  // url pump the one that runs into the bound.
  queueStore.addClips(Array.from({ length: MAX_LINKS_PER_JOB + 5 }, (_, i) => ({ link: link(`over${i}`), title: `clip ${i}` })));
  const medal = fakeMedal({ pageUrl: () => "" });
  try {
    const { job } = startAddJob([], { sweep: true });
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.stopped, "count", "the job says which limit ended it, not just that it ended");
    assert.equal(snap.state, "finished", "a job that stopped at a limit is not a failed job");
    assert.equal(medal.asked.pages.length, MAX_LINKS_PER_JOB, "it paid for exactly the cap and no further");
    assert.ok(snap.urlsPending > 0, "the clips past the cap are still owed, and say so");
  } finally {
    medal.restore();
  }
});

test("a late answer cannot write after the job hits its link limit", async () => {
  reset();
  queueStore.addClips(Array.from({ length: MAX_LINKS_PER_JOB + 5 }, (_, i) => ({ link: link(`over${i}`), title: `clip ${i}` })));
  const medal = fakeMedal({
    pageUrl: (id) => videoUrl(id),
    delay: (id) => (id === "over0" ? 100 : 0),
  });
  try {
    const { job } = startAddJob([], { sweep: true });
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.stopped, "count");
    const late = queueStore.get().find((card) => clipIdOf(card.link) === "over0");
    assert.equal(late.url, "", "the answer that arrived after the limit wrote nothing");
    assert.ok(!snap.events.some((event) => event.link === link("over0") && "url" in event));
  } finally {
    medal.restore();
  }
});

test("a profile answer cannot write after the job hits its link limit", async () => {
  reset();
  queueStore.addClips(Array.from({ length: MAX_LINKS_PER_JOB + 5 }, (_, i) => ({ link: link(`over${i}`), title: `clip ${i}` })));
  const medal = fakeMedal({ profile: { total: 2 }, feedDelay: () => 100, pageUrl: (id) => videoUrl(id) });
  try {
    const { job } = startAddJob([PROFILE], { sweep: true });
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.stopped, "count");
    assert.equal(queueStore.get().length, MAX_LINKS_PER_JOB + 5, "the late profile added no cards");
    assert.ok(!snap.events.some((event) => event.name === "exampleuser"), "the late profile reported no result");
  } finally {
    medal.restore();
  }
});

test("a worker that throws ends the job as a failure, not the process", async () => {
  reset();
  queueStore.addClips(Array.from({ length: 5 }, (_, i) => ({ link: link(`boom${i}`), title: `clip ${i}` })));
  const medal = fakeMedal({ pageUrl: () => "" });
  // The store write every url answer goes through. Throwing once is the cheapest way to have a real
  // worker throw, and it's the honest case: a bug in the store is exactly what this has to survive.
  const real = queueStore.stampLinkFailed;
  let calls = 0;
  try {
    queueStore.stampLinkFailed = (link_, at) => {
      calls += 1;
      if (calls === 1) throw new Error("store exploded");
      return real(link_, at);
    };
    const { job } = startAddJob([], { sweep: true });
    await settle(job);

    const snap = snapshotPayload(findJob(job.id));
    assert.equal(snap.state, "failed", "the job is reported as failed");
    assert.equal(snap.error, "store exploded", "with the reason, so a page can say something true");
    assert.equal(snap.running, false, "and nothing is left parked on a queue nobody will read");
  } finally {
    queueStore.stampLinkFailed = real;
    medal.restore();
  }
});

test("a link pasted while a failed job is winding down starts a new job rather than being promised", async () => {
  reset();
  queueStore.addClips(Array.from({ length: 5 }, (_, i) => ({ link: link(`boom${i}`), title: `clip ${i}` })));
  // Every worker stays in flight for a beat, so the job sits in the gap between "a worker threw and
  // the loops are leaving" and "the last in-flight worker landed" — which is where `settle` would
  // otherwise still report the job as open to joins.
  const medal = fakeMedal({ pageUrl: () => "", delay: (id) => (id === "boom0" ? 0 : 80) });
  const real = queueStore.stampLinkFailed;
  let calls = 0;
  try {
    queueStore.stampLinkFailed = (link_, at) => {
      calls += 1;
      if (calls === 1) throw new Error("store exploded");
      return real(link_, at);
    };
    const { job } = startAddJob([], { sweep: true });
    await waitFor(() => job.error === "store exploded", "the worker's throw to land");

    assert.equal(job.closed, true, "a job whose pumps are leaving is closed to joins");
    // The window this is about: workers are still in flight and the job is still nominally running,
    // so a join guard that waits for `settle` to set `closed` would take the paste — and the loops
    // that would have read it have already left.
    assert.ok(job.active > 0, "workers are still in flight");
    assert.equal(job.state, "running", "and the job is still nominally running");

    const late = startAddJob([link("late")]);
    assert.equal(late.ok, true);
    assert.equal(late.joined, false, "a winding-down job must not answer a join for links it will never read");
    assert.notEqual(late.job.id, job.id, "and the link has to land in a job that will work it");
    assert.equal(runningJob().id, late.job.id, "a bare poll must find the new job, not the winding-down one");

    const joined = startAddJob([link("another")]);
    assert.equal(joined.joined, true, "a later link joins the new job rather than starting another");
    assert.equal(joined.job.id, late.job.id);

    await settle(job);
    await settle(late.job);
    assert.ok(
      queueStore.get().some((card) => clipIdOf(card.link) === "late"),
      "the pasted clip reached the grid",
    );
    assert.ok(
      queueStore.get().every((card) => !card.linkFailed),
      "answers from the failed job's other workers wrote nothing",
    );
  } finally {
    queueStore.stampLinkFailed = real;
    medal.restore();
  }
});

test("an off-host force link cannot clear a Medal card's refusal", () => {
  reset();
  queueStore.addClips([{ link: link("abc"), url: "", linkFailed: true, linkFailedAt: "2026-01-01T00:00:00.000Z" }]);
  const result = startAddJob(["https://evil.example/clips/abc"], { force: true });
  assert.equal(result.ok, false);
  assert.equal(queueStore.get()[0].linkFailed, true, "an invalid host is not a valid retry request");
  assert.equal(queueStore.get()[0].linkFailedAt, "2026-01-01T00:00:00.000Z");
});

test("a pure sweep does not restart a cancelled job", () => {
  reset();
  queueStore.addClips([{ link: "https://medal.tv/clips/abc", title: "clip", url: "", selected: true }]);
  const previous = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});
  try {
    const first = startAddJob([], { sweep: true });
    assert.equal(first.ok, true);
    cancelAddJob(first.job.id);

    const swept = startAddJob([], { sweep: true });
    assert.equal(swept.ok, false);
    assert.equal(swept.reason, "nothing-new");
    assert.equal(runningJob(), null);
  } finally {
    globalThis.fetch = previous;
  }
});

test("an old clip-page refusal cannot mark a freshly requeued card", async () => {
  reset();
  queueStore.addClips([{ link: link("abc"), url: "" }]);
  const medal = fakeMedal({ clipUrl: () => "", pageUrl: () => "", delay: (id) => (id === "abc" ? 100 : 0) });
  try {
    const { job } = startAddJob([link("abc")]);
    await waitFor(() => medal.asked.pages.includes("abc"), "the old clip-page lookup to start");
    queueStore.removeClips([link("abc")], []);
    queueStore.addClips([{ link: link("abc"), url: "" }]);
    await settle(job);
    const fresh = queueStore.get()[0];
    assert.equal(fresh.linkFailed, false, "the old response must not mark the new generation");
    assert.equal(fresh.url, "");
  } finally {
    medal.restore();
  }
});

test("an old size probe cannot mark a freshly requeued card", async () => {
  reset();
  const oldUrl = videoUrl("abc");
  const newUrl = videoUrl("new");
  queueStore.addClips([{ link: link("abc"), url: oldUrl }]);
  const medal = fakeMedal({
    size: (id) => (id === "new" ? 456 : 123),
    sizeDelay: (id) => (id === "abc" ? 100 : 0),
  });
  try {
    const { job } = startAddJob([], { sweep: true });
    await waitFor(() => medal.asked.cdn.length === 1, "the old size probe to start");

    queueStore.removeClips([link("abc")], []);
    queueStore.addClips([{ link: link("abc"), url: newUrl }]);
    const joined = startAddJob([link("abc")]);
    assert.equal(joined.ok, true, "the fresh card gets its own probe");
    await settle(job);

    const fresh = queueStore.get()[0];
    assert.equal(fresh.url, newUrl);
    assert.equal(fresh.size, 456, "the late old answer must not overwrite the new card");
    assert.equal(fresh.probed, true);
  } finally {
    medal.restore();
  }
});

test("a fresh requeued card gets its own URL lookup", async () => {
  reset();
  const clipLink = link("abc");
  const real = videoUrl("abc");
  queueStore.addClips([{ link: clipLink, url: "" }]);
  const original = globalThis.fetch;
  let requests = 0;
  let releaseOld;
  const oldGate = new Promise((resolve) => { releaseOld = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes("/clips/abc")) {
      requests += 1;
      if (requests === 1) {
        await oldGate;
        return new Response("not found", { status: 404 });
      }
      return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: real })}</script>`, { status: 200 });
    }
    if (options?.headers?.range) {
      return new Response(new Uint8Array([1]), { status: 206, headers: { "content-range": "bytes 0-0/1" } });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const first = startAddJob([], { sweep: true });
    assert.equal(first.ok, true);
    await waitFor(() => requests === 1, "the old URL lookup to start");
    queueStore.removeClips([clipLink], []);
    queueStore.addClips([{ link: clipLink, url: "" }]);
    const joined = startAddJob([clipLink]);
    assert.equal(joined.ok, true);
    assert.equal(joined.added, 1, "the fresh generation gets its own lookup");
    await waitFor(() => requests === 2, "the fresh URL lookup to start");
    releaseOld();
    await settle(first.job);
    const fresh = queueStore.get()[0];
    assert.equal(fresh.url, real);
    assert.equal(fresh.linkFailed, false, "the old refusal must not mark the fresh card");
    assert.equal(requests, 2);
  } finally {
    releaseOld();
    globalThis.fetch = original;
  }
});

test("cancelling a job aborts the clip-page lookups it had already paid for", async () => {
  // A cancelled job has to let go, not merely stop starting new work. Before the signal reached
  // `clipPageUrl`, a throttled Medal (429 + `retry-after`) kept a cancelled job — and the shutdown
  // waiting on `job.settled` — busy for minutes, which is what pushed the process past its own
  // shutdown deadline and out mid-cleanup.
  reset();
  const medal = fakeMedal({ profile: { total: 120, disguised: 120 }, holdFrom: PAGE_SIZE, delay: () => 200 });
  const through = globalThis.fetch;
  /** @type {Array<AbortSignal | undefined>} */
  const pageSignals = [];
  globalThis.fetch = (url, options) => {
    if (/^https:\/\/medal\.tv\/clips\//.test(String(url))) pageSignals.push(options?.signal);
    return through(url, options);
  };
  try {
    const { job } = startAddJob([PROFILE]);
    await waitFor(() => pageSignals.length >= 1, "a clip-page lookup to be in flight");

    cancelAddJob(job.id);
    await waitFor(
      () => pageSignals.every((signal) => signal?.aborted),
      "every in-flight clip-page lookup to be aborted",
    );
    await settle(job);
    assert.equal(snapshotPayload(findJob(job.id)).state, "cancelled");
  } finally {
    globalThis.fetch = through;
    medal.restore();
  }
});

test("a finished replacement does not leave a closed job looking running", async () => {
  reset();
  queueStore.addClips(Array.from({ length: 5 }, (_, i) => ({ link: link(`boom${i}`), title: `clip ${i}` })));
  const medal = fakeMedal({
    pageUrl: () => "",
    delay: (id) => (id === "boom1" ? 2000 : 0),
  });
  const real = queueStore.stampLinkFailed;
  let calls = 0;
  queueStore.stampLinkFailed = (link_, at) => {
    calls += 1;
    if (calls === 1) throw new Error("store exploded");
    return real(link_, at);
  };
  const first = startAddJob([], { sweep: true });
  try {
    assert.equal(first.ok, true);
    const { job } = first;
    await waitFor(() => job.error === "store exploded", "the worker's throw to land");
    const late = startAddJob([link("late")]);
    assert.equal(late.ok, true);
    assert.equal(late.joined, false);
    await settle(late.job);
    assert.ok(job.active > 0, "the old job is still winding down");
    assert.equal(job.state, "running");
    assert.equal(job.closed, true);
    assert.equal(runningJob(), null, "a closed job must not be returned as a running fetch");
  } finally {
    queueStore.stampLinkFailed = real;
    medal.restore();
    if (first.ok) await settle(first.job);
  }
});
