// @ts-check
// The bookkeeping both long-running jobs share: a registry of jobs and the rules for forgetting
// finished ones.
//
// A profile scrape and a download batch are the same kind of thing from the server's side: work
// that runs on the server's clock rather than on the request that started it, and staying
// addressable by id afterwards so a page that reloaded can find its way back. Only the *payload*
// differs — what a snapshot says, how the work is driven — and that stays in each job's own module.
// What lives here is the id→job map and the sweep that bounds it.
//
// A job has nothing to push to — pages ask for a snapshot on a timer (see docs/how-it-works.md,
// "How a page learns what's happening") — so it only has to keep its counters honest for whoever
// asks next.

// A finished job is kept around so a page that reloads an hour later can still be told how its
// work ended rather than being handed a 404 and having to guess. Beyond that it's forgotten.
const FINISHED_JOB_TTL_MS = 60 * 60_000;
// Past the TTL, still trim to the most recent few: a scripted client could finish thousands of
// tiny jobs inside one hour.
const MAX_FINISHED_JOBS = 20;

/**
 * A job as far as the registry is concerned: an id, the two timestamps the sweep needs, and the
 * handle the shutdown gate awaits. Each job module hangs its own payload off the same object, and
 * assigns `settled` after registering, which is why it's optional here.
 *
 * @typedef {object} Job
 * @property {string} id
 * @property {number} createdAt
 * @property {number | null} finishedAt
 * @property {Promise<void>} [settled]
 */

/**
 * Creates one job registry.
 *
 * `isRunning` decides what the store counts as still-working. It's passed in rather than fixed
 * because the two jobs spell their states differently — a scrape is "running"/"finished"/"cancelled",
 * a batch is "running"/"done"/"cancelled" — and neither is worth renaming to suit this file.
 *
 * The store is generic over the payload each job module hangs off the base shape, so a module that
 * declares its own job type gets it back out of `running()` and `find()` instead of the base `Job`
 * and a cast at every read.
 *
 * @template {Job} J
 * @param {{ isRunning: (job: J) => boolean }} options
 */
export function createJobStore({ isRunning }) {
  /** id -> job, running and finished alike. */
  /** @type {Map<string, J>} */
  const jobs = new Map();

  /** How many jobs are still working. */
  function activeCount() {
    let count = 0;
    for (const job of jobs.values()) if (isRunning(job)) count += 1;
    return count;
  }

  /** The most recently registered job that's still working, if any. */
  function running() {
    let current = null;
    for (const job of jobs.values()) if (isRunning(job)) current = job;
    return current;
  }

  /** @param {string} id */
  function find(id) {
    return jobs.get(id) ?? null;
  }

  /** Every job in the registry, running or not. For stores that match on their own fields. */
  function all() {
    return jobs.values();
  }

  /** Registers a job and trims anything that has aged out. */
  /** @param {J} job */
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
   * A job object with the fields this store relies on. Callers add their own alongside, which is
   * why the result is claimed as `J` here: the payload is filled in by the caller before the job is
   * ever registered or read, so no caller ever sees the bare three fields.
   *
   * @param {string} id
   * @returns {J}
   */
  function createJob(id) {
    return /** @type {J} */ ({ id, createdAt: Date.now(), finishedAt: null });
  }

  return {
    activeCount,
    running,
    find,
    all,
    add,
    sweep,
    createJob,
    /** Test hook: forget every job, so cases don't leak into each other. */
    clear: () => jobs.clear(),
  };
}
