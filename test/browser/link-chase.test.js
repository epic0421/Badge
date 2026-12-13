import { test } from "node:test";
import assert from "node:assert/strict";

import { state } from "../../public/js/app/state.js";
import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createStore } from "../../public/js/lib/store.js";

// Which clips the page hands to the server's link walk, and what it does when the user says "ask
// again".
//
// The walk now decides for itself whether a clip is worth a clip page (see `runWalk` in
// ../../../src/jobs/link-jobs.js), so the page's list has to agree with it. Handing over a clip the
// walk is going to skip is not harmless: the card sits saying "getting link…" over an answer that is
// never coming, and the page's own count of what it's waiting on is wrong.
//
// The other half is the user's override. A refusal is remembered for a day, and the only automatic
// way out is to wait — so "ask again" has to reach the *server*, because the server is the one that
// reads the stored refusal before it spends a page. Clearing the page's copy alone would leave the
// walk skipping the clip anyway.

const DAY = 24 * 60 * 60_000;
const clip = (id, over = {}) => ({ link: `https://medal.tv/clips/${id}`, title: `clip ${id}`, ...over });
const refused = (id, ageMs = 60_000) =>
  clip(id, { linkFailed: true, linkFailedAt: new Date(Date.now() - ageMs).toISOString() });

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const snapshot = (over = {}) => ({
  job: "j1",
  state: "running",
  running: true,
  total: 1,
  done: 0,
  failed: 0,
  unanswered: 0,
  skipped: 0,
  urls: [],
  ...over,
});

/**
 * A walk that runs until it's cancelled, then stays cancelled.
 *
 * A watch that's torn down by `stopEverything` on a walk this tab *owns* sends a DELETE and then
 * waits for a snapshot that says the walk stopped — so a stub that keeps answering "still running"
 * leaves the case waiting on a watch that can never end.
 */
const untilCancelled = () => {
  let cancelled = false;
  return ({ method }) => {
    if (method === "DELETE") cancelled = true;
    return json(cancelled ? snapshot({ running: false, state: "cancelled" }) : snapshot({ total: 900, done: 400 }));
  };
};

function stubFetch(handler = () => json(snapshot())) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push({ method, url, body: options.body ? JSON.parse(options.body) : null });
    return (await handler({ method, url, options })) ?? json(snapshot());
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

/**
 * A flow wired to a throwaway grid, so a push is recorded rather than attempted.
 *
 * `claimed` is the job id this tab remembers starting, which is what decides whether a reopened page
 * says "getting clip links" or "link lookup already running" — a bare `GET /links` can't answer that
 * question, so the tab's own claim is the only evidence (see ../lib/job-claim.js).
 */
function buildFlow({ ui = {}, claimed = "" } = {}) {
  const pushes = [];
  const stored = new Map(claimed ? [["medal.ownedLinkJob", claimed]] : []);
  const store = createStore({ fetching: false, saving: false, linkWalking: false });
  const flow = createFetchFlow({
    store,
    grid: { reportSizes: (clips) => pushes.push(clips.length), addClips: () => {} },
    ui: { setStatus: () => {}, setProgress: () => {}, setClipSize: () => {}, setClipUrl: () => {}, setLinksWaiting: () => {}, render: () => {}, ...ui },
    linksBox: null,
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    },
  });
  return { flow, pushes, store };
}

function setup(clips) {
  state.clips = clips;
  return clips;
}

test("a clip refused inside the wait is not handed to the walk", async () => {
  setup([clip("fresh"), refused("recent"), clip("resolved", { url: "https://cdn.medal.tv/a.mp4" })]);
  const pages = stubFetch();
  const { flow } = buildFlow();

  try {
    flow.resolveMissingLinks();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const post = pages.asked.find((a) => a.method === "POST");
    assert.deepEqual(post.body.links, ["https://medal.tv/clips/fresh"], "only the clip that owes a lookup");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a refusal older than the wait is handed to the walk again", async () => {
  setup([refused("stale", DAY + 60_000)]);
  const pages = stubFetch();
  const { flow } = buildFlow();

  try {
    flow.resolveMissingLinks();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const post = pages.asked.find((a) => a.method === "POST");
    assert.deepEqual(post.body.links, ["https://medal.tv/clips/stale"], "a day is long enough to be worth another page");
    assert.equal(post.body.force, undefined, "an aged-out refusal is an ordinary chase, not a user override");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("\"ask again\" clears the mark and tells the server it was the user who asked", async () => {
  const target = refused("recent");
  setup([target, refused("other")]);
  const pages = stubFetch();
  const { flow, pushes } = buildFlow();

  try {
    flow.askAgainLink(target);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(target.linkFailed, false, "the card stops saying \"refused\" the moment it's asked again");
    assert.equal(target.linkFailedAt, "");

    // The server's mark is cleared by the walk request itself (`force`), which happens *before* it
    // reads the grid — so there is no separate write to make, and a page that pushed its own cleared
    // mark would be racing the walk it just started.
    assert.deepEqual(pushes, [], "no separate write: the force flag is the write");

    const post = pages.asked.find((a) => a.method === "POST");
    assert.deepEqual(
      post.body.links,
      ["https://medal.tv/clips/recent"],
      "the other refused clip is still inside its wait and stays out of the walk",
    );
    assert.equal(post.body.force, true, "the server clears its own marks before it reads them");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("\"ask again\" on a clip that wasn't refused does nothing", async () => {
  // A card only ever offers the button when it's refused, so this is the guard against a caller that
  // works out the clip some other way — a stale reference, a card repainted after the answer landed.
  setup([clip("aaa", { url: "https://cdn.medal.tv/a.mp4" })]);
  const pages = stubFetch();
  const { flow, pushes } = buildFlow();

  try {
    flow.askAgainLink(state.clips[0]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(pages.asked, [], "nothing to re-ask, so nothing to ask");
    assert.deepEqual(pushes, [], "and no pointless write");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a refusal the walk reports back is stamped with the time it happened", async () => {
  // The page must not conclude a refusal is permanent without knowing when it was paid for — a card
  // with no time on it is a card the page chases on every reload.
  const target = clip("aaa");
  setup([target]);
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const stamped = [];
  const pages = stubFetch(() =>
    json(
      snapshot({
        running: false,
        state: "finished",
        done: 1,
        failed: 1,
        urls: [{ link: "https://medal.tv/clips/aaa", url: "", at }],
      }),
    ),
  );
  const { flow } = buildFlow({ ui: { setClipUrl: (clip, url, when) => stamped.push([url, when]) } });

  try {
    await flow.resolveMissingLinks();
    assert.deepEqual(stamped, [["", at]], "the answer's own time is passed through, not the page's clock");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a walk that stopped at its limit is reported as stopped, not as finished", async () => {
  // A walk that gave up at its cap still has clips missing a link. Reporting only the failures reads
  // as "these are the bad ones" when the truth is "there are more, and I stopped looking".
  setup([clip("aaa")]);
  let status = "";
  const pages = stubFetch(() =>
    json(snapshot({ running: false, state: "finished", done: 2000, total: 3000, stopped: "count" })),
  );
  const { flow } = buildFlow({ ui: { setStatus: (text) => (status = text) } });

  try {
    await flow.resolveMissingLinks();
    assert.match(status, /2,000-clip limit/, "the sentence names the limit the walk hit");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a page that reopens onto another tab's walk says so", async () => {
  // The bar only appears once the first answer lands, which on a big profile is a minute of an
  // apparently idle page. A page that has just reopened has no idea the server is still working, and
  // without this it looks like a grid that stopped filling in.
  setup([clip("aaa")]);
  let status = "";
  // A DELETE answers "stopped", so the watch the case starts can be torn down rather than left
  // polling a stub for the rest of the run.
  const pages = stubFetch(untilCancelled());
  const { flow } = buildFlow({ ui: { setStatus: (text) => (status = text) } });

  try {
    const watching = flow.resumeLinks();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(status, "Link lookup already running\u2026", "this tab didn't start it, and says so");
    flow.stopEverything();
    await watching;
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a walk this tab started before it reloaded says so in its own words", async () => {
  // Same line, different sentence: a page that came back to *its* walk shouldn't tell the user
  // somebody else is working. The tab's claim is the only thing that can tell the two apart, because
  // a bare `GET` can't answer the question.
  setup([clip("aaa")]);
  let status = "";
  const pages = stubFetch(untilCancelled());
  const { flow } = buildFlow({ ui: { setStatus: (text) => (status = text) }, claimed: "j1" });

  try {
    const watching = flow.resumeLinks();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(status, "Getting clip links\u2026");
    flow.stopEverything();
    await watching;
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a page that reopens onto nothing running says nothing", async () => {
  // The ordinary case on load, and not worth a word over the top of a grid that has just been drawn.
  setup([clip("aaa")]);
  let calls = 0;
  const pages = stubFetch(() => json({ idle: true, running: false }));
  const { flow } = buildFlow({ ui: { setStatus: () => (calls += 1) } });

  try {
    await flow.resumeLinks();
    assert.equal(calls, 0);
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a walk that simply finished with nothing wrong says nothing", async () => {
  setup([clip("aaa")]);
  let calls = 0;
  const pages = stubFetch(() => json(snapshot({ running: false, state: "finished", done: 1, total: 1 })));
  const { flow } = buildFlow({ ui: { setStatus: () => (calls += 1) } });

  try {
    await flow.resolveMissingLinks();
    assert.equal(calls, 0, "a clean walk doesn't owe the user a sentence");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});

test("a running walk locks the add side through `linkWalking`, and hands it back when it ends", async () => {
  setup([clip("aaa")]);
  const pages = stubFetch(() => json(snapshot({ total: 900, done: 400 })));
  const { flow, store } = buildFlow();

  try {
    const walk = flow.resolveMissingLinks();
    // The flag is false the instant the walk is *asked* for — the server hasn't confirmed anything yet
    // — and only flips once a snapshot says a walk is really running. Locking on the guess would grey
    // the links box on every reload, where the ordinary answer is "nothing is running".
    assert.equal(store.get("linkWalking"), false, "not walking until the server confirms a walk");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(store.get("linkWalking"), true, "confirmed running, so the add side is locked");
    // The walk is a different lock from a fetch: it fills in links on clips already there, so it must
    // not be reported as `fetching` (which every reader treats as "this work dies if the tab closes").
    assert.equal(store.get("fetching"), false, "a walk is not a fetch");

    flow.stopEverything();
    await walk;
    assert.equal(store.get("linkWalking"), false, "the page hands the add side back when the walk ends");
  } finally {
    pages.restore();
    state.clips = [];
  }
});

test("reopening onto nothing running never locks the add side", async () => {
  setup([clip("aaa")]);
  const pages = stubFetch(() => json({ idle: true, running: false }));
  const { flow, store } = buildFlow();

  try {
    await flow.resumeLinks();
    assert.equal(store.get("linkWalking"), false, "a page that reopens onto an idle server is not walking");
  } finally {
    flow.stopEverything();
    pages.restore();
    state.clips = [];
  }
});
