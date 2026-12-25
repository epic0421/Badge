// @ts-check

/** @typedef {import("./job-store.js").Job} Job */

/**
 * Builds the shutdown gate for one job type.
 *
 * `store` is the job registry (./job-store.js), `isRunning` says which of its jobs are still working,
 * `cancel` stops one job (and is the job's own cancellation, whatever that costs), and `log`/`noun`
 * only shape the one line it writes.
 *
 * Generic over the payload type the registry holds, so a job module hands over its own job type and
 * `cancel` receives that rather than the base `Job` it would have to cast back.
 *
 * @template {Job} J
 * @param {{
 *   store: { all: () => Iterable<J> },
 *   isRunning: (job: J) => boolean,
 *   cancel: (job: J) => void,
 *   log: { info: (message: string, fields?: Record<string, unknown>) => void },
 *   noun: string,
 * }} options
 */
export function createJobLifecycle({ store, isRunning, cancel, log, noun }) {
  let shuttingDown = false;

  /**
   * Stops every running job and resolves once they have let go of their work.
   *
   * Idempotent, so a second signal is free. A job that ignores the cancel is still bounded by the
   * caller's shutdown deadline (see `FORCE_EXIT_MS` in ../server.js).
   */
  async function shutdownJobs() {
    if (shuttingDown) return;
    shuttingDown = true;

    const running = [...store.all()].filter(isRunning);
    if (!running.length) return;

    log.info(`stopping ${noun} for shutdown`, { jobs: running.length });
    for (const job of running) cancel(job);
    await Promise.all(running.map((job) => job.settled?.catch(() => {})));
  }

  return {
    /** True once the process has been asked to stop. A caller that would start a job checks this. */
    isShuttingDown: () => shuttingDown,
    shutdownJobs,
  };
}
