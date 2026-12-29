# API reference

The default base URL is `http://localhost:21475`. Successful API responses are JSON
(`application/json; charset=utf-8`) with `Cache-Control: no-store`; errors are plain text. Browser
writes use same-origin checks, and `POST` and `PUT` require `content-type: application/json`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/add` | Start or join a fetch job |
| `GET` | `/add` | Read a fetch snapshot, optionally with `job` and `seen` |
| `DELETE` | `/add?job=<id>` | Cancel a fetch |
| `POST` | `/download` | Start a download job |
| `GET` | `/download` | Read a download snapshot, optionally with `job` and `seen` |
| `DELETE` | `/download?job=<id>` | Cancel a download |
| `GET` | `/queue` | Read the queue and done list |
| `POST` | `/queue` | Apply one queue operation |
| `DELETE` | `/queue` | Empty the queue, leaving the done list |
| `GET` | `/draft` | Read the links-box draft |
| `PUT` | `/draft` | Replace the draft |
| `GET` | `/filename-settings` | Read filename settings |
| `PUT` | `/filename-settings` | Replace filename settings |
| `GET` | `/healthz` | Fixed liveness response |
| `GET`, `HEAD` | `/*` | Serve static files from `public/` and `shared/` |

A known API path with the wrong method returns `405` and an `Allow` header.

## Page view state

The initial HTML is rendered for the current view. The URL may contain these view-only parameters:

- `page`: the one-based queue page; omitted or `1` means the first page.
- `state`: the selected state filter: `all`, `queued`, `downloading`, `failed`, or `waiting`; omitted means `all`.
- `filter`: the title filter text.
- `donePage`: the one-based done-list page; omitted or `1` means the first page.

Invalid page or state values fall back to their defaults. These parameters do not change the stored queue, selection, or downloaded files. The browser updates them with `history.replaceState` and preserves unrelated URL parameters.

## Jobs

Job ids are 24 lowercase hexadecimal characters. When jobs are registered, the registry sweeps
finished jobs older than one hour and retains at most 20 finished entries; polling a forgotten id
returns `404`.

### Fetch

`POST /add` accepts:

```json
{
  "links": ["https://medal.tv/u/exampleuser", "https://medal.tv/clips/abc"],
  "force": false,
  "sweep": false
}
```

`links` is required and must be an array of strings. Blank entries are discarded, and at most 5,000
non-empty links are accepted per request; an empty array is valid for `sweep: true`. `force` asks
again for a refused clip. `sweep` also finishes outstanding work in the stored queue. A successful
start or join returns `202` with a job snapshot. If there is nothing new, the server returns `200`
with `idle: true` and optionally `nothingNew: true`. Invalid input returns `400`; shutdown returns
`503`.

`GET /add?job=<id>&seen=<n>` returns the snapshot and only events after `seen`. The response's
`seen` field is the total event count, so it can be used as the next cursor. Omit `seen` to get the
whole event log. `GET /add` without an id returns the most recently registered running fetch that has
not closed, or `{ "idle": true, "running": false }`. A named job that has been forgotten returns `404`.
`DELETE /add?job=<id>` requires the id and requests cancellation; the final snapshot arrives through
polling.

The snapshot includes `job`, `state`, `running`, `phase`, `total`, `read`, `added`, `failed`,
`dropped`, `urlsFailed`, pending/total URL and size counts, `events`, `seen`, and optional `stopped`
or `error` fields. Events can represent inserted cards, duplicates, failures, profile results, URL
answers, and size answers.

### Download

`POST /download` accepts a JSON array of clip links, with at most 5,000 entries and each clip included
only once. Each entry must be an HTTPS Medal page URL containing `/clips/<id>`; off-host lookalikes,
links without a Medal clip id, and duplicate clip keys are refused before a job starts.
Downloads use the server's configured `TIMEZONE` for filenames and batch folder stamps; the
`x-badge-tz` header is not used.

The server resolves each link from the queue and done list, with a fresh queue card taking precedence
over an older record row. A link present in neither list refuses the whole batch. A running batch
returns `409` to another `POST /download`. A successful start returns `202` with a snapshot.

`GET /download?job=<id>&seen=<n>` returns the batch snapshot. For downloads, `seen` is a clip count,
not an event offset: while running, `clips` contains tasks after that count, and a terminal snapshot
always contains the complete work list. `DELETE /download?job=<id>` requires the id and requests
cancellation. The final counts come from the terminal snapshot, not just the cancel response.

A download snapshot includes `job`, `total`, `done`, `failed`, `cancelled`, `running`, `count`,
`active`, `clips`, and optional `error`. The final snapshot includes the complete work list.

## Queue operations

`GET /queue` returns `{ "clips": [...], "done": [...] }`. Every stored card must include a valid Medal
page link; URL-only cards are rejected. `POST /queue` accepts one operation:

```json
{ "op": "add", "clips": [...], "at": "start" }
{ "op": "remove", "links": ["https://medal.tv/clips/abc"], "doneIds": ["row-id"] }
{ "op": "select", "updates": [{ "link": "https://medal.tv/clips/abc", "selected": false }] }
{ "op": "sizes", "updates": [{ "link": "https://medal.tv/clips/abc", "size": 1024, "probed": true }] }
{ "op": "clearDone" }
```

`at` may be `start` or `end`. Queue tiles are removed by `link`; done rows are removed by `doneId`.
The combined queue and done-list cap is 5,000 cards. A done-list-only save that would exceed the cap
fails and removes the new file instead of creating an unrecorded row. A nonzero size is final even if
`probed` is false; `probed: true` with size zero means a settled answer with no measurable size.

`DELETE /queue` cancels active jobs and empties only the queue. The done list and files on disk remain.

## Draft and filename settings

`GET /draft` returns `{ "text": "..." }`. `PUT /draft` accepts `{ "text": "..." }`; the text limit is
1,000,000 UTF-8 bytes after JSON parsing. The transport limit allows for JSON escaping (up to six
times the text limit plus 4,096 bytes). The draft is memory-only.

`GET /filename-settings` returns an object with `order`, `enabled`, and `dateFormat`. `PUT` replaces
the whole object. `order` contains every part exactly once; `enabled` is a non-empty subset;
`dateFormat` is one of `iso`, `compact`, `dmy`, `mdy`, or `dotted`. The request body limit is 4,096
bytes. Invalid input returns `400`; a disk write failure returns `500` and leaves the previous
settings in use. Settings are persisted atomically in `settings.json`.

## Errors and access

- `400`: malformed input, an invalid job id, or a disallowed `Host` header.
- `403`: a cross-site browser write was refused.
- `404`: a named job is finished and forgotten.
- `405`: the path is known but the method is not allowed; `Allow` lists valid methods.
- `409`: another download is running.
- `413`: request body too large.
- `415`: a `POST` or `PUT` did not carry a JSON content type.
- `429`: the client exceeded the rate limit; `Retry-After` is supplied.
- `500`: an unexpected handler failure or a filename-settings disk write failure.
- `503`: the server is shutting down.

`GET /healthz` returns `{"status":"ok"}` and is exempt from the host, origin, and rate-limit gates.
It does not expose configuration or queue data.
