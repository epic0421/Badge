// @ts-check

/** @typedef {import("./job-store.js").Job} Job */

/**
 * Build a shutdown gate for a job registry.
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

  /** Stop running jobs and wait for their cleanup. */
  async function shutdownJobs() {
    if (shuttingDown) return;
    shuttingDown = true;

    const jobs = [...store.all()];
    const running = jobs.filter(isRunning);
    if (!jobs.length) return;

    if (running.length) log.info(`stopping ${noun} for shutdown`, { jobs: running.length });
    for (const job of running) cancel(job);
    // A cancelled job is no longer `running`, but its settled promise may still be unwinding.
    // Wait for every registered job, not just the ones whose state still says running.
    await Promise.all(jobs.map((job) => job.settled?.catch(() => {})));
  }

  return {
    /** Whether shutdown has started. */
    isShuttingDown: () => shuttingDown,
    shutdownJobs,
  };
}
