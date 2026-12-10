import { test } from "node:test";
import assert from "node:assert/strict";

import { createJobStream } from "../../public/js/lib/job-stream.js";

/** An NDJSON Response whose body is `lines`, delivered in one chunk. */
const ndjsonResponse = (lines, status = 200) =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    status,
    headers: { "content-type": "application/x-ndjson" },
  });

/**
 * Installs a fake `fetch` for one test. `routes` maps "METHOD path" to a Response, or to a
 * function of the request. Returns the fetch stub plus the requests it saw.
 */
function stubFetch(routes) {
  const seen = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || "get").toUpperCase();
    const key = `${method} ${url}`;
    seen.push({ method, url, body: options.body });
    const handler = routes[key] ?? routes[key.split(" ")[0]];
    if (typeof handler === "function") return handler({ url, options });
    if (handler) return handler;
    throw new Error(`unexpected fetch: ${key}`);
  };
  return { seen, restore: () => (globalThis.fetch = previous) };
}

test("the job id from the first line is reported on `ready`", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({ "POST /job": ndjsonResponse([{ status: "snapshot", job: "abc123", count: 3 }]) });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      await stream.read(response, (event) => stream.attached({ count: event.count }));
      return { status: "done" };
    });

    assert.deepEqual(await stream.handle.ready, { status: "attached", job: "abc123", count: 3 });
    assert.equal(stream.jobId(), "abc123");
    assert.deepEqual(await stream.handle.promise, { status: "done" });
  } finally {
    api.restore();
  }
});

test("`ready` carries whatever extra fields the caller attaches", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({ "POST /job": ndjsonResponse([{ status: "snapshot", job: "j1" }]) });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      await stream.read(response, (event) => stream.attached({ count: 7, running: event.status === "snapshot" }));
      return { status: "done" };
    });

    assert.deepEqual(await stream.handle.ready, { status: "attached", job: "j1", count: 7, running: true });
  } finally {
    api.restore();
  }
});

test("every outcome settles `ready`, so a caller awaiting it can never hang", async () => {
  // The invariant that matters: a caller shows or skips its progress UI based on `ready`, so a
  // path that resolves `promise` without settling `ready` would strand the page.
  const cases = {
    fail: (stream) => stream.fail("nope"),
    gone: (stream) => stream.gone(),
    cancelled: (stream) => stream.cancelled({ ok: 1 }),
  };

  for (const [name, settle] of Object.entries(cases)) {
    const stream = createJobStream({ path: "/job" });
    const api = stubFetch({});
    try {
      stream.run(async () => settle(stream));
      const [ready, outcome] = await Promise.all([stream.handle.ready, stream.handle.promise]);
      assert.equal(ready.status, name === "fail" ? "error" : name, `${name} should settle ready`);
      assert.ok(outcome.status, `${name} should resolve the promise with an outcome`);
    } finally {
      api.restore();
    }
  }
});

test("a throw before the first line still settles both halves", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({});
  try {
    stream.run(async () => {
      throw new Error("the socket died");
    });

    assert.deepEqual(await stream.handle.ready, { status: "error", message: "the socket died" });
    assert.deepEqual(await stream.handle.promise, { status: "error", message: "the socket died" });
  } finally {
    api.restore();
  }
});

test("cancel addresses the job by id on the server", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({
    "POST /job": ndjsonResponse([{ status: "snapshot", job: "job-9" }]),
    "DELETE /job?job=job-9": new Response("{}", { status: 200 }),
  });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      await stream.read(response, (event) => stream.attached({ count: event.count }));
      return { status: "done" };
    });

    await stream.handle.ready;
    await stream.handle.cancel();
    assert.ok(
      api.seen.some((r) => r.method === "DELETE" && r.url === "/job?job=job-9"),
      "the running job should be stopped by name, not just by dropping the connection",
    );
  } finally {
    api.restore();
  }
});

test("cancel before the id is known just drops the connection", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({});
  try {
    stream.run(() => new Promise(() => {})); // never settles: the id never arrives
    await stream.handle.cancel();
    assert.equal(stream.controller.signal.aborted, true, "aborting is all that's left with no id");
    assert.deepEqual(api.seen, []);
  } finally {
    api.restore();
  }
});

test("cancel falls back to aborting when the server can't be reached", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({
    "POST /job": ndjsonResponse([{ status: "snapshot", job: "job-9" }]),
    "DELETE /job?job=job-9": () => {
      throw new Error("offline");
    },
  });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      await stream.read(response, (event) => stream.attached({ count: event.count }));
      return { status: "done" };
    });

    await stream.handle.ready;
    await stream.handle.cancel();
    assert.equal(stream.controller.signal.aborted, true, "at least stop watching it");
  } finally {
    api.restore();
  }
});

test("abandon drops the view without stopping the job on the server", async () => {
  const stream = createJobStream({ path: "/job" });
  // A stream that stays open until the view's own signal is aborted — i.e. a job that is genuinely
  // still running while this page watches it.
  const hanging = (lines, signal) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const line of lines) controller.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`));
          signal.addEventListener(
            "abort",
            () => controller.error(new DOMException("The user aborted a request.", "AbortError")),
            { once: true },
          );
        },
      }),
      { status: 200, headers: { "content-type": "application/x-ndjson" } },
    );

  const api = stubFetch({
    "POST /job": ({ options }) => hanging([{ status: "snapshot", job: "job-4" }], options.signal),
  });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      await stream.read(response, (event) => stream.attached({ count: 1 }));
      return { status: "lost", count: 1 };
    });

    await stream.handle.ready;
    assert.equal(stream.handle.isAbandoned(), false, "watching a job isn't abandoning it");

    stream.handle.abandon();

    assert.equal(stream.handle.isAbandoned(), true);
    assert.equal(stream.controller.signal.aborted, true, "this view's stream should close");
    assert.deepEqual(await stream.handle.promise, { status: "lost", count: 1 });
    assert.deepEqual(
      api.seen.filter((r) => r.method === "DELETE"),
      [],
      "a viewer that walked away must not stop the job it never started",
    );
  } finally {
    api.restore();
  }
});

test("`open` re-attaches by id, or to whatever is running with no id", async () => {
  const stream = createJobStream({ path: "/job" });
  const api = stubFetch({ "GET /job": ndjsonResponse([]), "GET /job?job=xyz": ndjsonResponse([]) });
  try {
    await stream.open("xyz");
    await stream.open();
    assert.deepEqual(
      api.seen.map((r) => r.url),
      ["/job?job=xyz", "/job"],
    );
  } finally {
    api.restore();
  }
});

test("onEvent sees every line, after the job id has been captured", async () => {
  const events = [];
  const stream = createJobStream({
    path: "/job",
    onEvent: (event) => events.push({ status: event.status, job: stream.jobId() }),
  });
  const api = stubFetch({
    "POST /job": ndjsonResponse([
      { status: "snapshot", job: "j7" },
      { status: "progress" },
      { status: "batch", job: "j7" },
    ]),
  });
  try {
    stream.run(async () => {
      const response = await fetch("/job", { method: "post", signal: stream.controller.signal });
      return stream.read(response, () => {});
    });

    await stream.handle.promise;
    assert.deepEqual(events, [
      { status: "snapshot", job: "j7" },
      { status: "progress", job: "j7" },
      { status: "batch", job: "j7" },
    ]);
  } finally {
    api.restore();
  }
});
