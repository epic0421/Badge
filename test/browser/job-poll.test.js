import { test } from "node:test";
import assert from "node:assert/strict";

import { createJobPoll, MAX_FAILURES } from "../../public/js/lib/job-poll.js";
import { watchServerJobs } from "../../public/js/lib/job-watch.js";

// The whole contract of polling: a snapshot is a complete answer, so a poll that is delayed, dropped
// or never sent costs nothing — the next one draws the same bar. These tests are about the loop that
// keeps asking, and about the three ways it stops.

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A timer that records what it was asked to schedule and never runs anything by itself. */
function fakeTimer() {
  const scheduled = [];
  return {
    scheduled,
    set(fn, ms) {
      const entry = { fn, ms, cleared: false, fired: false };
      scheduled.push(entry);
      return entry;
    },
    clear(entry) {
      if (entry) entry.cleared = true;
    },
    /** Runs the most recently scheduled callback that hasn't run yet. */
    async fire() {
      const entry = scheduled.toReversed().find((e) => !e.cleared && !e.fired);
      if (!entry) throw new Error("nothing left to fire");
      entry.fired = true;
      await entry.fn();
    },
    pending: () => scheduled.filter((e) => !e.cleared && !e.fired).length,
  };
}

/** A `fetch` that hands out `answers` in order, then repeats the last one. */
function scriptedFetch(answers) {
  const asked = [];
  let i = 0;
  const fetchImpl = async (url, init) => {
    asked.push({ url, method: (init?.method ?? "get").toUpperCase() });
    return typeof answers === "function" ? answers(asked.length, url) : answers[Math.min(i++, answers.length - 1)];
  };
  return { asked, fetchImpl };
}

const running = (over = {}) => ({ job: "j1", total: 4, done: 1, running: true, ...over });

test("the first answer is delivered, and the next one is scheduled", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running({ done: 2 }))]);
  const seen = [];

  createJobPoll({ path: "/download", onSnapshot: (s) => seen.push(s.done), fetchImpl, timer });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(seen, [2]);
  assert.deepEqual(asked.map((a) => a.url), ["/download"]);
  assert.equal(timer.pending(), 1, "it lines up the next poll");
  assert.equal(timer.scheduled.at(-1).ms, 1_500, "at the default interval");
});

test("a caller holding a fresh snapshot can wait an interval before the first poll", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running())]);

  createJobPoll({ path: "/download", fetchImpl, timer, startNow: false });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(asked, [], "nothing asked yet — the caller already has the answer");
  assert.equal(timer.pending(), 1);
});

test("each poll carries the job id the first answer named", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running({ job: "j7" })), json(running({ job: "j7", done: 2 }))]);

  const poll = createJobPoll({ path: "/download", fetchImpl, timer });
  await new Promise((r) => setImmediate(r));
  await timer.fire();

  assert.deepEqual(
    asked.map((a) => a.url),
    ["/download", "/download?job=j7"],
    "a bare first ask finds whichever job is running; after that the page names the one it's watching",
  );
  assert.equal(poll.jobId(), "j7");
});

test("`seen` is asked for before every request", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running({ count: 10 })), json(running({ count: 14 }))]);
  let held = 0;

  createJobPoll({ path: "/profile", fetchImpl, timer, seen: () => held, onSnapshot: (s) => (held = s.count) });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked.map((a) => a.url), ["/profile"], "nothing held yet, so nothing to say");

  await timer.fire();
  assert.deepEqual(
    asked.map((a) => a.url),
    ["/profile", "/profile?job=j1&seen=10"],
    "the caller's count goes back out, so the server sends only the rest",
  );
});

test("a poll that gets no answer is retried rather than treated as the end", async () => {
  const timer = fakeTimer();
  const fetchImpl = () => Promise.reject(new Error("offline"));
  const ended = [];

  createJobPoll({ path: "/download", fetchImpl, timer, onEnd: (e) => ended.push(e.status) });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(ended, [], "one failed request is not a verdict");
  assert.equal(timer.pending(), 1, "and it lines up another try");
});

test("a server that stays unreachable ends the watch as lost", async () => {
  const timer = fakeTimer();
  const fetchImpl = () => Promise.reject(new Error("offline"));
  const ended = [];

  createJobPoll({ path: "/download", fetchImpl, timer, maxFailures: 3, onEnd: (e) => ended.push(e.status) });
  for (let i = 0; i < 10 && !ended.length; i += 1) {
    await new Promise((r) => setImmediate(r));
    if (timer.pending()) await timer.fire();
  }

  assert.deepEqual(ended, ["lost"]);
  assert.equal(timer.pending(), 0, "and it stops asking");
});

test("a failure count that resets on a good answer never reaches the limit", async () => {
  const timer = fakeTimer();
  let n = 0;
  const fetchImpl = async () => (n++ % 2 ? Promise.reject(new Error("offline")) : json(running()));
  const ended = [];

  createJobPoll({ path: "/download", fetchImpl, timer, maxFailures: 2, onEnd: (e) => ended.push(e.status) });
  for (let i = 0; i < 6; i += 1) {
    await new Promise((r) => setImmediate(r));
    if (timer.pending()) await timer.fire();
  }

  assert.deepEqual(ended, [], "alternating failures are a flaky link, not a dead server");
});

test("a 404 ends the watch, because that job will never answer again", async () => {
  const timer = fakeTimer();
  const { fetchImpl } = scriptedFetch([json({ error: "No download is running." }, 404)]);
  const ended = [];

  createJobPoll({ path: "/download", fetchImpl, timer, onEnd: (e) => ended.push(e.status) });
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(ended, ["gone"]);
  assert.equal(timer.pending(), 0);
});

test("`running: false` ends the watch, and the last answer is handed to the caller", async () => {
  const timer = fakeTimer();
  const { fetchImpl } = scriptedFetch([json(running({ done: 3, running: false }))]);
  const ended = [];

  createJobPoll({ path: "/download", fetchImpl, timer, onEnd: (e) => ended.push(e) });
  await new Promise((r) => setImmediate(r));

  assert.equal(ended[0].status, "finished");
  assert.equal(ended[0].snapshot.done, 3);
  assert.equal(timer.pending(), 0);
});

test("stop() ends nothing and asks nothing further", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running())]);
  const ended = [];

  const poll = createJobPoll({ path: "/download", fetchImpl, timer, onEnd: (e) => ended.push(e.status) });
  await new Promise((r) => setImmediate(r));
  poll.stop();
  await new Promise((r) => setImmediate(r));

  assert.equal(timer.pending(), 0);
  assert.deepEqual(ended, [], "walking away is not the job ending");
  assert.equal(asked.length, 1);
});

test("refresh() asks now instead of on the next tick", async () => {
  const timer = fakeTimer();
  const { fetchImpl, asked } = scriptedFetch([json(running()), json(running({ done: 2 }))]);

  const poll = createJobPoll({ path: "/download", fetchImpl, timer });
  await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 1);

  poll.refresh();
  await new Promise((r) => setImmediate(r));
  assert.equal(timer.scheduled.at(-1).ms, 0, "scheduled with no wait");
  await timer.fire();

  assert.equal(asked.length, 2, "asked again straight away");
});

test("a slow answer can't overlap with the next poll", async () => {
  const timer = fakeTimer();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let asked = 0;
  const fetchImpl = async () => {
    asked += 1;
    await gate;
    return json(running());
  };

  const poll = createJobPoll({ path: "/download", fetchImpl, timer });
  await new Promise((r) => setImmediate(r));
  poll.refresh();
  poll.refresh();
  await new Promise((r) => setImmediate(r));

  assert.equal(asked, 1, "two refreshes while one is in flight ask once");
  release();
});

test("a hung poll reaches the failure budget instead of waiting forever", async () => {
  const timer = fakeTimer();
  const ended = [];
  createJobPoll({
    fetchImpl: () => new Promise(() => {}),
    timer,
    maxFailures: 1,
    requestTimeoutMs: 20,
    onEnd: (event) => ended.push(event.status),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(ended, ["lost"]);
});

test("a hung idle watch times out and schedules another look", async () => {
  const timer = fakeTimer();
  let calls = 0;
  watchServerJobs({
    fetchImpl: () => {
      calls += 1;
      return new Promise(() => {});
    },
    timer,
    requestTimeoutMs: 20,
    intervalMs: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, 1);
  assert.equal(timer.pending(), 1);
  await timer.fire();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, 2, "the next look happens after the deadline");
});

test("the default failure budget is long enough to ride out a restart", () => {
  // Eight polls at the default interval is ~12s: longer than a container takes to come back, short
  // enough that a server that's gone for good frees the page in well under a minute.
  assert.equal(MAX_FAILURES, 8);
});
