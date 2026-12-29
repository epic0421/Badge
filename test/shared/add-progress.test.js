import { test } from "node:test";
import assert from "node:assert/strict";

import { buildAddProgress } from "../../shared/add-progress.js";

test("add progress is shared by the server and browser", () => {
  assert.deepEqual(
    buildAddProgress({ phase: "resolving", urlsTotal: 10, urlsPending: 4, sizesTotal: 0, sizesPending: 0, added: 6 }),
    {
      status: "Looking up clip links…",
      caption: "Looking up clip links 6 of 10 · running on the server, safe to close this tab",
      fraction: 0.6,
    },
  );
  assert.deepEqual(
    buildAddProgress({ phase: "sizing", urlsTotal: 0, urlsPending: 0, sizesTotal: 0, sizesPending: 0, added: 6 }),
    {
      status: "Checking file sizes…",
      caption: "Checking file sizes 0 of 0 · running on the server, safe to close this tab",
      fraction: "indeterminate",
    },
  );
  assert.deepEqual(
    buildAddProgress({ phase: "reading", urlsTotal: 0, urlsPending: 0, sizesTotal: 0, sizesPending: 0, added: 1 }),
    {
      status: "Reading Medal links… 1 clip so far",
      caption: "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet",
      fraction: "indeterminate",
    },
  );
});
