# How Badge works

Badge is a dependency-free Node 26+ server with browser ES modules. The browser sends links and
queue operations; the server does the slow Medal and CDN work.

## Runtime model

- `public/` contains the browser page and its modules.
- `src/` contains the HTTP server, routes, jobs, Medal readers, CDN client, and settings store.
- `shared/` contains rules used by both server and browser.
- `test/` contains Node tests and real-browser tests.

The queue, done list, and links-box draft live in server memory. Filename settings and the guest
token pool are persisted in the data directory. Long-running fetch and download jobs run on the
server's clock, so closing a tab does not stop them.

## Fetch pipeline

`POST /add` starts or joins a job with four pumps: profile reads, clip scrapes, disguised-url
resolution, and size probes. Cards are written to the stored grid as answers arrive.

Profile reads first resolve the numeric user id, then page through Medal's content API. Newest-first
and oldest-first walks cover large profiles; category walks provide another window when needed.
Guest sessions rotate before Medal's request budget is exhausted. A walk is bounded by 2,000 clip
pages or 30 minutes and reports which limit ended it.

Only usable CDN video URLs are stored; off-host, stand-in, and share-render URLs are cleared and
resolved again. The pumps overlap rather than run sequentially: the implementation uses one profile pump, up to 20
clip scrapes, and 32 size probes, with separate URL-resolution work. URL and size work carries its
source card identity so a late answer cannot write into a newly requeued generation. Cancellation, queue clearing,
and worker failure set guards that prevent late responses from writing cards, events, or counters.
Cancellation signals reach profile, clip-page, redirect, and URL-recovery requests; a cancelled caller
cannot consume a shared late result. Shared clip-page lookups use a separate abort signal and stop only
when their last caller leaves, so one job's cancellation cannot fail another job's lookup. Profile walks
also abort and drain unused prefetch pages when a walk ends, and release their guest session on every
exit. Guest sessions are marked released when a walk ends, and a sign-up that finishes later is returned
to the pool instead of being retained by the old session. A walk that stops partway keeps the clips
from its completed pages and reports the actual failure: rate limiting, an unreachable Medal, an HTTP
5xx response, an invalid response, or another read error.

Browser boot reads for the draft, filename settings, and stored queue have a 10-second deadline.
Failure of a nonessential read leaves the server-rendered values in place and does not keep the rest of
the page boot-locked.

## Downloads

`POST /download` resolves the selected links from the queue and done list, builds filenames from the
stored template and the server's configured timezone, and streams each clip to a temporary `.part`
file before renaming it into place.

Large files use parallel byte ranges. Every range is checked against `Content-Range` and the expected
byte count. A range mismatch falls back to one plain request; if a probe learned a positive size, the
fallback must deliver that same number of bytes. Network and disk failures are not retried through
that fallback. A retry with a recovered URL is made only when that URL differs from the URL actually
attempted.

Only one download batch can run at a time. Its worker pool is bounded by `SAVE_CONCURRENCY`, while
`CDN_CONNECTIONS` caps CDN sockets. Each clip is written to a temporary `.part` file and renamed only
after completion; ordinary cancellation before the final rename cleans up the temporary file, while a
file already renamed is complete and remains. A queue clear discards late finalization and removes any
new file that could not be recorded. If the output folder cannot be created, every task is marked
failed with the batch reason so the queue offers retry after the folder is fixed.

## State and polling

Jobs answer complete JSON snapshots through `GET`; there is no push channel. `GET /add` and
`GET /download` return the most recently registered running job, or an idle snapshot when none is
running. An add job can briefly overlap its replacement while the older job winds down. A finished
`done` phase is treated as idle during boot, closed jobs that are winding down are excluded from the
no-id lookup, and a pure sweep does not restart the latest explicitly cancelled fetch.

The queue and done list are memory-only and disappear on restart. The queue view (queue page, done page,
state filter, and title filter) is carried in the URL. The initial HTML includes the requested pages of
stored queue and done rows, and the browser then adopts the live state. URL fields follow the server across card
generations rather than preserving stale local signed URLs. Done-list rendering
tracks the state array as well as its length, and a saved-card read requested during another read
schedules a follow-up, so same-size replacements and overlapping counts cannot leave stale rows.
Filename settings are written atomically to `settings.json`; a failed write returns an error and leaves
the previous settings in use. Reads are ignored while a local edit or write is pending, so an older
server response cannot erase a debounced change.

## Source layout

| Area | Purpose |
| --- | --- |
| `shared/` | Link parsing, filename rules, limits, grid insertion, and boot-state helpers shared by both ends |
| `src/routes/` | HTTP endpoint contracts |
| `src/jobs/` | Fetch and download job registries and pipelines |
| `src/medal/` | Medal API, profile, clip-page, and guest-session readers |
| `src/cdn/` | CDN allow-listing, ranges, size probes, and streaming |
| `src/queue/` | In-memory queue and done-list operations |
| `public/js/` | Browser flows, rendering, polling, drafts, and settings |
| `test/` | Server, shared, and real-browser tests |

See [the API reference](./api.md) for endpoint contracts and [Development](./development.md) for
validation commands.
