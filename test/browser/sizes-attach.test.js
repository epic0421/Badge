import { test } from "node:test";
import assert from "node:assert/strict";

import { startSizePass } from "../../public/js/app/sizes.js";

// The size pass runs on the server's clock, so everything the page does with it is asking and looking.
// What's worth pinning here is the two ways this differs from the other jobs the page follows.
//
// First, there is no cancel. A size pass is not something the user asked for by name, and "Clear
// collection" stops it on the server — so the only thing a page can do is stop drawing it, and a page
// that got cleared must not leave the pass running by accident *or* stop a pass another tab started.
//
// Second, a pass that has nothing to do is an ordinary answer rather than a failure. A page asks for
// sizes on every load, and treating "nothing owed" as an error would put a message on the page for a
// collection that's already fully sized.

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const running = (over = {}) => ({
  job: "j1",
  state: "running",
  running: true,
  total: 2,
  done: 0,
  sizes: [],
  ...over,
});

/** A timer that never fires, so a test can end a pass without leaving a watch running. */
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

/** Lets the POST that starts a pass land, so a case isn't reading the page's state mid-request. */
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

test("a pass over the whole grid asks with no links", async () => {
  let sent;
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") sent = body(options);
    return json(running());
  });
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    await settle(20);
    assert.deepEqual(sent, {}, "so the server sizes everything the grid owes");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a pass over named clips asks for exactly those", async () => {
  let sent;
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") sent = body(options);
    return json(running());
  });
  try {
    const handle = startSizePass({ links: ["a"], timer: frozenTimer() });
    await settle(20);
    assert.deepEqual(sent, { links: ["a"] });
    handle.abandon();
  } finally {
    restore();
  }
});

test("a pass with nothing owed is an ordinary answer, not an error", async () => {
  const { restore } = stubFetch(() => json({ message: "No clips need a size." }, 400));
  try {
    const end = await startSizePass({ timer: frozenTimer() }).promise;
    assert.equal(end.status, "idle", "so the page says nothing about a collection that's already sized");
  } finally {
    restore();
  }
});

test("a size is handed to the page the moment the pass measures it", async () => {
  const seen = [];
  const { restore } = stubFetch(() => json(running({ done: 1, sizes: [{ link: "a", size: 2048, probed: true }] })));
  try {
    const handle = startSizePass({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await settle();
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].sizes, [{ link: "a", size: 2048, probed: true }]);
    handle.abandon();
  } finally {
    restore();
  }
});

test("a pass that finished between requests is still reported with its sizes", async () => {
  const seen = [];
  const { restore } = stubFetch(() =>
    json(running({ state: "finished", running: false, done: 2, sizes: [{ link: "a", size: 1, probed: true }] })),
  );
  try {
    const end = await startSizePass({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() }).promise;
    assert.equal(end.status, "finished");
    assert.equal(end.done, 2);
    assert.equal(seen.length, 1, "the page is still told what it measured, even though it's over");
  } finally {
    restore();
  }
});

test("abandoning stops the drawing but leaves the pass running", async () => {
  const { asked, restore } = stubFetch(() => json(running()));
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    // Wait for the POST to have landed, so this is a page that was watching something.
    await settle(20);
    handle.abandon();
    assert.equal((await handle.promise).status, "detached");
    // There is no cancel to send: the pass is not this page's to stop, and a second tab may be
    // watching it.
    assert.equal(asked.some((a) => a.startsWith("DELETE")), false);
  } finally {
    restore();
  }
});

test("a poll echoes back how many sizes the page has applied", async () => {
  let polls = 0;
  const { asked, restore } = stubFetch(({ method }) => {
    if (method === "POST") return json(running({ done: 1, sizes: [{ link: "a", size: 1, probed: true }] }));
    polls += 1;
    if (polls === 1) return json(running({ done: 2, sizes: [{ link: "b", size: 2, probed: true }] }));
    return json(running({ state: "finished", running: false, done: 2, sizes: [] }));
  });
  try {
    const handle = startSizePass({ timer: { set: (fn) => setTimeout(fn, 0), clear: (h) => clearTimeout(h) } });
    await handle.promise;
    const poll = asked.find((a) => a.startsWith("GET"));
    assert.match(poll, /seen=1/, "the first poll is told to skip the size the POST already handed over");
  } finally {
    restore();
  }
});

test("appending a late clip joins the running pass rather than starting another", async () => {
  const seen = [];
  const posts = [];
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") {
      posts.push(body(options));
      // The server answers a join with the same job id and the pass's running totals.
      return json(running({ done: posts.length, joined: true, sizes: [{ link: "b", size: 2, probed: true }] }));
    }
    return json(running());
  });
  try {
    const handle = startSizePass({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await settle(20);
    await handle.append(["b"]);

    assert.deepEqual(posts[1], { links: ["b"] }, "the late clip is named, not the whole grid");
    assert.equal(seen.length, 2, "and the page is told what the pass measured");
    handle.abandon();
  } finally {
    restore();
  }
});

test("an append that lands on a different pass is ignored rather than followed", async () => {
  const seen = [];
  let posts = 0;
  const { restore } = stubFetch(({ method }) => {
    if (method === "POST") {
      posts += 1;
      // The pass this page was following has been forgotten and another one started in its place.
      return posts === 1 ? json(running({ done: 1 })) : json(running({ job: "other", done: 9 }));
    }
    return json(running());
  });
  try {
    const handle = startSizePass({ onSnapshot: (s) => seen.push(s), timer: frozenTimer() });
    await settle(20);
    await handle.append(["b"]);
    assert.equal(seen.length, 1, "the page doesn't start drawing somebody else's pass");
    handle.abandon();
  } finally {
    restore();
  }
});

test("an append with nothing in it asks for nothing", async () => {
  const { asked, restore } = stubFetch(() => json(running()));
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    await settle(20);
    await handle.append([]);
    assert.equal(asked.filter((a) => a.startsWith("POST")).length, 1, "only the pass itself was asked for");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a burst of late clips costs one request, not one per clip", async () => {
  const posts = [];
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") posts.push(body(options));
    return json(running({ joined: true }));
  });
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    await settle(20);
    // What a link walk actually does: every disguised clip it settles arrives in one snapshot, and
    // each one needs measuring.
    await Promise.all(["a", "b", "c", "d", "e"].map((link) => handle.append([link])));

    const appends = posts.slice(1);
    assert.equal(appends.length, 1, "five clips, one request");
    assert.deepEqual(appends[0], { links: ["a", "b", "c", "d", "e"] }, "and every clip is named in it");
    handle.abandon();
  } finally {
    restore();
  }
});

test("asking for the whole grid while a pass runs re-scans it", async () => {
  const posts = [];
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") posts.push(body(options));
    return json(running({ joined: true }));
  });
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    await settle(20);
    // A page that has just re-read the grid asks the server for whatever became owed since the pass
    // queued its targets. An empty body is how that question is asked.
    await handle.append(null);

    assert.deepEqual(posts.slice(1), [{}], "the re-scan is sent rather than dropped");
    handle.abandon();
  } finally {
    restore();
  }
});

test("a whole-grid re-scan supersedes the clips still waiting to be sent", async () => {
  const posts = [];
  const { restore } = stubFetch(({ method, options }) => {
    if (method === "POST") posts.push(body(options));
    return json(running({ joined: true }));
  });
  try {
    const handle = startSizePass({ timer: frozenTimer() });
    await settle(20);
    const clips = handle.append(["a", "b"]);
    const rescan = handle.append(null);
    await Promise.all([clips, rescan]);

    assert.deepEqual(posts.slice(1), [{}], "one request, and it asks for everything the grid owes");
    handle.abandon();
  } finally {
    restore();
  }
});
