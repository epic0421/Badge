// @ts-check

import { shutdownJobs as shutdownDownloadJobs } from "./download-jobs.js";
import { shutdownJobs as shutdownAddJobs } from "./add-jobs.js";

/** Stop all running jobs and wait for cleanup. */
export async function shutdownAllJobs() {
  await Promise.all([shutdownDownloadJobs(), shutdownAddJobs()]);
}
