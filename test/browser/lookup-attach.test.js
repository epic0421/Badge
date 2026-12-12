import { test } from "node:test";
import assert from "node:assert/strict";

import { startLookup, watchRunningLookup } from "../../public/js/app/lookup.js";

// The pasted-link lookup runs on the server's clock, so everything the page does with it is asking and
// looking: what it's told when it starts one, what it's told when it merely finds one, and what happens
// when the user presses Cancel before the server has even named the lookup.
//
// Two things here are worth pinning beyond the shape of the answer. A lookup *adds clips*, so a page
// that reopens onto a finished one must still be handed the clips — reporting "nothing running" would
// leave the user staring at a paste that silently half-arrived. And a cancelled lookup ends its poll
// exactly like a completed one, so the only thing telling them apart is the job's own `state`; without
// it a page that stopped a paste congratulates the user on the clips it added.

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const clip = (id) => ({ link: `https://medal.tv/clips/${id}`, title: `clip ${id}`, url: "https://cdn.medal.tv/a.mp4" });

const running = (over = {}) => ({
  job: "j1",
  state: "running",
  running: true,
  total: 3,
  done: 0,
  added: 0,
  failed: 0,
  dropped: 0,
  clips: [],
  ...over,
});

/** A timer that never fires, so a test can read `ready` without leaving a watch running. */
const frozenTimer = () => ({ set: () => ({}), clear: () => {} });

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

test("a POST that started the lookup is told so", async () => {
  const { restore } = stubFetch(() => json(running({ joined: false, added: 3 })));
  try {
    const handle = startLookup(["a", "b", "c"], { timer: frozenTimer() });
    const ready = await handle.ready;
    assert.deepEqual(ready, { status: "attached", job: "j1", running: true, joined: false });
    assert.equal(handle.jobId(), "j1", "the id is readable the moment the server names it");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a POST that joined a running lookup is told so", async () => {
  const { restore } = stubFetch(() => json(running({ done: 1, joined: true, added: 1 })));
  try {
    const ready = await startLookup(["a"], { timer: frozenTimer() }).ready;
    assert.equal(ready.joined, true);
  } finally {
    restore();
  }
});

test("a bare GET reports no `joined` at all, rather than a misleading false", async () => {
  const { restore } = stubFetch(() => json(running({ done: 2 })));
  try {
    const handle = watchRunningLookup({ timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.status, "attached");
    // Coerced to `false`, a second tab would believe it owned the lookup and its Cancel button would
    // stop the first tab's paste.
    assert.equal("joined" in ready, false);
    handle.abandon();
  } finally {
    restore();
  }
});

test("a lookup the server refused is reported, not left hanging", async () => {
  const { restore } = stubFetch(() => json({ message: "No clip links to look up." }, 400));
  try {
    const handle = startLookup([], { timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.status, "error");
    assert.match(ready.message, /No clip links/);
    // Both promises settle: the caller awaits the end to put the page's flags back.
    assert.equal((await handle.promise).status, "error");
  } finally {
    restore();
  }
});

// ---- a page that reopens onto a lookup it missed ----

test("a page that reopens onto a finished lookup is still handed the clips it missed", async () => {
  const seen = [];
  const { restore } = stubFetch(() =>
    json(running({ state: "finished", running: false, done: 2, added: 2, clips: [{ link: "a", clip: clip("a") }, { link: "b", clip: clip("b") }] })),
  );
  try {
    const handle = watchRunningLookup({ job: "j1", onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.running, false, "so the caller can put the Fetch button back");
    const end = await handle.promise;
    assert.equal(end.status, "finished");
    assert.equal(end.added, 2, "and still gets the count it owes the user");
    assert.equal(seen.length, 1, "the snapshot is handed over once");
    assert.equal(seen[0].clips.length, 2, "with the clips, which is the only way this page can draw them");
  } finally {
    restore();
  }
});

test("a lookup that was cancelled is reported as cancelled, not as a success", async () => {
  const { restore } = stubFetch(() => json(running({ state: "cancelled", running: false, done: 5, added: 5 })));
  try {
    const end = await watchRunningLookup({ job: "j1", timer: frozenTimer() }).promise;
    assert.equal(end.cancelled, true, "so the page says where it stopped rather than what it added");
    assert.equal(end.added, 5);
  } finally {
    restore();
  }
});

test("a lookup that stopped at a limit carries the reason through to the caller", async () => {
  const { restore } = stubFetch(() => json(running({ state: "finished", running: false, done: 2000, stopped: "count" })));
  try {
    const end = await watchRunningLookup({ job: "j1", timer: frozenTimer() }).promise;
    assert.equal(end.stopped, "count");
    assert.equal(end.cancelled, false);
  } finally {
    restore();
  }
});

// ---- cancel ----

test("a cancel clicked before the server has named the lookup is honoured once it does", async () => {
  let resolvePost;
  const post = new Promise((resolve) => (resolvePost = resolve));
  const { asked, restore } = stubFetch(({ method }) => (method === "POST" ? post : json(running())));
  try {
    const handle = startLookup(["a", "b"], { timer: frozenTimer() });
    // The user presses Cancel while the start request is still in the air.
    handle.cancel();
    assert.equal(asked.some((a) => a.startsWith("DELETE")), false, "there's no id to name yet");

    resolvePost(json(running({ joined: false })));
    await handle.ready;
    // Let the microtask that sends the deferred cancel run.
    for (let i = 0; i < 10 && !asked.some((a) => a.startsWith("DELETE")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.ok(asked.some((a) => a === "DELETE /lookup?job=j1"), "the click is sent as soon as there's an id");
  } finally {
    restore();
  }
});

test("abandoning stops the drawing but leaves the lookup running", async () => {
  const { asked, restore } = stubFetch(() => json(running()));
  try {
    const handle = startLookup(["a"], { timer: frozenTimer() });
    await handle.ready;
    handle.abandon();
    assert.equal((await handle.promise).status, "detached");
    // The clips are landing in the stored grid whether or not this tab is looking, so a page that has
    // moved on stops drawing but never stops the work.
    assert.equal(asked.some((a) => a.startsWith("DELETE")), false);
  } finally {
    restore();
  }
});

// ---- polling ----

test("a poll echoes back how many answers the page has applied", async () => {
  let polls = 0;
  const { asked, restore } = stubFetch(({ method }) => {
    if (method === "POST") return json(running({ done: 1, clips: [{ link: "a", clip: clip("a") }] }));
    polls += 1;
    if (polls === 1) return json(running({ done: 2, clips: [{ link: "b", clip: clip("b") }] }));
    return json(running({ state: "finished", running: false, done: 2, clips: [] }));
  });
  try {
    const handle = startLookup(["a", "b"], { timer: { set: (fn) => setTimeout(fn, 0), clear: (h) => clearTimeout(h) } });
    await handle.promise;
    const poll = asked.find((a) => a.startsWith("GET"));
    assert.match(poll, /seen=1/, "the first poll is told to skip the record the POST already handed over");
  } finally {
    restore();
  }
});

test("a POST body is the links, and nothing else", async () => {
  let sent;
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") sent = body(options);
    return json(running());
  });
  try {
    const handle = startLookup(["https://medal.tv/clips/a"], { timer: frozenTimer() });
    await handle.ready;
    assert.deepEqual(sent, { links: ["https://medal.tv/clips/a"] });
    handle.abandon();
  } finally {
    restore();
  }
});
