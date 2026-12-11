// @ts-check
// Who is allowed to stop a profile read.
//
// A scrape runs on the server's clock, so several pages can watch one at a time: a second tab, or
// the tab that started it after a reload. Only the one that asked for it may cancel it — the others
// are viewers, and stopping the read would take it away from whoever is actually waiting on it.
//
// The server can answer the question for a `POST` (it knows whether that request started the scrape
// or joined one already running) but not for a bare `GET`: a reload and a second tab arrive
// identically, so the server has no way to tell them apart. The tab-local claim below is the only
// evidence, which is why this needs a module rather than a field on the job.

/**
 * The scrape this *tab* started, remembered across a reload.
 *
 * `sessionStorage` is exactly the right reach: it survives a reload of the same tab and is invisible
 * to a newly opened one. Storage can throw (private mode, a full quota), and a lost claim only means
 * the page declines to cancel a scrape it isn't sure is its own — the safe direction to err in.
 *
 * @param {{ getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void }} storage
 */
export function createScrapeClaim(storage) {
  const KEY = "medal.ownedProfileJob";
  const read = () => {
    try {
      return storage.getItem(KEY) || "";
    } catch {
      return "";
    }
  };

  return {
    /** @param {string} id */
    claim: (id) => {
      try {
        storage.setItem(KEY, id);
      } catch {}
    },
    claimed: read,
    /** Drops the claim only if it still names `id`, so a late release can't clear a newer scrape. */
    release: (/** @type {string} */ id) => {
      if (read() !== id) return;
      try {
        storage.removeItem(KEY);
      } catch {}
    },
  };
}

/**
 * Whether the scrape this page just attached to is its own to stop.
 *
 * `ready.joined` arrives three ways, and the distinction is the whole mechanism:
 *   `false`     — the server says this request started the scrape.
 *   `true`      — the server says this request joined one already running.
 *   `undefined` — a bare `GET`: the server doesn't know how the viewer arrived, so the claim decides.
 *
 * Coercing that `undefined` to `false` is the trap: it reads as an answer, every reconnecting tab
 * believes it owns the scrape, and a second tab's Cancel stops the first tab's read.
 *
 * @param {{ status?: string, joined?: boolean, job?: string }} ready
 * @param {string} claimedId
 * @returns {boolean}
 */
export function ownsScrape(ready, claimedId) {
  if (ready.status !== "attached") return false;
  if (ready.joined === true) return false;
  if (ready.joined === false) return true;
  return Boolean(ready.job) && claimedId === ready.job;
}
