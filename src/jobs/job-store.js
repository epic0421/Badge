// The bookkeeping both long-running jobs share: a registry of jobs and the rules for forgetting
// finished ones.
//
// A profile scrape and a download batch are the same kind of thing from the server's side: work
// that runs on the server's clock rather than on the request that started it, and staying
// addressable by id afterwards so a page that reloaded can find its way back. Only the *payload*
// differs — what a snapshot says, how the work is driven — and that stays in each job's own module.
//
// What lives here is the part that was written twice: the id→job map and the sweep that bounds it.
//
// There used to be a third part: the set of responses attached to each job, and the fan-out that
// wrote every event to each of them. Pages no longer hold a stream open — they ask for a snapshot on
// a timer (see docs/how-it-works.md, "How a page learns what's happening") — so a job has nothing to
// push to. It only has to keep its counters honest for whoever asks next.

// A finished job is kept around so a page that reloads an hour later can still be told how its
// work ended rather than being handed a 404 and having to guess. Beyond that it's forgotten.
const FINISHED_JOB_TTL_MS = 60 * 60_000;
// Past the TTL, still trim to the most recent few: a scripted client could finish thousands of
// tiny jobs inside one hour.
const MAX_FINISHED_JOBS = 20;

/**
 * Creates one job registry.
 *
 * `isRunning` decides what the store counts as still-working. It's passed in rather than fixed
 * because the two jobs spell their states differently — a scrape is "running"/"finished"/"cancelled",
 * a batch is "running"/"done"/"cancelled" — and neither is worth renaming to suit this file.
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

  /** A job object with the fields this store relies on. Callers add their own alongside. */
  function createJob(id) {
    return { id, createdAt: Date.now(), finishedAt: null };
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
