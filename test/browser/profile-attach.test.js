import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { startProfileFetch, watchRunningProfile } from "../../public/js/app/profile.js";
import { PUBLIC_DIR } from "../../src/config.js";

/** The single JSON answer both profile endpoints give. */
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A timer that never fires, so a test can read `ready` without leaving a watch running. */
const frozenTimer = () => ({ set: () => ({}), clear: () => {} });

function stubFetch(handler) {
  const previous = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    asked.push(`${method} ${url}`);
    const result = handler({ method, url, options });
    if (result instanceof Promise) return result;
    return result ?? json({ job: "j1", state: "running", running: true, count: 0, clips: [], newClips: [] });
  };
  return { asked, restore: () => (globalThis.fetch = previous) };
}

// The ownership question main.js has to answer — "is this scrape mine to stop?" — turns entirely on
// the `joined` value these two entry points report. A `POST` is told the answer; a bare `GET` is
// not, because the server cannot tell a reload from a second tab. If the `GET` path reported
// `joined: false` rather than nothing at all, main.js would read the silence as "you started this"
// and a second tab's Clear button would cancel the first tab's read.

test("a POST that started the scrape is told so", async () => {
  const { restore } = stubFetch(() => json({ job: "j1", state: "running", running: true, count: 0, clips: [], newClips: [], joined: false }));
  try {
    const ready = await startProfileFetch("https://medal.tv/u/name", { timer: frozenTimer() }).ready;
    assert.equal(ready.joined, false);
    assert.equal(ready.job, "j1");
  } finally {
    restore();
  }
});

test("a POST that joined an existing scrape is told so", async () => {
  const { restore } = stubFetch(() => json({ job: "j1", state: "running", running: true, count: 4, clips: [], newClips: [], joined: true }));
  try {
    const ready = await startProfileFetch("https://medal.tv/u/name", { timer: frozenTimer() }).ready;
    assert.equal(ready.joined, true);
  } finally {
    restore();
  }
});

test("a bare GET reports no `joined` at all, rather than a misleading false", async () => {
  const { restore } = stubFetch(() => json({ job: "j1", state: "running", running: true, count: 4, clips: [], newClips: [] }));
  try {
    const ready = await watchRunningProfile({ timer: frozenTimer() }).ready;
    assert.equal(ready.status, "attached");
    // `undefined`, not `false`: main.js treats a definite `false` as the server's answer that this
    // page started the scrape, and only falls back to the tab's own claim when it wasn't told.
    assert.equal(ready.joined, undefined, "the server's silence must survive as silence");
  } finally {
    restore();
  }
});

test("a Cancel pressed during the start request still stops the scrape", async () => {
  // Same race as the download view: the button is live during the POST, but the id only exists once
  // the server answers, so a fast click used to be dropped and the scrape ran on.
  let releasePost;
  const postArrives = new Promise((resolve) => (releasePost = resolve));
  const previous = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const key = `${method} ${url.split("?")[0]}`;
    seen.push(key);
    if (key === "POST /profile") {
      await postArrives;
      return json({ job: "j7", state: "running", running: true, count: 0, clips: [], newClips: [], joined: false });
    }
    if (key === "DELETE /profile") return json({ job: "j7", state: "cancelled", running: false, count: 0, clips: [], newClips: [] });
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
  try {
    const scrape = startProfileFetch("https://medal.tv/u/name", { timer: frozenTimer() });
    await scrape.cancel(); // pressed while the POST is still in flight
    assert.ok(!seen.includes("DELETE /profile"), "nothing to stop yet — the id hasn't arrived");
    releasePost();
    await scrape.ready;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(seen.includes("DELETE /profile"), "the remembered cancel is sent once the id lands");
  } finally {
    globalThis.fetch = previous;
  }
});

test("a page that names a scrape that's been forgotten goes idle rather than adopting another", async () => {
  // Up to four scrapes run at once, so a 404 must not fall back to "whichever is running" — those
  // clips belong to a different profile, and filling the grid with them would look like a result.
  const { restore, asked } = stubFetch(({ url }) => (url.includes("job=") ? json({ error: "That profile fetch is finished and forgotten." }, 404) : null));
  try {
    const handle = watchRunningProfile({ job: "j9", timer: frozenTimer() });
    const ready = await handle.ready;
    assert.deepEqual(ready, { status: "idle" });
    assert.deepEqual(asked, ["GET /profile?job=j9"], "it asks only for the scrape it named");
    assert.deepEqual(await handle.promise, { status: "idle" });
  } finally {
    restore();
  }
});

test("a scrape that's already over is reported without a second request", async () => {
  const { restore, asked } = stubFetch(() => json({ job: "j1", state: "finished", running: false, count: 2, clips: ["a", "b"], newClips: [], username: "someone", note: "", error: "" }));
  try {
    const handle = watchRunningProfile({ job: "j1", timer: frozenTimer() });
    const ready = await handle.ready;
    assert.equal(ready.running, false, "the page is told there's nothing left to watch");

    const result = await handle.promise;
    assert.deepEqual(result, { status: "result", username: "someone", clips: ["a", "b"], note: "", error: "" });
    assert.equal(asked.length, 1, "a finished scrape is answered once, not polled");
  } finally {
    restore();
  }
});

test("cancel leaves the watch running so the page learns the scrape stopped", async () => {
  // Same reason as the download case: the terminal snapshot is the only thing that settles `promise`,
  // and stopping the poll at the same moment as the DELETE leaves the caller awaiting forever.
  let polls = 0;
  const { restore, asked } = stubFetch(({ method }) => {
    if (method === "DELETE") return json({ job: "j1", cancelled: true });
    polls += 1;
    return polls === 1
      ? json({ job: "j1", state: "running", running: true, count: 3, clips: [], newClips: [] })
      : json({ job: "j1", state: "cancelled", running: false, count: 3, clips: [], newClips: [] });
  });
  const stepping = { set: (fn) => setTimeout(fn, 0), clear: (h) => clearTimeout(h) };
  try {
    const handle = watchRunningProfile({ job: "j1", timer: stepping });
    await handle.ready;
    await handle.cancel();
    assert.deepEqual(await handle.promise, { status: "cancelled", count: 3 });
    assert.ok(asked.some((call) => call.startsWith("GET") && call.includes("job=j1")), "still asked about after the cancel");
  } finally {
    restore();
  }
});

// ---- releaseScrape: don't cancel a scrape this page only joined ----
//
// The wiring is checked against the source, as ./tab-bridge.test.js does. The bug: a Cancel pressed
// before the start request answered ran `releaseScrape` while `profileOwned` was still `false` — and a
// scrape this page *did* start is indistinguishable from one it merely joined until `ready` answers.
// Cancelling on that guess would stop a read the other tab is waiting on.

const FETCH = fs.readFileSync(path.join(PUBLIC_DIR, "js", "app", "fetch-flow.js"), "utf8");

test("releaseScrape decides ownership from the settled answer, not the pre-ready flag", () => {
  const start = FETCH.indexOf("function releaseScrape(");
  assert.notEqual(start, -1);
  const body = FETCH.slice(start, FETCH.indexOf("\n}", start) + 2);
  // It must not cancel synchronously on the possibly-stale `profileOwned` flag.
  assert.doesNotMatch(body, /if\s*\(\s*owned\s*\)\s*handle\.cancel\(\);/);
  // It must wait for `ready` and use ownsJob (the same rule watchScrape uses) before cancelling.
  assert.match(body, /handle\.ready[\s\S]*ownsJob\(/, "ownership is read from the settled answer");
  assert.match(body, /if\s*\(\s*mine\s*\)\s*handle\.cancel\(\);[\s\S]*else\s+handle\.abandon\(\);/);
});

test("releaseLinkWatch decides ownership the same way, and cleans the clips it strands", () => {
  const start = FETCH.indexOf("function releaseLinkWatch(");
  assert.notEqual(start, -1);
  const body = FETCH.slice(start, FETCH.indexOf("\n}", start) + 2);
  assert.doesNotMatch(body, /if\s*\(\s*linkOwned\s*\)\s*handle\.cancel\(\);/);
  assert.match(body, /handle\.ready[\s\S]*ownsJob\(/, "ownership is read from the settled answer");
  assert.match(body, /if\s*\(\s*mine\s*\)\s*handle\.cancel\(\);[\s\S]*else\s+handle\.abandon\(\);/);
  // Clips left without a link must stop saying "getting link…" — no walk this page is following is
  // going to answer them — and their sizes close out so the summary stops promising a total that
  // isn't coming. They are *not* marked failed: the next load chases them again, which is the whole
  // point of the three-valued answer.
  assert.match(body, /setLinksWaiting\(stranded, false\)/);
  // ...and the closed-out sizes go to the server, which is what keeps them closed out across a reload.
  assert.match(body, /grid\.reportSizes\(stranded\)/);
});
