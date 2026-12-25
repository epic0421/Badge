// @ts-check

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
