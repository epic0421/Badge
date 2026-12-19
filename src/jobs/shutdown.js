// @ts-check
// One call that stops every kind of job, for the process's shutdown path.
//
// `server.js` has to stop the jobs itself (see ./job-lifecycle.js for why) — and it shouldn't have
// to know that a batch unwinds a stream while a fetch polls a flag, or remember to add a line every
// time a job type is added. Each module already exports its own `shutdownJobs` built on the same
// gate; this file is the list of them.
//
// They run concurrently rather than one after another: they share nothing, and a shutdown that waits
// for a slow batch *and then* a slow fetch spends twice as long inside the container's stop grace
// period, where the risk is being SIGKILLed mid-cleanup.

import { shutdownJobs as shutdownDownloadJobs } from "./download-jobs.js";
import { shutdownJobs as shutdownAddJobs } from "./add-jobs.js";

/**
 * Asks every running job to stop and resolves once they have let go of their work.
 *
 * Each module's own shutdown is idempotent, so calling this twice (a second SIGTERM) is free.
 */
export async function shutdownAllJobs() {
  await Promise.all([shutdownDownloadJobs(), shutdownAddJobs()]);
}
