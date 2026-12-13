// The worker loop every queue-shaped job runs.
//
// A link walk, a pasted-link lookup and a size pass are the same shape of work: a queue that grows
// while it's being read, a handful of workers pulling one item at a time off a shared cursor, and
// two limits that end the job early. Only what a worker *does* with an item differs, and that stays
// in each job's own module.
//
// This loop was written three times, and each copy carried the same three subtleties as comments —
// which is the sign of a rule worth having in one place: get the cursor discipline wrong in one of
// them and only that one job loses the tail of a user's list.

/**
 * Runs `worker(index, item)` over `queue` in at most `limit` concurrent loops, until the queue runs
 * out, the job is cancelled, or one of its limits is reached. Returns why it stopped:
 *
 *   "finished"  — the queue ran out.
 *   "cancelled" — `job.aborted` was set underneath us; the caller has already closed the job out.
 *   "failed"    — a worker threw; `error` is its message.
 *
 * The queue is read through a shared cursor rather than snapshotted, because the job's `append`
 * extends it while it runs: a second tab, or this tab after a reload, adds its clips without
 * starting a second pass over the ones already in progress.
 *
 * `maxCount`, when given, bounds how many items the job will *start*. It's checked against the
 * cursor rather than the queue's length: a request over the cap is truncated where it arrives, while
 * this is the guard against a job that keeps being joined until it has done more work than any one
 * job should. Checked before advancing rather than after so a job answers exactly the cap and no
 * further.
 *
 * `maxMs` bounds the job's wall clock. It's checked here rather than on a timer because a job has no
 * timer: it's a handful of workers and nothing else, and a deadline nobody can miss is worth more
 * than one that has to be cleared on every exit path.
 *
 * A worker that rejects ends the loop rather than taking the process with it: the answers already
 * recorded are still worth having, so the caller decides what to report.
 */
export async function drainQueue(job, queue, { limit, worker, maxCount = Infinity, maxMs, onStopped }) {
  const loop = async () => {
    while (!job.aborted && !job.stopped) {
      // Checked before advancing, not after: a worker that finds nothing must leave the cursor where
      // it is, or an item appended afterwards sits at an index every worker has already stepped over.
      if (job.cursor >= queue.length) return;
      if (job.cursor >= maxCount) {
        onStopped("count");
        return;
      }
      if (Date.now() - job.startedAt >= maxMs) {
        onStopped("time");
        return;
      }
      const index = job.cursor;
      job.cursor += 1;
      await worker(index, queue[index]);
    }
  };

  try {
    await Promise.all(Array.from({ length: limit }, loop));
  } catch (error) {
    if (!job.aborted) return { status: "failed", error: error?.message || "Job failed." };
  }
  return { status: job.aborted ? "cancelled" : "finished" };
}

/**
 * Ends a job that has run into one of its limits, naming the limit.
 *
 * Only the first worker to notice gets to say why: the others are already on their way out through
 * the `job.stopped` check, and letting them overwrite the reason would turn "this walk covered 2 000
 * of your 3 000 clips" into "this walk ran out of time", which is a different sentence to tell the
 * user.
 */
export function stopAtLimit(job, reason, log, noun, total) {
  if (job.stopped) return;
  job.stopped = reason;
  log.warn(`${noun} hit its limit`, { job: job.id, reason, done: job.results.length, total });
}
