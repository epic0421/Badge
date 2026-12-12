// @ts-check
// Who is allowed to stop a long-running server job.
//
// A job runs on the server's clock, so several pages can watch one at a time: a second tab, or the
// tab that started it after a reload. Only the one that asked for it may cancel it — the others are
// viewers, and stopping the job would take it away from whoever is actually waiting on it.
//
// The server can answer the question for a `POST` (it knows whether that request started the job or
// joined one already running) but not for a bare `GET`: a reload and a second tab arrive
// identically, so the server has no way to tell them apart. The tab-local claim below is the only
// evidence, which is why this needs a module rather than a field on the job.
//
// Three kinds of job are claimed this way — a profile scrape, a link walk and a pasted-link lookup —
// under separate keys. A tab can own one and merely watch the others at the same time, so sharing a
// single key would let whichever started second erase the first. Hence the key is an argument rather
// than a constant. (A size pass isn't claimed at all: nothing on the page can cancel it.)

/** The storage key each kind of job is claimed under. */
export const SCRAPE_JOB_KEY = "medal.ownedProfileJob";
export const LINK_JOB_KEY = "medal.ownedLinkJob";
export const LOOKUP_JOB_KEY = "medal.ownedLookupJob";

/**
 * The job of one kind that this *tab* started, remembered across a reload.
 *
 * `sessionStorage` is exactly the right reach: it survives a reload of the same tab and is invisible
 * to a newly opened one. Storage can throw (private mode, a full quota), and a lost claim only means
 * the page declines to cancel a job it isn't sure is its own — the safe direction to err in.
 *
 * @param {{ getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void }} storage
 * @param {string} key
 */
export function createJobClaim(storage, key) {
  const read = () => {
    try {
      return storage.getItem(key) || "";
    } catch {
      return "";
    }
  };

  return {
    /** @param {string} id */
    claim: (id) => {
      try {
        storage.setItem(key, id);
      } catch {}
    },
    claimed: read,
    /** Drops the claim only if it still names `id`, so a late release can't clear a newer job's. */
    release: (/** @type {string} */ id) => {
      if (read() !== id) return;
      try {
        storage.removeItem(key);
      } catch {}
    },
  };
}

/**
 * Whether the job this page just attached to is its own to stop.
 *
 * `ready.joined` arrives three ways, and the distinction is the whole mechanism:
 *   `false`     — the server says this request started the job.
 *   `true`      — the server says this request joined one already running.
 *   `undefined` — a bare `GET`: the server doesn't know how the viewer arrived, so the claim decides.
 *
 * Coercing that `undefined` to `false` is the trap: it reads as an answer, every reconnecting tab
 * believes it owns the job, and a second tab's Cancel stops the first tab's work.
 *
 * @param {{ status?: string, joined?: boolean, job?: string }} ready
 * @param {string} claimedId
 * @returns {boolean}
 */
export function ownsJob(ready, claimedId) {
  if (ready.status !== "attached") return false;
  if (ready.joined === true) return false;
  if (ready.joined === false) return true;
  return Boolean(ready.job) && claimedId === ready.job;
}

