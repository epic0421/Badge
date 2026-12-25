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

    const running = [...store.all()].filter(isRunning);
    if (!running.length) return;

    log.info(`stopping ${noun} for shutdown`, { jobs: running.length });
    for (const job of running) cancel(job);
    await Promise.all(running.map((job) => job.settled?.catch(() => {})));
  }

  return {
    /** Whether shutdown has started. */
    isShuttingDown: () => shuttingDown,
    shutdownJobs,
  };
}
