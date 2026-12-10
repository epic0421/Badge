import { test } from "node:test";
import assert from "node:assert/strict";

import { runPool } from "../../src/utils/concurrency.js";

test("runPool never runs more workers than the limit", async () => {
  // A worker is a long-running loop that pulls from a shared cursor; runPool only decides how
  // many of those loops exist at once.
  let next = 0;
  let running = 0;
  let peak = 0;
  let handled = 0;

  const worker = async () => {
    while (next < 50) {
      next++;
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      handled++;
    }
  };

  await runPool(50, 6, worker);

  assert.equal(handled, 50);
  assert.ok(peak <= 6, `peak concurrency was ${peak}`);
});

test("runPool with fewer tasks than workers still drains the queue", async () => {
  let handled = 0;
  await runPool(2, 8, async () => {
    handled++;
  });
  assert.equal(handled, 2);
});

test("runPool with no tasks does nothing", async () => {
  let handled = 0;
  await runPool(0, 4, async () => {
    handled++;
  });
  assert.equal(handled, 0);
});
