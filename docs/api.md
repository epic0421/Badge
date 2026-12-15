# API reference

The server exposes a small HTTP API. The browser page is its only client today, but every endpoint is
plain JSON — or, for the one-off `/resolve`, ndjson — and easy to drive with `curl`.

All endpoints are same-origin. Errors are **plain text**, not JSON — the page reads the body of
any non-OK reply and puts it straight in the status line, so a JSON envelope would just display
as `{"error":"…"}`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/add` | Any mix of Medal links → starts or joins the fetch (job), answers its snapshot |
| `GET` | `/add` | One JSON snapshot of the fetch, plus only the events the caller hasn't seen |
| `DELETE` | `/add` | Stop the fetch by id |
| `POST` | `/resolve` | Many clip links → video urls (streamed, one-off) |
| `POST` | `/download` | Selected clips → starts a save (job), answers its snapshot |
| `GET` | `/download` | One JSON snapshot of a running or finished save job |
| `DELETE` | `/download` | Stop a save job by id |
| `GET` | `/queue` | The queue and the done list |
| `POST` | `/queue` | Change them with one operation: add, remove, select, sizes or clearDone |
| `DELETE` | `/queue` | Empty the queue, leaving the done list |
| `GET` | `/draft` | The links box's text |
| `PUT` | `/draft` | Replace it |
| `GET` | `/filename-settings` | The filename template the server builds names from |
| `PUT` | `/filename-settings` | Replace it |
| `GET` `HEAD` | `/*` | Static files from `public/` and `shared/` |

A known API path called with the wrong method answers `405` with an `Allow` header rather than
falling through to the file lookup and reporting `404`.

Both `/queue` and `/draft` are **server memory only**. Nothing about either is written to disk, so
a server restart empties them and a page reload does not. `/filename-settings` is the exception: it's the
one thing the server persists, in `settings.json` in its data folder.

---

## The clip record

`/add` reports each clip it learns in this shape:

```json
{
  "username": "username",
  "title": "Best clip title ever",
  "game": "Minecraft",
  "date": "2022-01-17T14:05:33.000Z",
  "url": "https://cdn.medal.tv/mediac/…",
  "thumbnail": "https://cdn.medal.tv/…",
  "link": "https://medal.tv/clips/abc"
}
```

A clip Medal disguises comes back with `"url": ""` and `"needsUrl": true` — its real file costs
a whole clip page to obtain, so it isn't paid for up front. The same fetch chases them afterwards and
writes each url into the queue as it lands. See
[Disguised clips](how-it-works.md#disguised-clips).

---

## Jobs

`/add` and `/download` run as **jobs**: the work happens on the server's clock, not on the
connection that started it. `POST` starts the work and answers `202` with a JSON snapshot of it;
`GET` answers that same snapshot again, on demand, as often as you like. Nothing is pushed and no
connection is held open, so a reload, a navigation or a phone locking simply means the next question
went unanswered for a while — the scrape or save carries on regardless, and any page can ask it how
it's going.

Each job has an id — 24 hex digits, for a fetch and for a save alike. The two verbs that go with
`POST` are the same on both endpoints:

```bash
curl "http://localhost:21475/download?job=<id>"   # ask that job how it's going
curl -X DELETE "http://localhost:21475/download?job=<id>"   # stop it
```

**A snapshot is complete on its own.** That single property is what the design rests on: a poll that
is delayed, dropped or never sent costs nothing, because the next one draws the same bar. There is no
state in the pipe, so there is nothing to reconnect, replay, resume, or hand over between tabs. See
[How a page learns what's happening](how-it-works.md#how-a-page-learns-whats-happening) for why this
replaced a server-pushed stream.

`GET` with no `?job=` answers whichever job is currently running — that's how a reloaded page
finds its work again — and `{ "idle": true, "running": false }` when there isn't one. A save is one
at a time, so there is never any ambiguity there; up to four profile reads can run at once, and a
bare `GET` then names an arbitrary one of them, so a page that started a read asks for it by id.

The empty answer is a `200` rather than a `404` on purpose: a page asks "is anything running?" on a
timer, and a 404 on every tick is a console error in every open tab. A `GET` that *named* a job still
404s, because that request really did fail.
`DELETE` *requires* the id: falling back to "whichever is running" would let a stale page stop a
job a different tab started a moment ago.

| Reply | When |
| --- | --- |
| `200` | `GET` with no `?job=` when nothing is running — the body is `{ "idle": true, "running": false }` |
| `400` | the id isn't a valid job id, or a `DELETE` omitted `?job=` |
| `404` | the job named by `?job=` is finished and forgotten |
| `409` | `POST /download` while a batch is already running |
| `503` | a `POST` while the server is shutting down — a batch started now would be cancelled before it could finish |

The endpoints differ in what a second `POST` means. Asking for a profile that's already being scraped,
or for links or sizes a pass is already working through, **joins** that job, because a second walk over
the same clips only costs Medal and the CDN the work — and the reply says so with `joined: true`, which
is the only thing that lets a page tell its own job from somebody else's. A second `POST /download` is
refused with `409` instead — the reply tells the caller to `GET /download` the one running.

It isn't a folder clash: each batch gets its own dated subfolder, and a batch that starts the same
second as one that just ended gets `_1`, `_2`, … It's the CDN socket pool. Every save shares one
fixed set of connections to `cdn.medal.tv`, because Medal caps aggregate speed rather than
per-connection speed, so two batches at once don't finish any sooner — they only make each other
slower while doubling what's in flight.

A finished job stays addressable for an hour, so a page that reloads late is still told how its
work ended rather than handed a `404`; past that (or past the most recent 20) it's forgotten. A `404`
is a specific answer, not a generic failure: it means *finished and forgotten*, and a page draws it
differently from "the server isn't answering".

`DELETE` replies with JSON rather than the usual plain text, because the caller needs the counts —
a batch stopped with 12 clips saved and 1 failed has to be reported accurately. `/download` reports
the batch's counters:

```json
{ "job": "…", "cancelled": true, "total": 23, "done": 12, "failed": 1 }
```

Either way the reply is only the *request* to stop. The job closes out on its own tick, so a page
that wants to report the outcome keeps polling until a snapshot arrives with `running: false` — that
snapshot, not this reply, carries the counts it should show.

---

## Cross-site requests

The server runs on `localhost`, so a page on any website the user visits could otherwise point a
`fetch` or an HTML form at `http://localhost:21475/download` and start saving clips to disk. The
`Host` allow-list (see [Security](security.md)) does not stop that — the `Host` on such a request is
legitimately `localhost`. A separate gate answers the different question of *which website* the
request came from, and it runs before any handler for every `POST`, `PUT`, `PATCH` and `DELETE`:

| Check | Reply when it fails |
| --- | --- |
| `Origin`, when present, must name the same host as `Host` | `403` |
| Otherwise `Sec-Fetch-Site`, when present, must not be `cross-site`/`cross-origin` | `403` |
| `POST` or `PUT` must carry `content-type: application/json` | `415` |

Requiring JSON is the load-bearing one: a cross-origin form post can only ever be
`x-www-form-urlencoded`, `multipart/form-data` or `text/plain`, so no cross-site `POST` or `PUT` can be
crafted that passes. `GET` and `HEAD` are not gated — they only read, and a cross-origin `GET`
cannot be turned into a write.

A request that sends neither `Origin` nor `Sec-Fetch-Site` is not from a browser — `curl`, a
monitoring probe, a script — and is allowed through. That is deliberate: this API is documented for
`curl`, and the gate is a browser defence, not authentication. See [Security](security.md) for what
still needs a reverse proxy if you expose the port.

---

## `POST /add`

The whole of the **Fetch** button: a paste of Medal links goes in, clips come out on the queue.

```bash
curl -X POST "http://localhost:21475/add" \
  -H 'content-type: application/json' \
  -d '{"links":["https://medal.tv/u/exampleuser","https://medal.tv/clips/1aaaaaaaaaaaaa"]}'
```

| Field | Meaning |
| --- | --- |
| `links` | array of strings, required (empty is fine with `sweep`). Profile links and clip links mixed freely — the server decides what each one needs |
| `force` | `true` to ask Medal again for clips it has already refused. This is the user's "ask again", not a retry the caller wants |
| `sweep` | `true` to also finish what the **stored queue** still owes — see below |

Answers `202` with the job's snapshot. A second `POST` while one runs **joins** it (`joined: true`) and
only the links it hadn't queued are added (`queued`), so a reload, a second tab and a second paste are
all free. `400` if the body isn't a `links` array of strings, or if none of them is a Medal link and
`sweep` wasn't asked for; `503` while the server is stopping. If every link is already finished and the
sweep found nothing owed either, the answer is `200` with `{ "idle": true, "running": false,
"nothingNew": true }` — nothing to do, rather than an error.

`sweep` is "finish what's already on the queue". A page that has just drawn a grid it didn't build —
after a reload, or because a sibling tab's fetch put cards there — holds clips that may still owe a
clip page or a size probe, and nothing else in the app goes back for them. Asking the server to
complete them used to be two requests carrying a whole grid's worth of links; now it's one flag, and
the server reads its own grid. Only the queue is swept: a saved clip's url and size are final, so
re-probing one would spend a CDN round trip on a number the done list is already showing. A clip Medal
refused today is skipped too — the retry rule lives with the job, and only `force` overrides it.

What the server does with each link is the point of the endpoint. It used to be the page's business:
the page scraped the profile, then asked for the clips it yielded, then for the disguised ones' urls,
then for the sizes, and each hop was a round trip through a tab that might close. Now one job runs four
workers over four queues on the server's clock and writes every answer straight into the queue, so
closing the tab mid-fetch costs nothing but the reading of the progress line.

Those four per-stage endpoints are gone. Reaching one worker at a time was only ever useful to a client
that wanted one kind of work and nothing else, and the only client there was got the whole pipeline for
free — so the extra four surfaces were four things to keep honest and nothing that depended on them.

---

## `GET /add`

```bash
curl "http://localhost:21475/add?job=<id>&seen=140"
```

One snapshot, in the same shape the `POST` answered, plus `events`: only what has happened since the
caller's `seen`. Omit `seen` and the reply is the whole log, which is what a page that has lost its
grid needs. As on the other job endpoints, `GET` with no `?job=` names whichever fetch is running, and
answers `{ "idle": true, "running": false }` when there isn't one.

```json
{
  "job": "0a1b2c3d4e5f60718293a4b5",
  "state": "running",
  "running": true,
  "phase": "reading",
  "total": 214,
  "read": 120,
  "added": 118,
  "failed": 1,
  "dropped": 0,
  "urlsFailed": 0,
  "urlsPending": 4,
  "sizesPending": 30,
  "urlsTotal": 42,
  "sizesTotal": 118,
  "events": [
    { "link": "https://medal.tv/clips/1aaaaaaaaaaaaa", "clip": { "username": "exampleuser", "title": "…", "url": "https://cdn.medal.tv/…", "link": "https://medal.tv/clips/1aaaaaaaaaaaaa" } },
    { "link": "https://medal.tv/clips/1bbbbbbbbbbbbb", "duplicate": true },
    { "link": "https://medal.tv/clips/1ccccccccccccc", "url": "" },
    { "link": "https://medal.tv/clips/1aaaaaaaaaaaaa", "size": 10485760, "probed": true }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `state` | `running`, then `finished`, `cancelled` or `failed` |
| `phase` | `reading`, `resolving` or `sizing` — which part of the pipeline is holding the job up. Approximate by design: the workers overlap, so this is a true statement about the *waiting* work, not the only work. `reading` wins a tie |
| `total` / `read` | links the job holds / links it has got through |
| `added` | clips it put on the grid |
| `failed` | links Medal wouldn't answer |
| `dropped` | clips the grid wouldn't take, because it was full |
| `urlsFailed` | clips it paid a page for and still has no url for |
| `urlsPending` / `sizesPending` | work still queued behind the ones in flight |
| `urlsTotal` / `sizesTotal` | the whole width of those two stages, so a progress bar can be filled rather than slid. They grow as the front of the pipeline discovers work, which is the truth about a profile that keeps yielding clips |
| `stopped` | present only when a limit ended the job, and names the limit — the difference between a fetch that finished and one that gave up part way |
| `error` | present only when the job failed outright |

An event is one of: `{clip}` a new card (a copy — writing through it cannot reach the store),
`{duplicate}` the grid already had it, `{failed}` Medal wouldn't take it, `{name, count, order?}` a
profile read finished, `{name, error}` a profile read failed, `{link, url}` a disguised clip's url
(empty `url` means Medal refused, and `at` says when; `url: null` means it wasn't asked, and
`skipped: true` says why), `{link, size, probed}` a size answer.

`order` on a finished-profile event is the clip keys in the order the read reported them, and it's
only sent when a reorder actually moved something. It names **the clips that read put on the grid**,
not the whole read: a clip the grid already held isn't that read's to move, and a caller that reordered
the whole read would drag such a clip along with the ones it contributed. Both ends of the app feed
exactly those keys to the same shared `reorderSlots`, so the server's grid and the page's copy land on
the same order instead of disagreeing until the next re-read.

A fetch is capped at 2 000 links and 30 minutes. Either limit ends the job with `stopped` set rather
than hanging.

---

## `DELETE /add`

```bash
curl -X DELETE "http://localhost:21475/add?job=<id>"
```

Stops the fetch. The `?job=` id is required — falling back to "whichever is running" would let a stale
page stop a fetch a different tab started a moment ago. Replies with the counts reached:

```json
{ "job": "0a1b2c3d4e5f60718293a4b5", "cancelled": true, "read": 120, "added": 118 }
```

That reply is only the *request* to stop. The job closes out on its own tick, so a page that wants to
report the outcome keeps polling until a snapshot arrives with `running: false`.

Stopping a fetch keeps everything already on the grid — the user pressed Cancel, not Delete. "Clear
queue" is `DELETE /queue`, which stops the fetch *and* drops the clips it had collected, including any
whose read had finished but hadn't been polled yet.

---

## `POST /resolve`

One-off version of the same lookup: it answers a single clip in one request, which is the right shape
for a retry and the wrong shape for a thousand. The app's own fetch is a job rather than this, because
a fetch that outlives its tab is the whole point.

```bash
curl -N -X POST http://localhost:21475/resolve \
     -H 'content-type: application/json' \
     -d '{"links": ["https://medal.tv/clips/abc"]}'
```

Responds `application/x-ndjson`:

```json
{"link":"https://medal.tv/clips/abc","url":"https://cdn.medal.tv/mediac/…"}
{"link":"https://medal.tv/clips/def","url":""}
```

`url` is empty when Medal won't hand the clip over. Lines carry the link they belong to rather
than an index, because resolution finishes out of order and the caller may be asking for a mix of
clips it already has and clips it doesn't.

Links are deduped server-side, so the same clip pasted as a share url and an invite url only costs
one page. Nothing in the app calls this any more — the fetch is a job, and a failed download buys its
own fresh url on the server rather than asking over HTTP — but it stays as the one-request shape of the
same lookup, for a script that wants a url for a handful of clips and no job to poll.

| Limit | Value |
| --- | --- |
| Links per request | 2,000 (over the limit is a `400`, not a partial answer) |
| Parallel lookups | 12 |

The parallelism is deliberately lower than the list walks use: every disguised clip costs a full
clip page against a hard rate limit, and past ~12 the extra workers mostly earn 429s and sit out
the 10-second window they were told to wait for.

---

## `POST /download`

Downloads the selected clips into the server's output folder (`OUTPUT_DIR`) — into a dated subfolder
named for the fetch time in the browser's timezone (see the `x-badge-tz` header below), each clip as
its own `.mp4`. The file names are built by the server, from the stored filename template (see
[`/filename-settings`](#filename-settings)) and each clip's record — the caller sends no `name`. The
batch runs as a **job** (see [Jobs](#jobs)), so the save survives a reload.

The body is a JSON array of the selected clips' **links**, and nothing else:

```bash
curl -X POST http://localhost:21475/download \
     -H 'content-type: application/json' \
     -H 'x-badge-tz: America/Los_Angeles' \
     -d '["https://medal.tv/clips/abc"]'
```

Everything else is read back from the server's queue (see [`/queue`](#queue)), which already holds a
card for every clip the page can tick — the video url, the size, and the title, game and uploader a
file's name is built from. That's what lets a save be started by a tab that never held the clips, and
what keeps a batch's naming out of the page's hands: a save that finishes with every tab closed is
named by the settings on the server, not by a page that has gone away.

A link is matched by clip id, so any spelling of it works — `…/clips/abc`,
`…/games/minecraft/clips/abc`, one with a `?query` on the end. A link the queue no longer holds (the
user removed it, or another tab cleared the queue) refuses the whole request rather than quietly
saving fewer clips than were asked for.

The optional `x-badge-tz` header is the caller's IANA timezone name — the value of
`Intl.DateTimeFormat().resolvedOptions().timeZone`, so `America/Los_Angeles`. The server uses it for
both the Date and Time parts of each file name and the dated subfolder's stamp, so a July clip and a
December clip both get the user's own wall-clock time whatever zone the server itself runs in (`TZ`,
default `America/Los_Angeles`). A name the server doesn't recognise falls back to `UTC`; omit the
header and the server's own zone is used.

Answers `202` with the batch's snapshot, and `GET /download` answers it again from then on:

```json
{
  "job": "…", "total": 2, "done": 1, "failed": 0, "cancelled": false, "running": true,
  "active": [ { "index": 1, "name": "Other", "file": "Other.mp4", "bytes": 1048576, "total": 43637588 } ],
  "clips": [ { "index": 0, "file": "Minecraft_username_Best-clip-title-ever_2022-01-17_14.05.33.mp4",
               "title": "…", "game": "…",
               "username": "…", "thumbnail": "…", "link": "…", "url": "…", "date": "…", "size": 43637588 } ]
}
```

| Field | |
| --- | --- |
| `total` / `done` / `failed` | the counters the progress bar is drawn from |
| `cancelled` | whether the batch was stopped rather than completed |
| `running` | whether there's anything left to ask about — the page stops polling on `false` |
| `active` | the clips being fetched right now, with their byte counts, which is what the caption under the bar is built from. Recomputed at most every 300 ms per clip |
| `clips` | the batch's work list — see below |
| `error` | only on a batch that never got to fetch anything — see below |

A clip that fails is counted and skipped rather than ending the batch, so one dead link doesn't cost
the user the other ninety-nine.

As each clip lands, the save moves its card off the queue and onto the done list (`markSaved`); as each
one fails, it stamps `failed`/`failedAt`/`failedMessage` on the card still sitting on the queue
(`markFailed`). Both are matched by clip id, and a clip the user removed from the queue mid-batch is
ignored when its file lands. That's why there's no retry endpoint: a failed clip never left the queue,
so pressing **Download** again takes it. The marks on the snapshot's `clips` entries below are a
convenience for a page drawing the batch's own cards, not how the queue learns what happened.

`clips` is the batch's own work list — one entry per clip, in the order their links were sent — so a
page that never saw the save begin can draw the cards the progress bar is counting instead of a bar
with nothing under it. Each entry is the card the server read out of its queue (`title`, `game`,
`username`, `thumbnail`, `link`, `url`, `date`, `size`) plus the `index` and the `file` the clip is
being saved as — `file` is the name the server built from the stored template, so it's the only place
the caller learns what the clip was called. Once a clip has landed on disk, its entry also carries
`savedAs` (the name the server actually wrote, which may differ from `file` where a collision was
de-duplicated) and `savedAt`; once
one has failed, `failed: true`, `failedAt` and `failedMessage`. The
list itself is fixed when the batch is created and never grows — those fields only fill in on
entries that already exist — which is what keeps the answer small no matter how long the batch has
been running.

If the batch can't create its dated subfolder — `OUTPUT_DIR` isn't writable, or something already
sits where it should go — nothing is fetched. Every clip is counted as failed, `running` goes
straight to `false`, and the snapshot carries an `error` naming the folder, so the caller can report
the one fixable thing rather than a batch of clips that each apparently failed for their own reasons:

```json
{ "job": "…", "total": 2, "done": 0, "failed": 2, "cancelled": false, "running": false,
  "error": "Could not create the output folder: EACCES: permission denied, mkdir '/data/downloads/2026-12-07_02.55.13'",
  "active": [], "clips": [ … ] }
```

The server writes each clip to a temporary file, then renames it into place and stamps its modified
time with the clip's `date`, so the file on disk carries the moment the clip was recorded rather
than when it was downloaded.

| Limit | Value |
| --- | --- |
| Body size | 10 MB — the queue's cap (5 000 clips) times the longest link the store keeps, so a batch can never be refused for a body the queue itself would have accepted |
| Clips downloading at once | 4 (`SAVE_CONCURRENCY`), bounded by `CDN_CONNECTIONS` |

Filenames are sanitised — only the final path component of `name` is used, path separators and
control characters are stripped, and `.mp4` is appended when missing — so a hostile `name` can
never write outside the output folder. Duplicates within a batch get `_1`, `_2`, …

The name is bounded in *bytes*, not characters: a path component may be at most 255 bytes of UTF-8
on Linux and macOS, and the browser trims to 240 so the server's `.mp4` and dedup suffix still fit.
A scripted client that skips the browser is trimmed to the same number server-side.

The body must be a raw JSON array with `content-type: application/json`. The
`application/x-www-form-urlencoded` `data=<json>` encoding this endpoint used to accept is gone: a
form post is the one cross-site request another website can send without a CORS preflight, and the
content-type check (see [Cross-site requests](#cross-site-requests)) makes it unreachable.

| Status | When |
| --- | --- |
| `400` `Request body was not valid JSON.` | the body isn't JSON at all — including a form-encoded body |
| `400` `No clips selected.` | the body is JSON but holds no array of links, or an empty one |
| `400` `Clip N of this batch isn't a link — …` | an entry that isn't a text link. Refused here rather than part way through the batch, because a batch is one request and one answer |
| `400` `N of the clips you asked for … no longer in the queue (…)` | a link the queue doesn't hold, so the page's grid is out of date |
| `400` `Refusing to fetch a URL that is not an allowed Medal video URL: …` | a stored card's `url` is present but off-limits (see [Outbound requests are confined to one host](security.md#outbound-requests-are-confined-to-one-host)) |
| `409` | a batch is already running |

A card with no `url` is not a problem: a clip Medal disguises has no video url until the batch looks
one up, and a clip with no date has no date.

---

## `GET /download`

```bash
curl "http://localhost:21475/download"                 # whichever save is running
curl "http://localhost:21475/download?job=<id>"        # that one, running or finished
```

One JSON snapshot, in the shape `POST /download` answered with. This is the question a page asks on a
timer while a save runs, and the way back to a save it started and lost by reloading — or one another
tab started. Unlike `DELETE`, a `GET` without `?job=` is allowed to answer "whichever is running",
because there's only ever one batch and reading about the wrong one costs nothing.

---

## `/queue`

The queue the page is working on, and the list of what this instance has saved, both held in the
server's memory. It's what makes a reload keep the tiles, and what lets a second tab — or a third, or a
tenth — open onto the same lists instead of empty ones. There is one pair of lists per server instance,
and **a restart empties them**: nothing about either is written to disk.

```bash
curl http://localhost:21475/queue
{"clips":[],"done":[]}                          # nothing queued, nothing saved
```

`clips` is the queue — what a **Download** press would take. `done` is what this instance has written
since it started, oldest first, each card carrying the `savedAs`/`savedAt` the save actually wrote. A
clip is in exactly one of the two.

There's no login and no identity: the app binds to loopback by default, so whoever can reach the port
is the same person. It used to be keyed to a `badge_client` cookie so each browser had its own grid;
that only separated two browsers on one machine, and cost a cookie, a per-client cap and an idle sweep.
See [security.md](security.md#the-clip-queue).

A change is an **operation**, sent as `POST` with `op`, and every operation answers with both lists as
they now stand:

| `op` | Body | What it does |
| --- | --- | --- |
| `add` | `{"clips":[…],"at":"start"\|"end","job":"…"}` | Appends or prepends clips that aren't already queued; a clip that's on `done` gets a fresh queue card beside its row. `job` is optional and only a page adding a profile read's clips sends it — see below |
| `remove` | `{"links":[…],"doneIds":[…]}` | Takes those queue tiles (by link) and record rows (by `doneId`) out |
| `select` | `{"updates":[{"link":…,"selected":…}]}` | Ticks or unticks clips on the queue |
| `sizes` | `{"updates":[{"link":…,"size":…,"probed":…}]}` | Records the sizes the page has learned |
| `clearDone` | — | Empties `done` |

```bash
curl -X POST --data-binary @clips.json http://localhost:21475/queue   # {"op":"add","clips":[…]}
curl -X POST --data '{"op":"select","updates":[{"link":"https://medal.tv/games/x/clips/abc","selected":false}]}' \
  http://localhost:21475/queue
curl -X POST --data '{"op":"add","at":"start","clips":[{"link":"https://medal.tv/clips/abc"}]}' \
  http://localhost:21475/queue   # "Download again": an add of a saved clip
curl -X POST --data '{"op":"clearDone"}' http://localhost:21475/queue
```

There is no whole-queue write, and that's the point. A page sending "this is the queue" forces the server
to guess whether a card it didn't receive means "removed" or "hasn't heard yet", and guessing wrong is
how a clip silently disappears from somebody's list. It's also why the server used to have to carry a
save mark or a resolved url across from the old queue on every write: a stale tab's whole-queue
write would otherwise erase what the server itself had recorded. An operation can't erase what it
doesn't name, so no tab needs to be current to write safely:

- `add` **skips** a clip that's already queued rather than overwriting it, so a tab that has never
  heard of a clip can name it all it likes and can't replace the stored card with its own blank one.
  It's also what makes re-fetching a profile cheap: only what's new is added.
- A clip that's on `done` instead is **queued again beside its row**: a fresh card lands on `clips`,
  seeded with the resolved url and measured size the record's copy already holds (so a stale tab's add
  doesn't re-pay for them), while the old `savedAs`/`savedAt` and any failure mark stay on the row, not
  the new card. Asking for a clip you already downloaded is a request, not a mistake — you may want a
  second copy, a different file-name template, or the file back after deleting it — and the clip can now
  be on both lists at once, and can save again and grow a second row. This is what the done list's
  **Download again** button does: it names the clip in an `add`, so the clip is *copied* onto the queue
  and none of its rows are touched — a row is the record of a save that already happened, and asking for
  another copy says nothing about it.
- `select` touches `selected` and nothing else; `sizes` touches `size` and `probed` and nothing else.
- `remove` names what left, so it can't delete what another tab added in the meantime. A queue tile is
  named by `link` (a clip is only ever queued once); a record row is named by its `doneId`, because the
  same clip can hold several rows and the user's X is on one of them. Removing a tile leaves the clip's
  rows alone, and vice versa — they're different facts about the clip.
- `clearDone` is the done list's own clear. It names no clips, so it carries no payload, and what it
  frees is the room the card cap counts: a record that only shrinks one row at a time eventually
  refuses every new add. It touches nothing on disk, and it stops no jobs: the running jobs write into
  the queue, which this leaves alone.

`add` optionally names the profile read its clips came from, as `job`. A scrape's clips are the one
thing on this server that reach the queue *through a page* rather than through a job, so the write that
puts them there can be on the wire at the moment a `DELETE` empties the grid. The server can't tell that
write from one the user just asked for — the clips look identical — unless the write says which read it
came from, so a page's add names the scrape it's following. A `job` the server has marked as discarded
by a clear answers `200` with the lists as they stand and stores nothing. It's a `200` rather than a
`4xx` because the page retries a refused write three times and then tells the user the server wouldn't
store their queue — which is exactly the wrong sentence after the user emptied it.

Clips are matched by clip id, so `/clips/abc`, `/games/x/clips/abc` and a locale-prefixed spelling are
one clip everywhere. `at` is a side rather than an index — an index is a claim about a queue this tab
may not be looking at.

**Moving a clip between the two lists is the server's, not the page's.** As each file lands, the save
calls `markSaved`, which takes the card off `clips` and puts it on `done` with the name it wrote; as
each one fails it calls `markFailed`, which stamps `failed`/`failedAt`/`failedMessage` on the card that
is still sitting on `clips`. A clip removed from the queue while the batch ran is ignored when its file
lands. There is no retry endpoint and no retry list: a failed clip never left the queue, so retrying is
pressing **Download** again.

`DELETE` empties the **queue**, leaving `done` alone — and stops the fetch that's running. The fetch
spends a request per clip (a clip page, a Medal page, a CDN probe) and writes the answers into the
queue, so once the queue is empty every request still to be made is spent on a card that no longer
exists. It can't be left to the tab that started the job, because a page only ever cancels a job it
*owns*: the tab that started one may be closed, or may be a second tab that never sees this clear at
all. The server is the only place that knows the queue is gone.

A stopped fetch is emptied as well as stopped: the clips it had collected are dropped, so the snapshot
it answers with carries none. That includes a fetch that finished a moment before the clear and is no
longer running — there's nothing left to stop, but its snapshot would otherwise hand the whole list to
whoever polls next. Cancelling alone can't cover this, because a tab still following the job draws its
grid from that snapshot, so any tab still polling would put back what the user just deleted. A page's own
**Cancel** is not a clear and discards nothing: "stop fetching" says nothing about the grid, so the clips
already fetched stay on the snapshot for the page to draw.

The done list is left alone because it's the record of what this instance actually wrote, and the one
button on the bar that isn't labelled "undo" shouldn't quietly delete the only place a saved clip's
file name is shown. `clearDone` is the operation that empties it. A previously-saved clip doesn't need
the record cleared to come back: naming it in an `add` queues a fresh card beside its existing rows, and
that is exactly what **Download again** does. A restart forgets the record too, as it
forgets everything else in memory.

It does **not** touch the [links box's draft](#draft) — that's `PUT /draft` with `""`.

Two fields are the server's to write, not the page's, because both cost something to rediscover:
`savedAs`/`savedAt` (and the failure marks), stamped as each file lands or fails, and `url`/`linkFailed`/
`linkFailedAt`, stamped as each clip page is paid for. A page only ever reads them back — `cardForClip`
in `public/js/app/queue.js` doesn't send them. Withdrawing a
refusal is the one exception, and it goes through `POST /add` with `force` rather than through the
queue — the fetch decides whether a clip is worth a clip page by reading the stored mark, so the server
has to clear it before that read.

Every reply echoes what the server *kept*, so a caller can adopt the stored answer rather than its own
intent, plus a count of what actually happened: `added`/`dropped`, `removed`, `changed`, `stamped`,
`cleared`. A
card needs a `link` or a `url` — anything else can't be opened, saved or sized, so it's dropped.
`selected` is `true` unless sent as `false`, which is what lets a save job's work list (which carries
no `selected` field at all) round-trip as "these are the clips the user chose".

| Status | When |
| --- | --- |
| `400` | the body has no `op`, an unknown `op`, or the wrong payload for the `op` it names |
| `405` | `PUT` or `PATCH` — there is no whole-queue write any more |
| `413` | body over 14.1 MB, or more than 5 000 cards or updates at once |

| Limit | Value |
| --- | --- |
| Cards, across both lists | 5 000 — past that, the tail is dropped rather than the write refused, and `dropped` says how many |
| Body size | 14.1 MB — derived as 5 000 cards × 2 816 bytes, the widest card real clip data produces |

---

## `/draft`

The links box's text, held by the server so a reload or a second tab finds it. Like the queue, it's
**one string in memory**: nothing is written to disk, and a restart empties it.

```bash
curl http://localhost:21475/draft
{"text":""}

curl -X PUT --data '{"text":"https://medal.tv/u/exampleuser\nhttps://medal.tv/clips/abc"}' \
  http://localhost:21475/draft
{"ok":true,"bytes":54}
```

`PUT` because it replaces the whole thing — there's no appending, no merging, and no way to ask for
part of a text box. That also makes the write idempotent, which matters because the page sends it on a
debounce and again as it's torn down. Clearing is `{"text":""}`; there's no `DELETE` for one string.

The reply echoes the byte count rather than the text: the caller already has the text, and a page that
wrote a megabyte doesn't need it handed back.

There's no identity and no version number, exactly as with the queue. Two tabs writing at once is
last-write-wins, and the page is what keeps that from being a surprise — it declines to overwrite a box
the user is actually in (see `public/js/app/draft.js`).

| Status | When |
| --- | --- |
| `400` | the body isn't `{"text":"…"}`, or `text` isn't a string (a `null` would look like a clear) |
| `413` | `text` over 1 000 000 bytes |

| Limit | Value |
| --- | --- |
| Draft size | 1 000 000 bytes of UTF-8 — refused outright rather than truncated, because half a paste is worse than none |

---

## `/filename-settings`

The filename template the **Settings** drawer edits: which of the five parts are on, the order they go
in, and the date format. Unlike the queue and the draft, this one **is** written to disk —
`settings.json` in the server's data folder — because it's a preference someone chose deliberately.
That's also why a save can be named after its tab is gone: the server reads the template once, when the
batch starts.

```bash
curl http://localhost:21475/filename-settings
{"order":["game","username","title","date","time"],"enabled":["game","username","title","date","time"],"dateFormat":"iso"}

curl -X PUT --data '{"order":["date","time","title"],"enabled":["date","time","title"],"dateFormat":"dotted"}' \
  http://localhost:21475/filename-settings
{"order":["date","time","title","game","username"],"enabled":["date","time","title"],"dateFormat":"dotted"}
```

| Field | |
| --- | --- |
| `order` | all five part names — `game`, `username`, `title`, `date`, `time` — each exactly once, in the order they're joined |
| `enabled` | the parts that appear; a subset of `order`, no repeats, at least one |
| `dateFormat` | one of `iso` (`YYYY-MM-DD`), `compact` (`YYYYMMDD`), `dmy` (`DD-MM-YYYY`), `mdy` (`MM-DD-YYYY`), `dotted` (`DD.MM.YYYY`) |

`order` always holds all five even when a part is switched off — the panel needs the position of a
part it's about to switch back on. The name is built from the parts in `order` that are also in
`enabled`, so `order` decides the sequence and `enabled` decides the membership.

`GET` always answers `200` with a complete object, so a page never has to guess the defaults; with
nothing stored it answers the defaults. `PUT` replaces the whole thing — there's no merging
parts — which makes the write idempotent, and that matters because the page sends it on a debounce and
a second tab may send the same thing a moment later.

The reply to a successful `PUT` **is** the stored settings rather than `{ "ok": true }`, so the page
adopts what the server settled on instead of trusting what it sent. On failure the stored settings are
untouched, which is what lets the page snap the panel back to them and say so.

The rules for what's valid live in `shared/filename.js`, beside the code that turns an object into a
name — so the panel can't offer a template the server would refuse, and the two can't drift.

| Status | When |
| --- | --- |
| `400` | the body isn't a settings object — a part missing or repeated in `order`, a part in `enabled` that isn't real, nothing enabled, or an unknown `dateFormat` |
| `413` | body over 4 096 bytes |

| Limit | Value |
| --- | --- |
| Settings body | 4 096 bytes — the object is a few hundred, so the cap is room to spare, not a real ceiling |

---

[← How it works](how-it-works.md) · [Configuration →](configuration.md)
