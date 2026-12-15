// One call that stops every kind of job, for the process's shutdown path.
//
// A job runs on the server's clock rather than on the request that started it, so closing the HTTP
// server says nothing about any of them. `server.js` therefore has to stop them itself — and it
// shouldn't have to know that a batch unwinds a stream while a fetch polls a flag, or remember to
// add a line every time a job type is added. Each module already exports its own `shutdownJobs`
// built on the same gate (./job-lifecycle.js); this file is the list of them.
//
// They run concurrently rather than one after another: they share nothing, and a shutdown that waits
// for a slow batch *and then* a slow fetch spends twice as long inside the container's stop grace
// period, where the risk is being SIGKILLed mid-cleanup.

import { shutdownJobs as shutdownDownloadJobs } from "./download-jobs.js";
import { shutdownJobs as shutdownAddJobs } from "./add-jobs.js";

/**
 * Asks every running job to stop and resolves once they have let go of their work.
 *
 * Each module's own shutdown is idempotent, so calling this twice (a second SIGTERM) is free. A job
 * that ignores the cancel is bounded by the caller's deadline, not by this function.
 */
export async function shutdownAllJobs() {
  await Promise.all([shutdownDownloadJobs(), shutdownAddJobs()]);
}
