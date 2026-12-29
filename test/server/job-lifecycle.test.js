import { test } from "node:test";
import assert from "node:assert/strict";

import { createJobLifecycle } from "../../src/jobs/job-lifecycle.js";

test("shutdown waits for a cancelled job that is still unwinding", async () => {
  let release;
  const settled = new Promise((resolve) => {
    release = resolve;
  });
  const job = { id: "j1", state: "cancelled", settled };
  const lifecycle = createJobLifecycle({
    store: { all: () => [job] },
    isRunning: (candidate) => candidate.state === "running",
    cancel: () => {},
    log: { info: () => {} },
    noun: "fetches",
  });

  let finished = false;
  const stopping = lifecycle.shutdownJobs().then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false, "a cancelled state does not mean cleanup has finished");

  release();
  await stopping;
  assert.equal(finished, true);
});
