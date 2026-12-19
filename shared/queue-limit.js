// @ts-check
// The clip-grid card cap, shared so the server that enforces it and the page that explains it can't
// drift apart. Lives here rather than in the store because the store pulls in `node:fs` and the page
// can't load that.

// A profile can be a thousand clips, and each card is a few hundred bytes once truncated, so the cap
// is generous. It exists because the request body limit alone doesn't bound the *total*: a scripted
// client could keep appending. Past the cap, the newest entries are dropped rather than the whole
// write refused — the grid is kept in the order it was sent, so the cap keeps the head and cuts the
// tail. Losing the newest few beats losing the whole list.
export const MAX_CARDS = 5_000;
