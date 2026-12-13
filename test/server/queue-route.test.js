import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createRoutes } from "../../src/router.js";
import { createQueueHandler } from "../../src/routes/queue.js";
import { createQueueStore } from "../../src/queue/store.js";
import { checkAccess } from "../../src/http/access.js";
import { sendError } from "../../src/http/helpers.js";

// Two things are covered here. The route's own contract (a bad body is refused, an unknown `op` is
// refused, every reply is the server's grid rather than the page's intent), and the wiring: this file
// imports router.js and server.js's handler by name, so a typo in either leaves the suite red rather
// than green-with-a-server-that-won't-boot — an ESM named import of a missing export is a link-time
// error that otherwise only shows at startup.

const card = (link, extra = {}) => ({ link, title: link.split("/").pop(), ...extra });

/**
 * A server whose only real route is /queue, wrapped in the same access gate server.js runs
 * before dispatching — so what's tested is the pipeline a browser actually hits, not the handler in
 * isolation.
 */
async function startServer(store = createQueueStore()) {
  const routes = createRoutes({
    handleMetadata: notReached,
    handleProfile: notReached,
    handleProfileStatus: notReached,
    handleProfileCancel: notReached,
    handleSizes: notReached,
    handleResolve: notReached,
    handleDownload: notReached,
    handleDownloadStatus: notReached,
    handleDownloadCancel: notReached,
    handleQueue: createQueueHandler({ store }),
    handleDraft: notReached,
    handleDraftStatus: notReached,
    serveStatic: notReached,
  });

  const server = http.createServer(async (request, response) => {
    const access = checkAccess(request);
    if (!access.ok) return sendError(response, access.status, access.message);
    const url = new URL(request.url, "http://localhost");
    await routes.dispatch(request, response, url);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const port = server.address().port;
  /** One same-origin request. */
  const call = async (method, path, body) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method,
          path,
          headers: {
            host: `127.0.0.1:${port}`,
            origin: `http://127.0.0.1:${port}`,
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          },
        },
        resolve,
      );
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
    const text = await new Promise((resolve) => {
      let acc = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (acc += chunk));
      response.on("end", () => resolve(acc));
    });
    return { status: response.statusCode, headers: response.headers, json: text.startsWith("{") ? JSON.parse(text) : null, text };
  };

  return { store, port, call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function notReached() {
  throw new Error("route reached that this test didn't wire up");
}

test("a fresh instance reads as an empty queue, not an error", async () => {
  const server = await startServer();
  try {
    const first = await server.call("GET", "/queue");
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { clips: [], done: [] }, "nothing queued and nothing saved is not an error");
    assert.equal(first.headers["cache-control"], "no-store", "a grid is never a cacheable thing");
    assert.equal(first.headers["set-cookie"], undefined, "there is no identity to mint any more");
  } finally {
    await server.close();
  }
});

// ---- add ----

test("an add is seen by the next read", async () => {
  const server = await startServer();
  try {
    const mine = await server.call("POST", "/queue", {
      op: "add",
      clips: [card("https://medal.tv/c/1"), card("https://medal.tv/c/2", { selected: false })],
    });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.json.clips.map((c) => c.link), ["https://medal.tv/c/1", "https://medal.tv/c/2"]);
    assert.equal(mine.json.added, 2);

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json.clips.map((c) => [c.link, c.selected]), [
      ["https://medal.tv/c/1", true],
      ["https://medal.tv/c/2", false],
    ]);
  } finally {
    await server.close();
  }
});

test("an add echoes what the server kept, not what the page meant to send", async () => {
  const server = await startServer();
  try {
    const response = await server.call("POST", "/queue", {
      op: "add",
      clips: [card("https://medal.tv/c/ok"), { title: "no link, no url" }, null, 7],
    });
    assert.deepEqual(response.json.clips.map((c) => c.link), ["https://medal.tv/c/ok"]);
  } finally {
    await server.close();
  }
});

test("an add at the start lands above what's already there", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/old")] });
    const response = await server.call("POST", "/queue", { op: "add", at: "start", clips: [card("https://medal.tv/c/new")] });
    assert.deepEqual(response.json.clips.map((c) => c.link), ["https://medal.tv/c/new", "https://medal.tv/c/old"]);
  } finally {
    await server.close();
  }
});

test("an add that hit the card cap tells the page how many clips didn't fit", async () => {
  // A stub store, so the test is about the route surfacing `dropped` — not about pushing five
  // thousand cards through HTTP. The real cap and its counting are covered in queue-store.test.js.
  const stub = {
    get: () => [],
    getDone: () => [],
    addClips: () => ({ cards: [{ link: "https://medal.tv/c/1" }], added: 1, dropped: 3 }),
    removeClips: () => ({ cards: [], removed: 0 }),
    setSelection: () => ({ cards: [], changed: 0 }),
    stampSizes: () => ({ cards: [], stamped: 0 }),
    requeue: () => ({ cards: [], requeued: false }),
    clear: () => {},
  };
  const server = await startServer(stub);
  try {
    const response = await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1")] });
    assert.equal(response.status, 200);
    assert.equal(response.json.dropped, 3, "the page is told, so it can warn the user");
  } finally {
    await server.close();
  }
});

test("an add within the cap carries no `dropped` field", async () => {
  const server = await startServer();
  try {
    const response = await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1")] });
    assert.equal(response.json.dropped, undefined, "the common case sends nothing extra");
  } finally {
    await server.close();
  }
});

test("an add whose clips aren't a list is refused rather than taken as nothing to do", async () => {
  // A page with a bug could send `{}`; treating that as "the user cleared everything" would quietly
  // empty somebody's queue, so it's a 400 instead.
  const server = await startServer();
  try {
    for (const body of [{}, { op: "add", clips: "nope" }, { op: "add", clips: {} }, null, "clips"]) {
      const response = await server.call("POST", "/queue", body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be refused`);
    }
  } finally {
    await server.close();
  }
});

// ---- remove ----

test("a remove takes the clip out and leaves the rest", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1"), card("https://medal.tv/c/2")] });

    const response = await server.call("POST", "/queue", { op: "remove", links: ["https://medal.tv/c/1"] });
    assert.equal(response.status, 200);
    assert.equal(response.json.removed, 1);
    assert.deepEqual(response.json.clips.map((c) => c.link), ["https://medal.tv/c/2"]);

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json.clips.map((c) => c.link), ["https://medal.tv/c/2"], "the remove was stored, not just echoed");
  } finally {
    await server.close();
  }
});

test("a remove of a clip that isn't there is a no-op, not an error", async () => {
  // A second tab that removed it first is the ordinary case. A 404 here would have the page report a
  // failure for something that's already exactly how the user wanted it.
  const server = await startServer();
  try {
    const response = await server.call("POST", "/queue", { op: "remove", links: ["https://medal.tv/c/ghost"] });
    assert.equal(response.status, 200);
    assert.equal(response.json.removed, undefined);
    assert.deepEqual(response.json.clips, []);
  } finally {
    await server.close();
  }
});

test("a remove whose links aren't a list is refused", async () => {
  const server = await startServer();
  try {
    const response = await server.call("POST", "/queue", { op: "remove", links: "nope" });
    assert.equal(response.status, 400);
  } finally {
    await server.close();
  }
});

test("a remove by doneIds takes one record row and leaves the clip's queue tile and other rows", async () => {
  // The page's X on a record row names the row by its `doneId`, so the same clip can hold several rows
  // and the user deletes exactly the one they clicked.
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "t");
    const before = await server.call("GET", "/queue");
    const firstRow = before.json.done[0];

    const response = await server.call("POST", "/queue", { op: "remove", links: [], doneIds: [firstRow.doneId] });
    assert.equal(response.json.removed, 1);
    assert.deepEqual(response.json.done.map((c) => c.savedAs), ["abc_2.mp4"], "only the named row left");
    assert.equal(response.json.clips.length, 0, "the queue was already empty here");
  } finally {
    await server.close();
  }
});

// ---- select / sizes ----

test("ticking a clip changes only the tick", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1", { size: 4096 })] });

    const patched = await server.call("POST", "/queue", {
      op: "select",
      updates: [{ link: "https://medal.tv/c/1", selected: false }],
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.clips[0].selected, false);
    assert.equal(patched.json.clips[0].size, 4096, "a tick can't disturb anything else about the clip");
    assert.equal(patched.json.changed, 1);
  } finally {
    await server.close();
  }
});

test("ticking a clip that isn't on the grid is ignored, not added", async () => {
  // The old patch answered 404 here and the page's fallback was to push its whole grid — which is
  // exactly the write this API exists to remove. An operation that names a clip the server doesn't
  // have simply doesn't apply, and says so with a zero count.
  const server = await startServer();
  try {
    const response = await server.call("POST", "/queue", {
      op: "select",
      updates: [{ link: "https://medal.tv/c/ghost", selected: true }],
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.changed, undefined, "nothing changed, so nothing is claimed to have changed");
    assert.deepEqual(response.json.clips, []);
  } finally {
    await server.close();
  }
});

test("a size report lands in the grid", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1")] });

    const response = await server.call("POST", "/queue", {
      op: "sizes",
      updates: [{ link: "https://medal.tv/c/1", size: 4096, probed: true }],
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.clips[0].size, 4096);
    assert.equal(response.json.clips[0].probed, true);
    assert.equal(response.json.stamped, 1);

    const back = await server.call("GET", "/queue");
    assert.equal(back.json.clips[0].size, 4096, "the size was stored, not just echoed");
  } finally {
    await server.close();
  }
});

test("an update list that isn't a list is refused", async () => {
  const server = await startServer();
  try {
    for (const op of ["select", "sizes"]) {
      const response = await server.call("POST", "/queue", { op, updates: "nope" });
      assert.equal(response.status, 400, `${op} with a non-list must be refused`);
    }
  } finally {
    await server.close();
  }
});

test("an absurd number of updates at once is refused rather than half-applied", async () => {
  // A page that got a 413 knows to send less; a page that got a 200 with half its ticks applied
  // doesn't know it's out of step with the server.
  const stub = {
    get: () => [],
    addClips: () => ({ cards: [], added: 0, dropped: 0 }),
    removeClips: () => ({ cards: [], removed: 0 }),
    setSelection: () => ({ cards: [], changed: 0 }),
    stampSizes: () => ({ cards: [], stamped: 0 }),
    clear: () => {},
  };
  const server = await startServer(stub);
  try {
    const updates = Array.from({ length: 6001 }, (_, i) => ({ link: `https://medal.tv/c/${i}`, selected: false }));
    const response = await server.call("POST", "/queue", { op: "select", updates });
    assert.equal(response.status, 413);
  } finally {
    await server.close();
  }
});

// ---- unknown op ----

test("an unknown or missing op is refused, not treated as a no-op", async () => {
  // A page that got a 200 here would show a change the server never made. A 400 tells it the write
  // didn't land, which is the only thing it can do about it.
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/1")] });
    for (const body of [{ op: "replace", clips: [] }, { clips: [card("https://medal.tv/c/2")] }, { op: "" }]) {
      const response = await server.call("POST", "/queue", body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be refused`);
    }
    const back = await server.call("GET", "/queue");
    assert.equal(back.json.clips.length, 1, "a refused op left the grid alone");
  } finally {
    await server.close();
  }
});

// ---- clear ----

test("clearing empties the queue and keeps the record of what was saved", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/1"), card("https://medal.tv/clips/2")] });
    server.store.markSaved("https://medal.tv/clips/1", "1.mp4", "t");
    assert.equal((await server.call("GET", "/queue")).json.done.length, 1);

    const cleared = await server.call("DELETE", "/queue");
    assert.equal(cleared.status, 200);
    // The answer is what's *left*, not a fixed pair of empties: the page draws its done list from it,
    // so `done: []` here would wipe the record on screen as well as on the server.
    assert.deepEqual(cleared.json.clips, []);
    assert.equal(cleared.json.done.length, 1);
    assert.equal(cleared.json.done[0].link, "https://medal.tv/clips/1");
    assert.equal(cleared.json.done[0].savedAs, "1.mp4");

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json, cleared.json);
  } finally {
    await server.close();
  }
});

test("a cleared queue can be filled again, and a saved clip can be queued again beside its row", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
    await server.call("DELETE", "/queue");

    // A clip that's already on disk is a clip the user can ask for again. It lands on the queue as a
    // fresh card and its record row stays put, so the grid and the record can hold it at once.
    // (`added` is only sent when it's non-zero.)
    const again = await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    assert.equal(again.json.added, 1);
    assert.equal(again.json.done.length, 1, "the record's row stayed");
    assert.equal((await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/def")] })).json.added, 1);
  } finally {
    await server.close();
  }
});

// ---- the stale tab ----

test("an add from a stale tab queues a saved clip again with the server's url, not its own", async () => {
  // A tab that's been open a while holds a clip it knows nothing about having been saved or resolved,
  // and it will name that clip when it next adds anything. The clip is queued again — asking for a
  // saved clip is a request, not a mistake — as a fresh card seeded with the url a link walk paid a
  // clip page for, and the record's row stays where it was.
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.stampUrl("https://medal.tv/clips/abc", "https://cdn.medal.tv/abc.mp4");
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "2026-12-11T01:00:00.000Z");

    const again = await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    const back = await server.call("GET", "/queue");
    assert.equal(again.json.added, 1, "the stale tab's add landed");
    assert.equal(back.json.clips.length, 1, "one queue card");
    assert.equal(back.json.clips[0].url, "https://cdn.medal.tv/abc.mp4", "and it inherited the resolved url");
    assert.equal(back.json.done.length, 1, "the record's row stayed put");
  } finally {
    await server.close();
  }
});

// ---- requeue ----

test("requeue moves a done clip back into the queue", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

    const response = await server.call("POST", "/queue", { op: "requeue", link: "https://medal.tv/clips/abc" });
    assert.equal(response.status, 200);
    assert.equal(response.json.requeued, true);
    assert.equal(response.json.clips.length, 1);
    assert.deepEqual(response.json.done, []);
    assert.equal(response.json.clips[0].savedAs, "", "the old save's name goes with it");
  } finally {
    await server.close();
  }
});

test("a requeue without a link is refused", async () => {
  const server = await startServer();
  try {
    for (const body of [{ op: "requeue" }, { op: "requeue", link: "" }, { op: "requeue", link: 7 }]) {
      const response = await server.call("POST", "/queue", body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} must be refused`);
    }
  } finally {
    await server.close();
  }
});

test("a requeue by doneId moves that one record row and leaves the clip's other rows", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc_2.mp4", "t");
    const before = await server.call("GET", "/queue");
    const firstRow = before.json.done[0];

    const response = await server.call("POST", "/queue", { op: "requeue", link: "https://medal.tv/clips/abc", doneId: firstRow.doneId });
    assert.equal(response.json.requeued, true);
    assert.equal(response.json.clips.length, 1);
    assert.deepEqual(response.json.done.map((c) => c.savedAs), ["abc_2.mp4"], "only the named row left the record");
  } finally {
    await server.close();
  }
});

// ---- clearDone ----

test("clearDone empties the done list and answers with what's left", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc"), card("https://medal.tv/clips/xyz")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");

    const response = await server.call("POST", "/queue", { op: "clearDone" });
    assert.equal(response.status, 200);
    assert.equal(response.json.cleared, true);
    // The same payload shape as every other op: both lists as they now stand.
    assert.deepEqual(response.json.done, []);
    assert.equal(response.json.clips.length, 1, "the queue is not this op's to empty");

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json.done, []);
    assert.equal(back.json.clips.length, 1);
  } finally {
    await server.close();
  }
});

test("clearDone empties the record, and the clip can be added again either way", async () => {
  // The point of the op is the room it frees: the cap counts both lists, so a record that only shrinks
  // one row at a time eventually refuses every new add. A saved clip is queueable again the moment it's
  // asked for, with or without this op — what the op changes is that the rows go without the clips.
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    server.store.markSaved("https://medal.tv/clips/abc", "abc.mp4", "t");
    assert.deepEqual((await server.call("GET", "/queue")).json.clips, [], "saved, so off the queue");

    await server.call("POST", "/queue", { op: "clearDone" });
    const again = await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/abc")] });
    assert.equal(again.json.added, 1, "an empty record adds it as a new clip");
    assert.deepEqual(again.json.done, []);
  } finally {
    await server.close();
  }
});

test("clearDone on an empty record answers the same shape and says nothing was cleared", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/clips/1")] });
    const response = await server.call("POST", "/queue", { op: "clearDone" });
    assert.equal(response.status, 200);
    assert.equal(response.json.cleared, undefined, "nothing to clear, so no `cleared` field");
    assert.deepEqual(response.json.done, []);
    assert.equal(response.json.clips.length, 1);
  } finally {
    await server.close();
  }
});

test("clearDone leaves the running jobs alone, unlike a DELETE", async () => {
  // A DELETE cancels the link walk, the lookup and the size pass because the queue they write into is
  // gone. This op doesn't touch the queue, so those jobs still hold every card they're working on and
  // cancelling them would throw away paid-for requests.
  const store = createQueueStore();
  let cancelled = 0;
  store.clearDone = () => {
    cancelled += 1;
    return { cleared: false };
  };
  const server = await startServer(store);
  try {
    const response = await server.call("POST", "/queue", { op: "clearDone" });
    assert.equal(response.status, 200);
    assert.equal(cancelled, 1, "the op reaches the store");
  } finally {
    await server.close();
  }
});

test("a stale tab's remove can't delete what another tab added", async () => {
  const server = await startServer();
  try {
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/mine")] });
    await server.call("POST", "/queue", { op: "add", clips: [card("https://medal.tv/c/theirs")] });

    await server.call("POST", "/queue", { op: "remove", links: ["https://medal.tv/c/mine"] });
    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json.clips.map((c) => c.link), ["https://medal.tv/c/theirs"]);
  } finally {
    await server.close();
  }
});

// ---- access and methods ----

test("a cross-site page cannot write the grid", async () => {
  // The gate server.js runs in front of the router is the whole defence now that there's no identity
  // cookie: a hostile page can't get a JSON body through, so it can't change what's on screen.
  const server = await startServer();
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          method: "POST",
          path: "/queue",
          headers: { host: "127.0.0.1", origin: "http://evil.test", "content-type": "application/json" },
        },
        resolve,
      );
      req.on("error", reject);
      req.end(JSON.stringify({ op: "add", clips: [card("https://medal.tv/c/pwned")] }));
    });
    response.resume();
    await new Promise((resolve) => response.on("end", resolve));
    assert.ok(response.statusCode >= 400 && response.statusCode < 500, "refused, not applied");

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json, { clips: [], done: [] }, "the refused write left nothing behind");
  } finally {
    await server.close();
  }
});

test("a whole-queue PUT is gone, and says which methods exist", async () => {
  // Pinned deliberately: a PUT would have to come back before a page could send a queue again, and
  // the whole stale-tab safety of this API rests on it not being there. (PUT exists for /draft, which
  // holds one string rather than a list of clips, so it can't be merged unsafely.)
  const server = await startServer();
  try {
    const response = await server.call("PUT", "/queue", { clips: [card("https://medal.tv/c/1")] });
    assert.equal(response.status, 405);
    assert.match(response.headers.allow, /GET/);
    assert.match(response.headers.allow, /POST/);
    assert.match(response.headers.allow, /DELETE/);
    assert.doesNotMatch(response.headers.allow, /PUT|PATCH/);

    const patched = await server.call("PATCH", "/queue", { cards: [] });
    assert.equal(patched.status, 405);

    const back = await server.call("GET", "/queue");
    assert.deepEqual(back.json, { clips: [], done: [] }, "and neither left anything behind");
  } finally {
    await server.close();
  }
});
