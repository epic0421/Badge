import { test } from "node:test";
import assert from "node:assert/strict";

import { startLinkFetch, watchRunningLinks } from "../../public/js/app/links.js";

// The link walk runs on the server's clock, so everything the page does with it is asking and
// looking: what it's told when it starts a walk, what it's told when it merely finds one, and what
// happens when the user presses Cancel before the server has even named the walk.
//
// The ownership question is the one worth pinning. A scrape is *not* joinable, so a bare GET's
// silence means "you didn't start this". A walk *is* joinable by design — a reload and a second tab
// both arrive holding clips it wants in the same walk — so the server's silence means nothing at all
// and the tab's own claim is the only evidence. If this module turned that silence into `false`, a
// second tab would believe it owned the walk and its Cancel button would stop the first tab's.

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const running = (over = {}) => ({
  job: "j1",
  state: "running",
  running: true,
  total: 3,
  done: 0,
  failed: 0,
  unanswered: 0,
  urls: [],
  ...over,
});

/** A timer that never fires, so a test can read `ready` without leaving a watch running. */
const frozenTimer = () => ({ set: () => ({}), clear: () => {} });
/** A timer that fires immediately, for the cases that need the watch to actually poll. */
const stepping = { set: (fn) => setTimeout(fn, 0), clear: (handle) => clearTimeout(handle) };

function stubFetch(handler) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push(`${method} ${url}`);
    const result = handler({ method, url, options });
    return (result instanceof Promise ? await result : result) ?? json(running());
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

const body = (options) => JSON.parse(options.body);

// ---- what a caller is told ----

test("a POST that started the walk is told so", async () => {
  const { restore } = stubFetch(() => json(running({ joined: false, added: 3 })));
  try {
    const handle = startLinkFetch(["a", "b", "c"], { timer: frozenTimer() });
    const ready = await handle.ready;
    assert.deepEqual(ready, { status: "attached", job: "j1", running: true, joined: false });
    assert.equal(handle.jobId(), "j1", "the id is readable the moment the server names it");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a POST that joined a running walk is told so", async () => {
  const { restore } = stubFetch(() => json(running({ done: 1, joined: true, added: 1 })));
  try {
    const ready = await startLinkFetch(["a"], { timer: frozenTimer() }).ready;
    assert.equal(ready.joined, true);
  } finally {
    restore();
  }
});

test("a bare GET reports no `joined` at all, rather than a misleading false", async () => {
  const { restore } = stubFetch(() => json(running({ done: 2 })));
  try {
    const handle = watchRunningLinks({ timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.status, "attached");
    assert.equal(ready.running, true);
    // `undefined`, not `false`: the page reads a definite `false` as the server's answer that this
    // tab started the walk, and only falls back to its own claim when it wasn't told.
    assert.equal(ready.joined, undefined, "the server's silence must survive as silence");
    handle.abandon();
  } finally {
    restore();
  }
});

test("the first snapshot is handed to the caller, so the bar can be drawn at once", async () => {
  const seen = [];
  const { restore, asked } = stubFetch(() => json(running({ done: 2, urls: [{ link: "a", url: "u" }] })));
  try {
    const handle = watchRunningLinks({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await handle.ready;
    assert.equal(seen.length, 1, "the answer that arrived is reported, not swallowed");
    assert.deepEqual(seen[0].urls, [{ link: "a", url: "u" }]);
    assert.equal(asked.length, 1, "and it isn't asked for a second time immediately");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a walk that's already over is reported once and settles without polling", async () => {
  const { restore, asked } = stubFetch(() => json(running({ state: "finished", running: false, done: 3 })));
  try {
    const handle = watchRunningLinks({ job: "j1", timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.running, false, "the page is told there's nothing left to watch");
    assert.deepEqual(await handle.promise, { status: "finished", total: 3, done: 3, failed: 0, unanswered: 0, stopped: "" });
    assert.deepEqual(asked, ["GET /links?job=j1"], "a finished walk is answered once, not polled");
  } finally {
    restore();
  }
});

test("a page naming a walk the server has forgotten goes idle rather than adopting another", async () => {
  // Adopting whichever walk happens to be running would paint another tab's progress over this
  // page's clips, and the urls it reports would be for clips this page isn't even showing.
  const { restore, asked } = stubFetch(({ url }) =>
    url.includes("job=") ? json({ error: "That link fetch is finished and forgotten." }, 404) : null,
  );
  try {
    const handle = watchRunningLinks({ job: "j9", timer: frozenTimer() });
    assert.deepEqual(await handle.ready, { status: "attached", running: false });
    assert.deepEqual(await handle.promise, { status: "attached", total: 0, done: 0, failed: 0, unanswered: 0, stopped: "" });
    assert.deepEqual(asked, ["GET /links?job=j9"], "it asks only for the walk it named");
  } finally {
    restore();
  }
});

test("a refusal settles both promises, so nothing is left waiting on a watch that never started", async () => {
  // 503 while the server is stopping, and 400 for a body it can't use, both arrive as a message.
  // Settling `ready` but not `promise` would leave the caller holding the size pump open forever.
  const { restore } = stubFetch(() => json({ error: "This server is stopping. Try again once it has restarted." }, 503));
  try {
    const handle = startLinkFetch(["a"], { timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.status, "error");
    assert.match(ready.message, /stopping/);
    assert.equal((await handle.promise).status, "error");
  } finally {
    restore();
  }
});

test("a server that doesn't answer at all is an error, not a hang", async () => {
  const { restore } = stubFetch(() => json({}, 500));
  try {
    const handle = startLinkFetch(["a"], { timer: frozenTimer() });
    assert.equal((await handle.ready).status, "error");
    assert.equal((await handle.promise).status, "error");
  } finally {
    restore();
  }
});

// ---- cancel ----

test("a Cancel pressed during the start request still stops the walk", async () => {
  // The button is live the moment the page asks, but the id only exists once the server answers, so
  // a fast click used to be dropped and the walk ran on with the button stuck on "Stopping…".
  let releasePost;
  const postArrives = new Promise((resolve) => (releasePost = resolve));
  const previous = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const key = `${method} ${url.split("?")[0]}`;
    seen.push(key);
    if (key === "POST /links") {
      await postArrives;
      return json(running({ job: "j7", joined: false }));
    }
    if (key === "DELETE /links") return json({ job: "j7", cancelled: true, done: 0, total: 3 });
    return json(running({ job: "j7", state: "cancelled", running: false, done: 0 }));
  };
  try {
    const handle = startLinkFetch(["a", "b", "c"], { timer: stepping });
    handle.cancel(); // pressed while the POST is still in flight
    assert.ok(!seen.includes("DELETE /links"), "nothing to stop yet — the id hasn't arrived");
    releasePost();
    await handle.ready;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(seen.includes("DELETE /links"), "the remembered cancel is sent once the id lands");
    assert.equal((await handle.promise).status, "finished");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a cancel keeps watching, so the page learns the walk stopped", async () => {
  // The terminal snapshot is the only thing that settles `promise`; stopping the poll at the same
  // moment as the DELETE would leave the caller awaiting forever and the bar stuck up.
  let polls = 0;
  const { restore, asked } = stubFetch(({ method }) => {
    if (method === "DELETE") return json({ job: "j1", cancelled: true, done: 1, total: 3 });
    polls += 1;
    return json(running({ state: polls === 1 ? "running" : "cancelled", running: polls !== 1, done: 1 }));
  });
  try {
    const handle = watchRunningLinks({ job: "j1", timer: stepping });
    await handle.ready;
    handle.cancel();
    const outcome = await handle.promise;
    assert.equal(outcome.status, "finished");
    assert.equal(outcome.done, 1, "the page reports where the walk really stopped");
    assert.ok(asked.some((call) => call.startsWith("GET") && call.includes("job=j1")), "still asked about after the cancel");
  } finally {
    restore();
  }
});

test("abandon stops the asking without touching the walk", async () => {
  // A page that merely joined another tab's walk has no right to stop it — its urls are landing in
  // the stored grid either way — but its watch has to settle all the same, because the caller awaits it.
  const { restore, asked } = stubFetch(() => json(running({ done: 1 })));
  try {
    const handle = watchRunningLinks({ timer: stepping });
    await handle.ready;
    handle.abandon();
    assert.equal((await handle.promise).status, "detached");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(!asked.some((call) => call.startsWith("DELETE")), "the walk is left running");
    const polls = asked.filter((call) => call.startsWith("GET")).length;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(asked.filter((call) => call.startsWith("GET")).length, polls, "and the asking stopped");
  } finally {
    restore();
  }
});

// ---- polling with `seen` ----

test("each poll reports how many answers the page has, so the server sends only the rest", async () => {
  let polls = 0;
  const { restore, asked } = stubFetch(({ method }) => {
    if (method === "POST") return json(running({ done: 0 }));
    polls += 1;
    return json(running({ done: polls, urls: [{ link: `l${polls}`, url: `u${polls}` }] }));
  });
  try {
    const handle = startLinkFetch(["l1", "l2", "l3"], { timer: stepping });
    await handle.ready;
    for (let i = 0; i < 50 && polls < 2; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    handle.abandon();

    const pollsAsked = asked.filter((call) => call.startsWith("GET"));
    assert.ok(pollsAsked.length >= 2, `expected more than one poll, got ${pollsAsked.length}`);
    assert.ok(!pollsAsked[0].includes("seen="), "the first poll has seen nothing and asks for everything");
    assert.ok(pollsAsked[1].includes("seen=1"), `the second poll reports what it holds: ${pollsAsked[1]}`);
  } finally {
    restore();
  }
});

test("the walk's end is reported with the counts the page tells the user", async () => {
  const { restore } = stubFetch(() =>
    json(running({ state: "finished", running: false, done: 3, failed: 1, unanswered: 1 })),
  );
  try {
    const outcome = await startLinkFetch(["a", "b", "c"], { timer: frozenTimer() }).promise;
    assert.deepEqual(outcome, { status: "finished", total: 3, done: 3, failed: 1, unanswered: 1, stopped: "" });
  } finally {
    restore();
  }
});

// ---- append ----

test("appending clips joins the walk this view is following, and paints what it resolved", async () => {
  const seen = [];
  const { restore, asked } = stubFetch(({ method, url }) => {
    if (method === "POST" && url === "/links") return json(running({ done: 2, urls: [{ link: "c", url: "uc" }] }));
    return json(running({ done: 1 }));
  });
  try {
    const handle = watchRunningLinks({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await handle.ready;
    await handle.append(["c"]);

    assert.deepEqual(asked, ["GET /links", "POST /links"]);
    assert.equal(seen.length, 2, "the append's answer is reported like any other snapshot");
    assert.deepEqual(seen[1].urls, [{ link: "c", url: "uc" }]);
    handle.abandon();
  } finally {
    restore();
  }
});

test("an append that starts a different walk is ignored rather than followed", async () => {
  // The walk this view follows was forgotten and another started in its place. This page's clips are
  // in the new one all the same, but painting a second job's progress over the bar would be a lie.
  const seen = [];
  const { restore } = stubFetch(({ method }) =>
    method === "POST" ? json(running({ job: "j2", done: 0 })) : json(running({ done: 1 })),
  );
  try {
    const handle = watchRunningLinks({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await handle.ready;
    await handle.append(["c"]);

    assert.equal(seen.length, 1, "only the walk being followed is reported");
    assert.equal(handle.jobId(), "j1", "and the view hasn't switched jobs");
    handle.abandon();
  } finally {
    restore();
  }
});

test("appending nothing asks for nothing", async () => {
  const { restore, asked } = stubFetch(() => json(running()));
  try {
    const handle = watchRunningLinks({ timer: frozenTimer() });
    await handle.ready;
    await handle.append([]);
    assert.deepEqual(asked, ["GET /links"]);
    handle.abandon();
  } finally {
    restore();
  }
});

test("an append after the page has moved on is dropped", async () => {
  // The caller abandoned this view because it's showing a different grid. A late answer would paint
  // urls onto clips the page no longer holds.
  let releasePost;
  const postArrives = new Promise((resolve) => (releasePost = resolve));
  const seen = [];
  const { restore } = stubFetch(({ method }) => {
    if (method !== "POST") return json(running({ done: 1 }));
    return new Promise((resolve) => {
      releasePost = () => resolve(json(running({ done: 2, urls: [{ link: "c", url: "uc" }] })));
    });
  });
  try {
    const handle = watchRunningLinks({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await handle.ready;
    const appending = handle.append(["c"]);
    handle.abandon();
    releasePost();
    await appending;
    assert.equal(seen.length, 1, "the late answer never reaches the page");
  } finally {
    restore();
  }
});
