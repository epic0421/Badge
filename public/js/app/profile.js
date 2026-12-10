// Reading a profile as a resumable server job.
//
// A profile read used to be one blocking `POST /profile` that answered with every clip at the very
// end. Reload the tab halfway through a big profile and everything collected so far was gone. So the
// scrape now runs as a job on the server's clock (see src/jobs/profile-jobs.js), exactly like a
// download: it streams clips as it reads them, and the finished result is kept for a while.
//
// This module is the reader half. `startProfileFetch` begins a scrape and reads its stream;
// `watchRunningProfile` reads the stream of a scrape this request didn't start, which is how a page
// comes back to one it lost by reloading. Both call `onEvent` for every stream line so the caller can
// drop clips into the collection as they land. The stream plumbing — the fetch, the job id, the
// cancel-by-id — is shared with the download reader (see ../lib/job-stream.js), and so is the fold
// below, because the two readers have to agree on what each line means.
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
 *   `ready` resolves as soon as the server answers, with { status, job, url, state, count, joined,
 *     running } — the job id has to be captured the moment it's known, so the page can stop this
 *     exact scrape on the server; `running` says whether there's actually still something to watch.
 *   `cancel` stops the scrape on the server, not just this view of it.
 *
 * `onEvent(event)` is called for each stream line, so the caller can add clips as they arrive.
 */
export function startProfileFetch(url, { onEvent } = {}) {
  const view = createJobStream({ path: "/profile", onEvent });
  const fold = scrapeFold(view);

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
      if (error.name === "AbortError") return view.cancelled({ count: fold.count() });
      return view.fail(error?.message || "Couldn't reach the server.");
    }

    if (!response.ok || !response.body) {
      return view.fail(await response.text().catch(() => `HTTP ${response.status}`));
    }
    return fold(response);
  });

  return view.handle;
}

/**
 * Attaches to a scrape that's already running, without starting one.
 *
 * This is how a page comes back to a profile read it lost by reloading: the scrape has been running
 * on the server's clock the whole time, so the page re-attaches, is redrawn from the snapshot, and
 * carries on collecting. Like `watchRunningDownload`, the page is a *viewer* of that scrape rather
 * than its owner, so it must not cancel it when it goes away again (see the departure handlers in
 * main.js) — the scrape belongs to whoever asked for it, and a page that merely looked at it has no
 * right to stop it.
 *
 * `job` names the scrape to rejoin. Up to four read at once and a bare `GET` attaches to whichever
 * one the server happens to list first, so a tab that reloads mid-read would otherwise land on a
 * different profile's scrape and start filling its grid. With an id the page gets the scrape it
 * actually started — or, if that one has finished, its closing line rather than a `404`.
 *
 * Same handle shape as `startProfileFetch`, with one extra `ready` status:
 *   `{ status: "idle" }` — nothing to attach to, which is the normal case and not an error.
 *   `{ status: "attached", job, url, state, count, running }` — there's a scrape, and `promise`
 *     follows it to its end.
 */
export function watchRunningProfile({ onEvent, job } = {}) {
  const view = createJobStream({ path: "/profile", onEvent });
  const fold = scrapeFold(view);

  view.run(async () => {
    let response;
    try {
      // An id is asked for by id and nothing else. If it's gone — finished and forgotten — the page
      // goes idle rather than adopting whichever scrape happens to be running: those clips aren't
      // the ones this tab asked for, and filling the grid with them would look like a result.
      response = await view.open(job);
    } catch {
      return view.idle();
    }
    // 404 is the documented answer to "is anything running?" when nothing is, and a stream we can't
    // read is treated the same way: the page falls back to an idle load rather than an error.
    if (response.status === 404 || !response.ok || !response.body) return view.idle();
    return fold(response);
  });

  return view.handle;
}

/**
 * Builds the reader both entry points share: fold one stream to its end, announcing the job as soon
 * as its id is known and settling on the scrape's terminal line.
 *
 * `view.attached` fires from the first line rather than once the fetch resolves because that's the
 * earliest point the id exists — which is when the caller can store it, so it can stop *this* scrape
 * on the server. `running` tells a page that came back to a finished scrape to skip the progress UI:
 * the stream ends a line later, so drawing a bar for it would only be a flash. `joined` says this
 * request attached to a scrape it didn't start, which is the only thing that lets the page tell "my
 * scrape" from "someone else's" when deciding whether to cancel on the way out.
 */
function scrapeFold(view) {
  let count = 0;
  let outcome;

  const fold = (response) =>
    view
      .read(response, (event) => {
        if (typeof event.count === "number") count = event.count;
        view.attached({
          url: event.url,
          state: event.state,
          count,
          // Deliberately *not* `Boolean(event.joined)`. A bare `GET` carries no `joined` at all, and
          // the page has to be able to tell "the server told me I started this" from "the server has
          // no idea how I got here" — the second case is settled by the tab's own claim, not by a
          // coerced `false` that reads as an answer.
          joined: event.status === "snapshot" ? event.joined : undefined,
          running: event.status === "snapshot" ? event.state === "running" : true,
        });
        // A terminal line is also the promise's answer; snapshot and progress lines only go to the
        // caller, for drawing the collection as it fills.
        if (event.status === "result") outcome = { status: "result", ...stripJob(event) };
        else if (event.status === "cancelled") outcome = { status: "cancelled", count };
      })
      // No terminal line means the connection dropped rather than the scrape finishing. The job
      // keeps running on the server, so report it as lost rather than as an empty profile: the
      // caller keeps the clips it was given, and the departure handler can still stop the job by id.
      .then(() => outcome ?? { status: "lost", count });

  fold.count = () => count;
  return fold;
}

/** The result line minus its `status`/`job` keys, so it spreads into the caller's result object. */
function stripJob(event) {
  const { status, job, ...rest } = event;
  return rest;
}
