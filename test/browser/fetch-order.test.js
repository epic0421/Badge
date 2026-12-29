import { test } from "node:test";
import assert from "node:assert/strict";

import { state } from "../../public/js/app/state.js";
import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createStore } from "../../public/js/lib/store.js";

// Tests multi-profile fetch ordering: finished reads reorder their contributed run and update the
// profile count, while the insertion cursor follows the newest card so later profiles do not interleave.

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const clip = (id) => ({ link: `https://medal.tv/clips/${id}`, title: `clip ${id}` });
const key = (id) => `clip:${id}`;

/** A finished fetch that inserted `events` and answered nothing else. */
const finished = (events, over = {}) => ({
  job: "a1",
  state: "done",
  running: false,
  phase: "done",
  total: events.length,
  read: events.length,
  added: events.length,
  failed: 0,
  seen: events.length,
  events,
  ...over,
});

/** Records every request and answers `/add` from a queue the test fills. */
function stubFetch(...answers) {
  const previous = globalThis.fetch;
  const queue = [...answers];
  globalThis.fetch = async () => {
    const next = queue.shift();
    return next === undefined ? json({ idle: true, running: false }) : next;
  };
  return { restore: () => (globalThis.fetch = previous) };
}

function buildFlow({ linksBox }) {
  const store = createStore({ fetching: false, saving: false, addRunning: false });
  const said = [];
  // The status line is a single shared slot, and `withdrawLiveLine` only clears a line the page is
  // still showing — so the harness has to model the slot, not just the writes.
  let line = "";
  const flow = createFetchFlow({
    store,
    linksBox,
    ui: {
      setStatus: (message) => {
        line = message;
        said.push(message);
      },
      getStatus: () => line,
      setProgress: () => {},
      setClipSize: () => {},
      setClipUrl: () => {},
      render: () => {},
      resetPage: () => {},
      revealGrid: () => {},
    },
  });
  return { flow, said };
}

/** Lets the microtasks a resolved fetch answer sets off run to exhaustion. */
const tick = async () => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
};

const cleanup = (flow, pages) => () => {
  flow.abortInFlight();
  flow.onQueueCleared();
  pages.restore();
  state.clips = [];
  state.done = [];
};

test("a finished profile that reorders still reports its count", async () => {
  // The reorder and the count ride on the *same* event. A page that handles the order and stops there
  // lays the tiles correctly and silently drops the profile from the closing sentence.
  //
  // Two profiles, because with one the count is deliberately left out — the headline "Added N" already
  // says it — and a dropped note would go unnoticed. With two, the sentence is "2 from @alice, 1 from
  // @bob", and losing one of them loses the whole line.
  state.clips = [];
  const pages = stubFetch(
    json(
      finished([
        { link: "https://medal.tv/clips/a1", clip: clip("a1") },
        { link: "https://medal.tv/clips/a2", clip: clip("a2") },
        { link: "https://medal.tv/u/alice", name: "alice", count: 2, order: [key("a2"), key("a1")] },
        { link: "https://medal.tv/clips/b1", clip: clip("b1") },
        { link: "https://medal.tv/u/bob", name: "bob", count: 1 },
      ]),
    ),
  );
  const { flow, said } = buildFlow({ linksBox: { value: "https://medal.tv/u/alice\nhttps://medal.tv/u/bob" } });

  try {
    flow.onFetchClicked();
    await tick();

    assert.deepEqual(
      state.clips.map((clipOnPage) => clipOnPage.link),
      ["https://medal.tv/clips/a2", "https://medal.tv/clips/a1", "https://medal.tv/clips/b1"],
      "alice's two cards were laid in the order the finished read reported, bob's behind them",
    );
    assert.match(
      said.join(" "),
      /2 from @alice, 1 from @bob/,
      "and the count on the reordered event still reached the closing sentence",
    );
  } finally {
    cleanup(flow, pages)();
  }
});

test("a profile's clips land below the block above it, not inside it", async () => {
  // Both reads reorder, which is what used to interleave them: each reorder lifted its newest clip to
  // the top of its run, and a cursor left pointing at that card anchored the next profile mid-block.
  //
  // The job reads the *last* profile listed first, so its block is the one on top and the other read
  // streams behind it — which is the order the events arrive in here.
  state.clips = [];
  const pages = stubFetch(
    json(
      finished([
        // Bob's read streams in feed order (b1, b2), then reports the sorted order.
        { link: "https://medal.tv/clips/b1", clip: clip("b1") },
        { link: "https://medal.tv/clips/b2", clip: clip("b2") },
        {
          link: "https://medal.tv/u/bob",
          name: "bob",
          count: 2,
          order: [key("b2"), key("b1")],
        },
        // Alice's read then streams behind Bob's block.
        { link: "https://medal.tv/clips/a1", clip: clip("a1") },
        { link: "https://medal.tv/clips/a2", clip: clip("a2") },
        { link: "https://medal.tv/clips/a3", clip: clip("a3") },
        {
          link: "https://medal.tv/u/alice",
          name: "alice",
          count: 3,
          order: [key("a3"), key("a2"), key("a1")],
        },
      ]),
    ),
  );
  const { flow } = buildFlow({ linksBox: { value: "https://medal.tv/u/alice\nhttps://medal.tv/u/bob" } });

  try {
    flow.onFetchClicked();
    await tick();

    assert.deepEqual(
      state.clips.map((clipOnPage) => clipOnPage.link.match(/clips\/(\w)/)?.[1]),
      ["b", "b", "a", "a", "a"],
      "one unbroken block per profile, the last one listed at the top",
    );
  } finally {
    cleanup(flow, pages)();
  }
});

test("a job joined by a sweep starts its cards at the top, not behind the last job's", async () => {
  // A page that starts following a job sends no `seen`, so the server hands it the job's whole event
  // log. Replaying that log has to begin from the same empty anchor the job began with — the server
  // prepends a new job's cards, so a page that still holds the *previous* job's cursor puts them at the
  // bottom instead, and the two grids disagree until something forces a full re-read.
  state.clips = [];
  const pages = stubFetch(
    json(finished([
      { link: "https://medal.tv/clips/a1", clip: clip("a1") },
      { link: "https://medal.tv/clips/a2", clip: clip("a2") },
    ])),
    json(
      finished(
        [
          { link: "https://medal.tv/clips/b1", clip: clip("b1") },
          { link: "https://medal.tv/clips/b2", clip: clip("b2") },
        ],
        { job: "a2", joined: true },
      ),
    ),
  );
  const { flow } = buildFlow({ linksBox: { value: "https://medal.tv/clips/a1\nhttps://medal.tv/clips/a2" } });

  try {
    flow.onFetchClicked();
    await tick();
    assert.deepEqual(
      state.clips.map((clipOnPage) => clipOnPage.link),
      ["https://medal.tv/clips/a1", "https://medal.tv/clips/a2"],
      "the first job laid its two cards",
    );

    await flow.sweep();
    await tick();

    assert.deepEqual(
      state.clips.map((clipOnPage) => clipOnPage.link),
      ["https://medal.tv/clips/b1", "https://medal.tv/clips/b2", "https://medal.tv/clips/a1", "https://medal.tv/clips/a2"],
      "the joined job's cards went on top, where the server put them",
    );
  } finally {
    cleanup(flow, pages)();
  }
});

test("a sweep that ran a job takes its live status line back when the job ends", async () => {
  // A sweep reports nothing at its end on purpose — the user never asked to fetch anything, so a
  // closing sentence would invent the request. But "nothing at the end" is not "leave the middle up":
  // while the job runs, `paintProgress` writes a live line ("Checking file sizes… 0 of 6"), and if
  // nothing replaces it the page sits on that claim forever. Every batch with a failed clip ends this
  // way, because an unmeasured card keeps the sweep's work alive.
  state.clips = [];
  const pages = stubFetch(
    // The sweep starts a real job, so the page is handed a running snapshot and paints it.
    json({
      job: "s1",
      state: "running",
      running: true,
      phase: "sizing",
      total: 0,
      read: 0,
      added: 0,
      failed: 0,
      seen: 0,
      events: [],
      sizesTotal: 6,
      sizesPending: 6,
      urlsTotal: 0,
      urlsPending: 0,
    }),
    // The poll's answer: the job is over, and a finished snapshot paints nothing.
    json(finished([], { job: "s1", added: 0 })),
  );
  const { flow, said } = buildFlow({ linksBox: { value: "" } });

  try {
    await flow.sweep();
    await tick();

    assert.ok(said.length, "the running snapshot did paint a live line");
    const last = said[said.length - 1];
    assert.doesNotMatch(
      last,
      /Reading Medal links|Looking up clip links|Checking file sizes/,
      "the live line was taken back rather than left claiming a fetch is still going",
    );
  } finally {
    cleanup(flow, pages)();
  }
});

test("a ready queue does not paint sizing progress on resume", async () => {
  state.clips = [{ ...clip("a1"), url: "https://cdn.medal.tv/a1.mp4" }];
  state.done = [];
  const pages = stubFetch(
    json({
      job: "s1",
      state: "running",
      running: true,
      phase: "sizing",
      total: 1,
      read: 1,
      added: 1,
      failed: 0,
      seen: 0,
      events: [],
      sizesTotal: 1,
      sizesPending: 0,
      urlsTotal: 0,
      urlsPending: 0,
    }),
    json(finished([], { job: "s1", added: 1 })),
  );
  const { flow, said } = buildFlow({ linksBox: { value: "" } });
  try {
    await flow.resumeAdd();
    await tick();
    assert.ok(said.every((message) => !message.includes("Checking file sizes")), "a ready queue must not show a stale sizing line");
  } finally {
    cleanup(flow, pages);
  }
});

test("a profile note from a fetch this page stopped does not reach the next one's line", async () => {
  // The notes are collected as the events arrive and spoken once, by the closing sentence. But
  // `reportEnd` returns early for a fetch that was cancelled, lost, or gone — without emptying them —
  // so they sit there until the *next* sentence the page writes. A page that joins that next fetch
  // rather than starting it never passes the reset "Fetch clips" does, and ends up telling the user it
  // couldn't read a profile they haven't mentioned in two jobs.
  state.clips = [];
  const pages = stubFetch(
    json(
      finished(
        [
          { link: "https://medal.tv/clips/a1", clip: clip("a1") },
          { link: "https://medal.tv/u/oldprofile", name: "oldprofile", error: "rate limited" },
        ],
        // `state`, not `cancelled`: that's the field ./add.js reads to build the outcome's flag.
        { state: "cancelled" },
      ),
    ),
    json(
      finished([{ link: "https://medal.tv/clips/b1", clip: clip("b1") }], { job: "a2", joined: true }),
    ),
  );
  const { flow, said } = buildFlow({ linksBox: { value: "https://medal.tv/u/oldprofile" } });

  try {
    flow.onFetchClicked();
    await tick();

    await flow.sweep();
    await tick();

    const line = said.join(" ");
    assert.match(line, /Added 1 clip/, "the joined fetch still reported its own result");
    assert.doesNotMatch(line, /oldprofile/, "and did not resurrect the stopped fetch's profile failure");
  } finally {
    cleanup(flow, pages)();
  }
});
