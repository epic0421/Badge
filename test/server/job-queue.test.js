import { test } from "node:test";
import assert from "node:assert/strict";

import { drainQueue, stopAtLimit } from "../../src/jobs/job-queue.js";

const makeJob = (queue) => ({ id: "j1", queue, cursor: 0, results: [], aborted: false, stopped: null, startedAt: Date.now() });

test("a queue extended mid-drain is worked to its new end", async () => {
  const job = makeJob(["a", "b"]);
  const seen = [];
  const { status } = await drainQueue(job, job.queue, {
    limit: 1,
    worker: async (_index, item) => {
      seen.push(item);
      // The second tab's links arrive while the first item is still being worked.
      if (item === "b") job.queue.push("c");
    },
    maxMs: 1000,
    onStopped: () => {},
  });

  assert.equal(status, "finished");
  assert.deepEqual(seen, ["a", "b", "c"]);
});

test("the count limit is on items started, not on the queue's length", async () => {
  const job = makeJob(["a", "b", "c", "d"]);
  const seen = [];
  const log = { warn: () => {} };
  const { status } = await drainQueue(job, job.queue, {
    limit: 1,
    worker: async (_index, item) => seen.push(item),
    maxCount: 2,
    maxMs: 1000,
    // The real handler each job installs: naming the limit is `stopAtLimit`'s job, and it's what
    // makes the other workers leave through the `job.stopped` check.
    onStopped: (reason) => stopAtLimit(job, reason, log, "link fetch", job.queue.length),
  });

  assert.equal(status, "finished");
  assert.deepEqual(seen, ["a", "b"]);
  assert.equal(job.stopped, "count");
});

test("a worker that throws ends the drain rather than the process", async () => {
  const job = makeJob(["a", "b"]);
  const { status, error } = await drainQueue(job, job.queue, {
    limit: 1,
    worker: async () => {
      throw new Error("cdn exploded");
    },
    maxMs: 1000,
    onStopped: () => {},
  });

  assert.equal(status, "failed");
  assert.equal(error, "cdn exploded");
});

test("a cancelled job stops the drain without reporting a failure", async () => {
  const job = makeJob(["a", "b", "c"]);
  const { status } = await drainQueue(job, job.queue, {
    limit: 1,
    worker: async (_index, item) => {
      if (item === "a") job.aborted = true;
    },
    maxMs: 1000,
    onStopped: () => {},
  });

  assert.equal(status, "cancelled");
});

test("only the first worker to hit a limit gets to name it", () => {
  const job = makeJob([]);
  const logged = [];
  const log = { warn: (message, fields) => logged.push(fields.reason) };

  stopAtLimit(job, "time", log, "link fetch", 10);
  stopAtLimit(job, "count", log, "link fetch", 10);

  assert.equal(job.stopped, "time");
  assert.deepEqual(logged, ["time"]);
});
