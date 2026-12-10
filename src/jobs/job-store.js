// The bookkeeping both long-running jobs share: a registry of jobs, the viewers attached to each
// one, and the rules for forgetting finished jobs.
//
// A profile scrape and a download batch are the same kind of thing from the server's side: work
// that runs on the server's clock rather than on the request that started it, streaming events to
// whoever happens to be watching, and staying addressable by id afterwards so a page that reloaded
// can find its way back. Only the *payload* differs — what a snapshot says, what the closing line
// looks like, how the work is driven — and that stays in each job's own module.
//
// What lives here is the part that was written twice: the id→job map, the sweep that bounds it,
// the "attach a viewer, then stream everything after it" handshake, and ending every viewer when a
// job reaches a terminal state.

import { writeNdjson } from "../http/helpers.js";

// A finished job is kept around so a page that reloads an hour later can still be told how its
// work ended rather than being handed a 404 and having to guess. Beyond that it's forgotten.
const FINISHED_JOB_TTL_MS = 60 * 60_000;
// Past the TTL, still trim to the most recent few: a scripted client could finish thousands of
// tiny jobs inside one hour.
const MAX_FINISHED_JOBS = 20;

/**
 * Creates one job registry.
 *
 * `isRunning` decides what the store counts as still-working and what `attach` treats as worth
 * listening to. It's passed in rather than fixed because the two jobs spell their states
 * differently — a scrape is "running"/"finished"/"cancelled", a batch is "running"/"done"/
 * "cancelled" — and neither is worth renaming to suit this file.
 */
export function createJobStore({ isRunning }) {
  /** id -> job, running and finished alike. */
  const jobs = new Map();

  /** How many jobs are still working. */
  function activeCount() {
    let count = 0;
    for (const job of jobs.values()) if (isRunning(job)) count += 1;
    return count;
  }

  /** The one job that's still working, if any. */
  function running() {
    for (const job of jobs.values()) if (isRunning(job)) return job;
    return null;
  }

  function find(id) {
    return jobs.get(id) ?? null;
  }

  /** Every job in the registry, running or not. For stores that match on their own fields. */
  function all() {
    return jobs.values();
  }

  /** Registers a job and trims anything that has aged out. */
  function add(job) {
    jobs.set(job.id, job);
    sweep();
    return job;
  }

  /** Forgets finished jobs that have aged out, so the registry can't grow without bound. */
  function sweep() {
    const now = Date.now();
    const finished = [];
    for (const [id, job] of jobs) {
      if (isRunning(job)) continue;
      if (now - (job.finishedAt ?? job.createdAt) > FINISHED_JOB_TTL_MS) jobs.delete(id);
      else finished.push(job);
    }

    if (finished.length <= MAX_FINISHED_JOBS) return;
    finished.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    for (const job of finished.slice(MAX_FINISHED_JOBS)) jobs.delete(job.id);
  }

  /**
   * Hands `response` the job's current state and, while the job runs, every event after it.
   *
   * `snapshot` and `terminal` are the caller's: the opening line every viewer gets, and the closing
   * line a viewer that arrives after the end still needs in order to learn how the work finished.
   *
   * The snapshot and the listener registration happen in the same tick, which is what makes the
   * deal honest: no event can slip out between the counts the viewer was given and the events it's
   * sent afterwards. A finished job sends both its lines and closes immediately, so every viewer —
   * first one or late one — ends the same way.
   *
   * Detaching (a reload, a navigation) only drops that one viewer; the job carries on.
   */
  function attach(job, response, { snapshot, terminal }) {
    writeNdjson(response, snapshot(job));
    if (!isRunning(job)) {
      writeNdjson(response, terminal(job));
      if (!response.writableEnded) response.end();
      return;
    }

    job.viewers.add(response);
    const detach = () => job.viewers.delete(response);
    // `close` is the viewer hanging up; `finish` is us having written the whole response. Either
    // way the socket is gone, and leaving it in the set would mean writing to it next event.
    response.on("close", detach);
    response.on("finish", detach);
  }

  /** Fans one event out to every viewer currently watching the job. */
  function broadcast(job, payload) {
    for (const viewer of job.viewers) writeNdjson(viewer, payload);
  }

  /** Ends every attached viewer, so nobody is left hanging on a stream that will never move. */
  function endViewers(job) {
    for (const viewer of job.viewers) {
      if (!viewer.writableEnded) viewer.end();
    }
    job.viewers.clear();
  }

  /** A job object with the fields this store relies on. Callers add their own alongside. */
  function createJob(id) {
    return { id, createdAt: Date.now(), finishedAt: null, viewers: new Set() };
  }

  return {
    activeCount,
    running,
    find,
    all,
    add,
    sweep,
    attach,
    broadcast,
    endViewers,
    createJob,
    /** Test hook: forget every job, so cases don't leak into each other. */
    clear: () => jobs.clear(),
  };
}
