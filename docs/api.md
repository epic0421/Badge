# API reference

The server exposes a small HTTP API. The browser page is its only client today, but every
endpoint is plain JSON/ndjson and easy to drive with `curl`.

All endpoints are same-origin. Errors are **plain text**, not JSON — the page reads the body of
any non-OK reply and puts it straight in the status line, so a JSON envelope would just display
as `{"error":"…"}`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/metadata` | Many clip links → clip records (streamed) |
| `POST` | `/profile` | One profile link → every clip on it (job, streamed) |
| `GET` | `/profile` | Attach to a running or finished profile job |
| `DELETE` | `/profile` | Stop a profile job by id |
| `POST` | `/sizes` | Many CDN urls → file sizes (streamed) |
| `POST` | `/resolve` | Many clip links → video urls (streamed) |
| `POST` | `/download` | Selected clips → written to the output folder (job, progress streamed) |
| `GET` | `/download` | Attach to a running or finished save job |
| `DELETE` | `/download` | Stop a save job by id |
| `GET` | `/status` | Long-lived stream announcing which save job to attach to |
| `GET` | `/collection` | The clip grid this browser is showing |
| `PUT` | `/collection` | Replace it |
| `PATCH` | `/collection` | Tick or untick clips, without a full rewrite |
| `DELETE` | `/collection` | Empty it |
| `GET` `HEAD` | `/*` | Static files from `public/` and `shared/` |

A known API path called with the wrong method answers `405` with an `Allow` header rather than
falling through to the file lookup and reporting `404`.

---

## The clip record

`/metadata` and `/profile` return the same shape:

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
a whole clip page to obtain, so it isn't paid for up front. The browser asks for those
separately from `/resolve` and paints them in as they land. See
[Disguised clips](how-it-works.md#disguised-clips).

---

## Jobs

`/profile` and `/download` both run as **jobs**: the work happens on the server's clock, not on the
connection that started it. Closing the response — a reload, a navigation, a phone locking — only
detaches a *viewer*; the scrape or save carries on, and any viewer can come back to it. That's why
both are `ndjson` streams with a `snapshot` first line: a page that returns halfway through is
redrawn from the snapshot rather than by replaying the lines it missed.

Each job has an id — a UUID for a profile read, 24 hex digits for a save. The two verbs that go
with `POST` are the same on both endpoints:

```bash
curl -N "http://localhost:21475/download?job=<id>"   # attach to that job
curl -X DELETE "http://localhost:21475/download?job=<id>"   # stop it
```

`GET` with no `?job=` attaches to whichever job is currently running — that's how a reloaded page
finds its work again. A save is one at a time, so there is never any ambiguity there; up to four
profile reads can run at once, and a bare `GET` then attaches to an arbitrary one of them.
`DELETE` *requires* the id: falling back to "whichever is running" would let a stale page stop a
job a different tab started a moment ago.

| Reply | When |
| --- | --- |
| `400` | the id isn't a valid job id, or a `DELETE` omitted `?job=` |
| `404` | nothing is running (`GET` with no id), or the job is finished and forgotten |
| `409` | `POST /download` while a batch is already running |
| `503` | a `POST` while the server is shutting down — a batch started now would be cancelled before it could finish |

The two endpoints differ in what a second `POST` means. Asking for a profile that's already being
scraped **joins** that job, because a second walk of the same profile only costs Medal the work.
A second `POST /download` is refused with `409` instead — the reply tells the caller to
`GET /download` the one running.

It isn't a folder clash: each batch gets its own dated subfolder, and a batch that starts the same
second as one that just ended gets `_1`, `_2`, … It's the CDN socket pool. Every save shares one
fixed set of connections to `cdn.medal.tv`, because Medal caps aggregate speed rather than
per-connection speed, so two batches at once don't finish any sooner — they only make each other
slower while doubling what's in flight.

A finished job stays addressable for an hour, so a page that reloads late is still told how its
work ended rather than handed a `404`; past that (or past the most recent 20) it's forgotten.

`DELETE` replies with JSON rather than the usual plain text, because the caller needs the counts —
a batch stopped with 12 clips saved and 1 failed has to be reported accurately, and the page may
not be attached any more to hear it from the stream. `/download` reports the batch's counters:

```json
{ "job": "…", "cancelled": true, "total": 23, "done": 12, "failed": 1 }
```

`/profile` reports how far the scrape got instead:

```json
{ "job": "…", "cancelled": true, "clips": 180 }
```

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
| `POST` must carry `content-type: application/json` | `415` |

Requiring JSON is the load-bearing one: a cross-origin form post can only ever be
`x-www-form-urlencoded`, `multipart/form-data` or `text/plain`, so no cross-site `POST` can be
crafted that passes. `GET` and `HEAD` are not gated — they only read, and a cross-origin `GET`
cannot be turned into a write.

A request that sends neither `Origin` nor `Sec-Fetch-Site` is not from a browser — `curl`, a
monitoring probe, a script — and is allowed through. That is deliberate: this API is documented for
`curl`, and the gate is a browser defence, not authentication. See [Security](security.md) for what
still needs a reverse proxy if you expose the port.

---

## `POST /metadata`

```bash
curl -N -X POST http://localhost:21475/metadata \
     -H 'content-type: application/json' \
     -d '{"urls": ["https://medal.tv/clips/abc", "https://medal.tv/clips/def"]}'
```

Responds `application/x-ndjson` — one record per line, flushed as soon as it's ready, so the
page can start drawing immediately instead of waiting for the slowest link:

```json
{"i":1,"username":"…","title":"…","game":"…","date":"…","url":"…","thumbnail":"…"}
{"i":0,"username":"…","title":"…","game":"…","date":"…","url":"…","thumbnail":"…"}
```

`i` is the index into the urls that were sent, so the caller can restore the original order
(which decides where clips land in the collection) even though lines arrive out of order. A link
whose line never arrived stays a hole, which the caller reports as not-found.

| Limit | Value |
| --- | --- |
| Links per request | 500 (extras are dropped, not rejected) |
| Parallel scrapes | 20 |

Each link is looked up through Medal's API directly rather than by fetching the clip's page — a
few times quicker and a fraction of the download. The page is only fetched as a fallback, if the
API doesn't know the clip.

---

## `POST /profile`

```bash
curl -N -X POST http://localhost:21475/profile \
     -H 'content-type: application/json' \
     -d '{"url": "https://medal.tv/u/username"}'
```

Responds `application/x-ndjson`. The scrape runs as a **job** on the server's clock (see
[Jobs](#jobs)), so closing the connection only detaches a viewer — the read carries on and can be
re-attached to. Each line reports where the scrape has got to:

```json
{"status":"snapshot","job":"…","url":"…","state":"running","count":120,"clips":[…]}
{"status":"progress","job":"…","count":180,"newClips":[…]}
{"status":"result","job":"…","username":"…","clips":[…],"note":"","error":""}
{"status":"cancelled","job":"…","count":180}
```

The first line is always a `snapshot`: everything read so far, so a page that reloaded halfway is
redrawn from it rather than by replaying the lines it missed. `joined` appears on that line only for
a `POST` that attached to a scrape already running rather than starting one — it's what lets a page
tell its own scrape from another tab's. A `GET` re-attach carries no `joined` key at all.
`progress` lines carry only what the latest page added. On a scrape that has already finished,
`clips` is empty — its clips arrive on the
`result` line that follows in the same tick, so there's no point serialising a thousand of them
twice. The closing `result` line is the same shape the old blocking reply had —
`{ username, clips, note, error }` — so nothing downstream changed.

`note` carries a ready-made explanation when the profile couldn't be read in full ("Medal rate
limited us, so some clips are missing"), or when the profile is simply empty. `error` is reserved
for what's worth retrying — without that split, a quiet profile and a broken fetch look
identical.

The clips arrive without their video urls (most of a profile's clips are disguised); the browser
fills those in from `POST /resolve`.

| Limit | Value |
| --- | --- |
| Clips per profile | 5,000 |
| Page size | 60 (the largest the API accepts) |
| Concurrent profile jobs | 4 (a fifth is refused with `429`) |

Asking for a profile that's already being scraped **joins** that job rather than starting a second
one, so two tabs reading the same profile cost Medal one walk.

---

## `POST /sizes`

```bash
curl -N -X POST http://localhost:21475/sizes \
     -H 'content-type: application/json' \
     -d '{"urls": ["https://cdn.medal.tv/…"]}'
```

Responds `application/x-ndjson`: `{"i":0,"bytes":43637588}`. `bytes` is `0` when the size is
unknown, and any url that isn't on Medal's CDN gets a free "unknown" rather than being fetched.

Probing from the browser is slow — it only holds a handful of HTTP/1.1 connections to the server,
so a 137-clip profile trickles through four at a time and each probe pays for a
browser→server→CDN round trip. Asking the server instead lets the probes run 32-wide straight to
the CDN, which measured ~10× faster on a full profile.

| Limit | Value |
| --- | --- |
| Urls per request | 5,000 |
| Body size | 4 MB |
| Parallel probes | 32 |

---

## `POST /resolve`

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

Links are deduped server-side, so the same clip pasted as a share url and an invite url only
costs one page. It also fixes a collection that has gone stale: a download that fails comes back
through this endpoint for a fresh url and retries once before giving up.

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
its own `.mp4` — and streams progress back as `application/x-ndjson`. The batch runs as a **job**
(see [Jobs](#jobs)), so the save survives a reload. The body is a JSON array of clip records:

```bash
curl -N -X POST http://localhost:21475/download \
     -H 'content-type: application/json' \
     -H 'x-badge-tz: 480' \
     -d '[{"url":"https://cdn.medal.tv/…","name":"Minecraft_title","date":"2022-01-17T14:05:33.000Z","size":43637588,"link":"https://medal.tv/clips/abc"}]'
```

The optional `x-badge-tz` header is the caller's UTC offset in minutes — the value of JavaScript's
`Date.prototype.getTimezoneOffset()`, so `480` for UTC−8. The server stamps the dated subfolder with
the fetch time shifted into that zone, so whatever zone the server itself runs in (`TZ`,
default `America/Los_Angeles`) the folder is still named with the user's wall-clock time. Omit the
header and the server's own local time is used.

The first line is a `snapshot` of where the batch stands, then one line per clip as it moves, then a
closing `batch` line:

```json
{"status":"snapshot","job":"…","total":2,"done":1,"failed":0,"cancelled":false,"running":true,"active":[…],"clips":[…]}
{"index":0,"name":"Minecraft_title","file":"Minecraft_title.mp4","status":"start"}
{"index":0,"file":"Minecraft_title.mp4","status":"progress","bytes":1048576,"total":43637588}
{"index":0,"file":"Minecraft_title.mp4","status":"done","bytes":43637588}
{"index":1,"name":"Other","file":"Other.mp4","status":"error","error":"CDN responded 403"}
{"status":"batch","job":"…","ok":1,"failed":1,"cancelled":false}
```

`index` is the position in the array that was sent, so the caller can match a line to its clip
without the two ends agreeing on order. `progress` lines are throttled to at most one per clip per
300 ms. A clip that fails is reported and skipped — the batch continues — and the stream ends when
every clip has been attempted.

The snapshot's `clips` array is the batch's own work list — one entry per clip, in the order they
were sent — so a viewer that attached halfway through can draw the cards the progress bar is
counting instead of a bar with nothing under it. Each entry echoes back the fields the caller sent
(`title`, `name`, `game`, `username`, `thumbnail`, `link`, `url`, `date`, `size`) plus the `index`
and the `file` the clip is being saved as. It is the work list rather than a record of what
happened, so it's fixed when the batch is created and never grows.

If the batch can't create its dated subfolder — `OUTPUT_DIR` isn't writable, or something already
sits where it should go — nothing is fetched. Every clip is counted as failed and the closing line
carries an `error` naming the folder, so the caller can report the one fixable thing rather than a
batch of clips that each apparently failed for their own reasons:

```json
{"status":"batch","job":"…","ok":0,"failed":2,"cancelled":false,"error":"Could not create the output folder: EACCES: permission denied, mkdir '/data/downloads/2026-12-07_02.55.13'"}
```

The server writes each clip to a temporary file, then renames it into place and stamps its modified
time with the clip's `date`, so the file on disk carries the moment the clip was recorded rather
than when it was downloaded.

| Limit | Value |
| --- | --- |
| Body size | 4 MB |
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

---

## `GET /status`

A long-lived `text/event-stream` that tells an open page when there's a save worth attaching to.
The page holds one open for as long as it's showing; the server sends a frame when a batch opens or
closes.

```bash
curl -N http://localhost:21475/status
data: {"running":false}     # nothing is running — sent the moment you connect
data: {"running":true}      # a save started; attach with GET /download
data: {"running":false}     # and it's over
```

It's a doorbell, not a job endpoint: it never carries clip data or a job id, and a page that hears
it goes and asks `GET /download` — a bare one, which attaches to whichever save is running — which
is where the snapshot and the live events are defined. The id is deliberately left out: it's what
`DELETE` requires, so publishing it would let anyone who can reach the port stop a save. Only saves
are announced — several profile reads can run at once, and which one a page may cancel is a fact
about that page rather than about the job.

A comment line (`: keepalive`) is written every 25 s so a proxy can't decide an idle connection is
dead. `EventSource` reconnects on its own if the connection drops.

The page holds **one connection per browser, not per tab**: the tabs elect a leader, and it relays
each frame to its siblings over `BroadcastChannel`. That's not an optimisation — Firefox caps a single
origin at six persistent connections, so a browser with one doorbell per tab spends its whole budget
on doorbells and every ordinary request queues behind them.

| Limit | Value |
| --- | --- |
| Concurrent listeners | 64 — past that, `503` (a browser holds one, however many tabs it has open) |

---

## `/collection`

The clip grid the page is showing, held on the server. It's what makes a reload keep the tiles, and
what lets a second tab — or a third, or a tenth — open onto the same list instead of an empty one.

```bash
curl -c jar -b jar http://localhost:21475/collection
{"clips":[]}                                  # nothing stored yet

curl -c jar -b jar -X PUT --data-binary @clips.json http://localhost:21475/collection   # replace the grid
{"clips":[{"link":"https://medal.tv/games/x/clips/abc","title":"…","selected":true}]}
```

The browser is identified by a `badge_client` cookie the server mints on its first reply, so there's
nothing to log in to. It's `HttpOnly; SameSite=Strict; Path=/` and a session cookie: every tab and
window of one browser shares a collection, another browser on the same machine never sees it, and
closing the browser discards it. See [security.md](security.md#the-collection-cookie).

`PUT` (which `curl` sends as `-X PUT`) replaces the grid wholesale; there is no merge, because a merge
would have to guess whether a card missing from a write meant "removed" or "not sent yet", and guessing
wrong is how a clip silently disappears from somebody's list. `PATCH` only touches `selected`, which is
the most common write there is — ticking "select all" on a thousand clips is one request, not a thousand.

```bash
curl -b jar -X PATCH --data '{"updates":[{"link":"https://medal.tv/games/x/clips/abc","selected":false}]}' \
  http://localhost:21475/collection
```

Every reply echoes what the server *kept*, so a caller can adopt the stored answer rather than its own
intent. A card needs a `link` or a `url` — anything else can't be opened, saved or sized, so it's
dropped. `selected` is `true` unless sent as `false`, which is what lets a save job's work list (which
carries no `selected` field at all) round-trip as "these are the clips the user chose".

| Status | When |
| --- | --- |
| `400` | the body isn't `{"clips": […]}` or `{"updates": […]}` |
| `404` | `PATCH` for a browser with nothing stored — send the whole grid instead |
| `413` | body over 4 MB, or more than 5 000 selection updates at once |

| Limit | Value |
| --- | --- |
| Cards per collection | 5 000 — past that, the tail is dropped rather than the write refused |
| Collections held | 8 browsers — the least recently written is evicted |
| Idle collection | reaped after 7 days |

---

[← How it works](how-it-works.md) · [Configuration →](configuration.md)
