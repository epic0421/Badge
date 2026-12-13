// The shutdown mechanics every long-running job shares.
//
// A job runs on the server's clock rather than on the request that started it, so nothing about an
// HTTP connection ending says it's finished. When the process is asked to stop, each job type has to
// do the same three things in the same order: refuse anything new, tell what's running to stop, and
// wait for it to have actually stopped. Getting the last one wrong is what let `docker stop` kill a
// save between a clip's last byte and its rename, leaving a hidden `.part` file and a clip nobody
// was told about.
//
// That sequence is identical across the five job types; only *how* a job is cancelled differs, and
// that stays with the job — a batch aborts a controller, a scrape flips a flag its fetcher polls, a
// walk notices between clips. What lives here is the bookkeeping around it, so a new job type gets
// the shutdown rules right by construction rather than by copying them.
//
// Two rules the copies agreed on, and why they're here rather than in each module:
//
//   - The gate is one-way. A second SIGTERM must not restart a wait that's already been paid for,
//     and a job started after the signal would be cancelled before it could report anything, so it
//     is refused instead — the caller gets a refusal it can explain rather than work that dies.
//   - Cancelling is not enough. The job's own promise has to be awaited, because that's what lets
//     its cleanup run. `settled` is the handle each job keeps on it.

/**
 * Builds the shutdown gate for one job type.
 *
 * `store` is the job registry (./job-store.js), `isRunning` says which of its jobs are still working,
 * `cancel` stops one job (and is the job's own cancellation, whatever that costs), and `log`/`noun`
 * only shape the one line it writes.
 */
export function createJobLifecycle({ store, isRunning, cancel, log, noun }) {
  let shuttingDown = false;

  /**
   * Stops every running job and resolves once they have let go of their work.
   *
   * Idempotent, so a second signal is free. A job that ignores the cancel is still bounded by the
   * caller's shutdown deadline (see `FORCE_EXIT_MS` in ../../server.js).
   */
  async function shutdownJobs() {
    if (shuttingDown) return;
    shuttingDown = true;

    const running = [...store.all()].filter(isRunning);
    if (!running.length) return;

    log.info(`stopping ${noun} for shutdown`, { jobs: running.length });
    for (const job of running) cancel(job);
    // Each job's runner swallows its own errors, so this never rejects; the catch is only here so a
    // future change that lets one throw can't strand the shutdown in an unhandled rejection.
    await Promise.all(running.map((job) => job.settled?.catch(() => {})));
  }

  return {
    /** True once the process has been asked to stop. A caller that would start a job checks this. */
    isShuttingDown: () => shuttingDown,
    shutdownJobs,
  };
}
