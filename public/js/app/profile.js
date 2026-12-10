// Reading a profile as a resumable server job.
//
// A profile read used to be one blocking `POST /profile` that answered with every clip at the very
// end. Reload the tab halfway through a big profile and everything collected so far was gone. So
// the scrape now runs as a job on the server's clock (see src/jobs/profile-jobs.js), exactly like
// a download: it streams clips as it reads them, and the finished result is kept for a while.
//
// This module is the reader half. `startProfileFetch` begins a scrape and reads its stream, calling
// `onEvent` for every stream line so the caller can drop clips into the collection as they land and
// finalise when the scrape ends. The stream plumbing — the fetch, the job id, the cancel-by-id — is
// shared with the download reader (see ../lib/job-stream.js).
//
// The stream lines (see src/routes/profile.js for the server side):
//   { status: "snapshot",  job, url, state, count, clips }    // first line, always
//   { status: "progress",  job, count, newClips }              // a page of clips just landed
//   { status: "result",    job, username, clips, note, error } // finished; full sorted list
//   { status: "cancelled", job, count }                        // stopped by the user

import { createJobStream } from "../lib/job-stream.js";

/**
 * Starts scraping `url` and reads the job's stream.
 *
 * Returns a handle:
 *   `promise` resolves once the scrape is over:
 *     { status: "result", username, clips, note, error } — the finished profile.
 *     { status: "cancelled", count }                     — the user hit Cancel.
 *     { status: "error", message }                       — the server refused before starting.
 *     { status: "lost", count }                          — the stream dropped; the scrape is
 *                                                          probably still running server-side.
 *   `ready` resolves as soon as the server answers, with { status, job, state, count, running } —
 *     the job id has to be captured the moment it's known, so the page can stop this exact scrape
 *     on the server, and `running` says whether there's actually still something to watch.
 *   `cancel` stops the scrape on the server, not just this view of it.
 *
 * `onEvent(event)` is called for each stream line, so the caller can add clips as they arrive.
 */
export function startProfileFetch(url, { onEvent } = {}) {
  const view = createJobStream({ path: "/profile", onEvent });
  let count = 0;
  let outcome;

  view.run(async () => {
    let response;
    try {
      response = await fetch("/profile", {
        method: "post",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
        signal: view.controller.signal,
      });
    } catch (error) {
      if (error.name === "AbortError") return view.cancelled({ count });
      return view.fail(error?.message || "Couldn't reach the server.");
    }

    if (!response.ok || !response.body) {
      return view.fail(await response.text().catch(() => `HTTP ${response.status}`));
    }

    await view.read(response, (event) => {
      if (typeof event.count === "number") count = event.count;
      // The first line is the snapshot, and the earliest point the job id is known — which is
      // when the caller can store it so it can stop this scrape on the server. `running` tells a
      // page that came back to a finished scrape to skip the progress UI: the stream ends a line
      // later.
      view.attached({
        state: event.state,
        count,
        running: event.status === "snapshot" ? event.state === "running" : true,
      });
      // A terminal line is also the promise's answer; snapshot and progress lines only go to the
      // caller, for drawing the collection as it fills.
      if (event.status === "result") outcome = { status: "result", ...stripJob(event) };
      else if (event.status === "cancelled") outcome = { status: "cancelled", count };
    });

    // No terminal line means the connection dropped rather than the scrape finishing. The job
    // keeps running on the server, so report it as lost rather than as an empty profile: the
    // caller keeps the clips it was given, and the departure handler can still stop the job by id.
    return outcome ?? { status: "lost", count };
  });

  return view.handle;
}

/** The result line minus its `status`/`job` keys, so it spreads into the caller's result object. */
function stripJob(event) {
  const { status, job, ...rest } = event;
  return rest;
}
