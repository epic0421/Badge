import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchFlow } from "../../public/js/app/fetch-flow.js";
import { createStore } from "../../public/js/lib/store.js";

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

test("a failed add boot probe stays unconfirmed and retries instead of unlocking", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = globalThis.fetch;
  let calls = 0;
  let answers = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response("down", { status: 503 });
    return json({ idle: true, running: false });
  };
  const flow = createFetchFlow({
    store: createStore({ fetching: false, saving: false, addRunning: false }),
    linksBox: { value: "" },
    ui: {
      onAddAnswer: () => {
        answers += 1;
      },
    },
  });
  try {
    await flow.resumeAdd();
    assert.equal(answers, 0, "a 503 is not a successful snapshot");
    t.mock.timers.tick(1_000);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2, "the failed boot probe is retried");
    assert.equal(answers, 1, "only the successful idle answer confirms the claim is over");
  } finally {
    flow.abortInFlight();
    flow.onQueueCleared();
    globalThis.fetch = previous;
  }
});
