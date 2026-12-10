// The shared machinery for following a server-side job from the browser.
//
// A profile scrape and a download batch both run on the server's clock (see
// src/jobs/job-store.js), so the page is only a *viewer* of them: it opens a stream, reads
// newline-delimited events, and can stop the job by name rather than merely dropping its own
// connection. Both endpoints answer that way, and the plumbing that isn't about clips is
// identical — which is what this module owns.
//
// A handle exposes three things:
//   `ready`   — resolves the moment the server's first line arrives, so the caller can capture
//               the job id (needed to stop *this* job) and decide whether there's anything to
//               draw. A caller that's waiting on `ready` to show progress must not hang if the
//               work throws before any line lands, so every failure path settles it too.
//   `promise` — resolves with the outcome once the whole job is over.
//   `cancel`  — stops the job on the server, not just this view of it.
//
// What stays with each caller is the part that actually differs: what the events mean, and what
// counts as the job's outcome.

import { readNdjson } from "./ndjson.js";

/**
 * `path` is the endpoint both the stream and the cancel live on ("/download", "/profile").
 * `onEvent` is called for every stream line, after the job id has been captured, so the caller
 * can drive a progress display.
 */
export function createJobStream({ path, onEvent }) {
  const controller = new AbortController();
  let jobId = "";
  // Set when the caller walked away on purpose (`abandon`), which is how a stream that ends early
  // is told apart from one the network dropped.
  let detached = false;

  let settlePromise;
  const promise = new Promise((resolve) => (settlePromise = resolve));
  let settleReady;
  const ready = new Promise((resolve) => (settleReady = resolve));

  /**
   * Opens the job stream without starting a job: `path?job=<id>` when the id is known, or bare
   * `path` to attach to whichever job is running. Used to rejoin a job this page didn't start.
   */
  const open = (id = jobId) =>
    fetch(`${path}${id ? `?job=${encodeURIComponent(id)}` : ""}`, { method: "get", signal: controller.signal });

  /**
   * Reads `response` to the end, calling `onRecord(event)` for each line.
   * Resolves when the stream ends; the caller decides what the outcome is from whatever it folded
   * together while reading.
   */
  const read = (response, onRecord) =>
    readNdjson(response, (event) => {
      // Every line carries the job id, and the first is the earliest point it's known — which is
      // when the caller can store it, so it can stop this exact job on the server.
      if (event.job) jobId = event.job;
      onRecord(event);
      onEvent?.(event);
    });

  /** Tells the caller the stream is attached, with whatever extra fields it needs to draw. */
  const attached = (payload) => settleReady({ status: "attached", job: jobId, ...payload });

  const fail = (message) => {
    settleReady({ status: "error", message });
    return { status: "error", message };
  };

  /** The job finished and the server has forgotten it: nothing to report, nothing to draw. */
  const gone = () => {
    settleReady({ status: "gone" });
    return { status: "gone" };
  };

  /**
   * The server refused to start this job because another one is already running. Distinct from
   * `fail` because the caller must not show a stream error for it — the other job is healthy, and
   * the honest message is "wait for that one".
   */
  const busy = () => {
    settleReady({ status: "busy" });
    return { status: "busy" };
  };

  /**
   * There was no job to attach to. Like `busy`, this is a normal state rather than a failure, so it
   * settles quietly and the caller draws an idle page instead of an error.
   */
  const idle = () => {
    settleReady({ status: "idle" });
    return { status: "idle" };
  };

  /** Settles both halves as cancelled, carrying whatever counts the caller has so far. */
  const cancelled = (extra) => {
    settleReady({ status: "cancelled", ...extra });
    return { status: "cancelled", ...extra };
  };

  /**
   * Detaches from the job without stopping it on the server: drops this view's stream and records
   * that the caller walked away rather than the connection failing.
   *
   * A page that joined a job it didn't start is only a viewer of it, so "stop" has to mean "stop
   * watching" — otherwise a second tab's Cancel would kill a read the first tab is waiting on.
   */
  const abandon = () => {
    detached = true;
    controller.abort();
  };

  /** True once this view has abandoned the job, so a dropped stream reads as a walk-away. */
  const wasAbandoned = () => detached;

  const cancel = async () => {
    if (!jobId) {
      // The job's id hasn't arrived yet, so there's nothing to address by name. Dropping the
      // connection is all that's left; the job is a few milliseconds old at this point.
      controller.abort();
      return;
    }
    try {
      await fetch(`${path}?job=${encodeURIComponent(jobId)}`, { method: "delete" });
    } catch {
      controller.abort(); // Server unreachable; at least stop watching it.
    }
  };

  return {
    controller,
    /** The job id as currently known — "" until the server's first line arrives. */
    jobId: () => jobId,
    open,
    read,
    attached,
    fail,
    gone,
    busy,
    idle,
    cancelled,
    abandon,
    wasAbandoned,
    /** Starts the work and resolves `promise` with whatever it returns. */
    run: (work) => {
      work().then(settlePromise, (error) => {
        // Both halves have to settle: a caller awaiting `ready` to decide whether to show
        // progress would otherwise hang forever on a throw before the first line arrived.
        const outcome = fail(error?.message || String(error));
        settlePromise(outcome);
      });
    },
    handle: { promise, ready, cancel, abandon, isAbandoned: wasAbandoned },
  };
}
