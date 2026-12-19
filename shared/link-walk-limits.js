// @ts-check
// The two bounds on how far one link walk is allowed to go, and why they exist.
//
// A walk over a big profile is minutes of clip pages, and a job that never ends is a job a page can
// never stop waiting on — so a walk is bounded on the two things that can run away: the number of
// pages it pays for, and the time it spends paying for them. Either one ends the walk *cleanly*, with
// the reason in its snapshot, rather than leaving it running.
//
// Neither is a limit on the queue. A page that still has clips missing a link simply asks again,
// and gets a fresh walk for the rest — which is the same thing the user can do by pressing Fetch.
//
// It lives in shared/ because the server enforces the number and the page has to say it out loud.

/** How many clip pages one walk will pay for before it stops and says so. */
export const MAX_LINKS_PER_JOB = 2_000;

/** How long one walk may run before it stops and says so. */
export const MAX_JOB_MS = 30 * 60_000;
