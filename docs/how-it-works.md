# How it works

The architecture, and the interesting problems Medal presents.

---

## Shape of the system

```mermaid
flowchart LR
    UI["Browser<br/>public/js/main.js"]
    R["router.js"]
    J["src/jobs<br/>add + profile + lookup<br/>+ sizes + links + download"]
    M["src/medal"]
    C["src/cdn"]
    S["src/settings<br/>filename-settings"]
    D[("data<br/>settings.json")]
    Medal["medal.tv<br/>API and pages"]
    CDN["cdn.medal.tv<br/>video files"]

    UI -->|"POST / GET / DELETE<br/>/add, /profile, /lookup<br/>/sizes, /links, /download"| R
    UI -->|"GET / POST / DELETE<br/>/queue · GET / PUT /draft"| R
    UI -->|"GET / PUT<br/>/filename-settings"| R
    UI -.->|"every 1.5s: GET /add, /download, /profile,<br/>/lookup, /sizes, /links for a snapshot of the job"| R
    R --> J
    R --> M
    R --> C
    R --> S
    S --> D
    J -->|"names each file from<br/>the stored template"| S
    J --> M
    J --> C
    M --> Medal
    C --> CDN
```

Three top-level areas: `shared/` (one copy of the link and filename rules, used by both ends), `src/`
(the Node server), and `public/` (what the browser loads). `test/` mirrors both.

The split of labour is deliberate: **the browser decides what it wants, the server does
everything slow.** Medal's API needs a guest token, its pages need scraping, its CDN blocks
cross-origin requests, and a browser only keeps six HTTP/1.1 connections to one host — so every
fan-out happens server-side.

The long jobs (the fetch, and a save) sit in `src/jobs/` rather than in their routes, because they run
on the server's clock and outlive the request that started them. That's what lets a tab close halfway
through any of them and find the work still there — each job writes its answers into the queue as it
learns them. See [Jobs](api.md#jobs).

The fetch is one job, not four. Reading a profile, looking up pasted clip links, chasing a disguised
clip's url and probing a file size used to be four separate endpoints that the page stitched together,
passing each stage's output to the next. That worked, but the stitching lived in the tab, so a reload
midway through a big profile threw away every request it had already paid for and started buying them
again. `POST /add` takes the links the user pasted and runs all four stages itself, writing straight
into the queue. See [`POST /add`](api.md#post-add).

---

## Reading a profile

Medal's content API only filters by the poster's *numeric* id — a `userName` passed to it is
silently ignored and you get unrelated clips back. So the profile page is scraped for the id
first, then the API is paged.

Two problems make this more than a loop:

**The 1000-clip ceiling.** Medal rejects any offset of 1020 or more, so one walk can never read
past ~1020 clips. But the ceiling is *per query*, and the API sorts both newest-first and
oldest-first — so a big profile is read from both ends at once, reaching ~2040. The two walks
stop the moment one reads a clip the other already has, so the point where they meet is
*observed*, not assumed, and the status line only warns about a possibly-incomplete list when
they don't meet. The second walk only starts once the first has proved the profile is actually
big, so small profiles (almost all of them) are read with a handful of requests.

**Bigger than 2040.** The API can also filter by game, so the profile is read game by game and
each game gets its own fresh window. A profile with clips in 20 games can be read in full where
a plain walk would stop at 1020. If even that isn't enough (one game holding more than ~1020
clips), the status line says the list may be incomplete.

Each page of a walk is almost entirely waiting on Medal, and Medal serves several requests from
one guest at a time — so a walk keeps four pages in flight rather than reading strictly one
after another. Pages are still folded in the order they were asked for, so nothing about the
result changes.

---

## Guest sessions

The clip grid on a profile page isn't in the HTML; it comes from Medal's content API, which
wants an auth token. Medal hands one out to anonymous visitors — `POST /api/users` makes a
throwaway guest account and returns a key replayed as `x-authentication`.

Each guest has a budget of roughly a dozen calls, after which Medal answers 429 for about a
minute. Waiting that out is unacceptable, so a throttled guest is simply replaced: a newly
created guest is served immediately. Badge counts each guest's calls and rotates it off just
before the budget runs out, which is cheaper than discovering the limit — a walk keeps four
pages in flight, so one overrun collects four refusals. The count is an estimate, so a guest
that 429s anyway is still thrown away. Guests are the scarce resource (sign-up is rate limited
too, but recovers in seconds, so *that* endpoint does wait), so they're created one at a time
and spares sit in a pool of four, drawn cheapest-first and recycled only while they still have
budget left. Tokens never expire, so the pool is cached in the temp dir and reloaded after a
restart.

---

## Disguised clips

When Medal wants a clip to look private it doesn't withhold it — it swaps the file. `contentUrl`
comes back pointing at `privacy-protected-guest-*.mp4`, a promo reel of Medal's own branding,
and the record is flagged `requireLogin`. Downloading that gets you Medal's advert, not the clip.

The real file is available two ways:

1. **The redirect** — `GET /api/content/<id>/socialVideoUrl` answers 307 with a signed CDN url.
   One small request, no token needed.
2. **The clip page** — ~285 KB of HTML, but authoritative.

They don't always agree: the redirect sometimes points at `ugcc/content-social/…`, a separate
re-encode Medal renders for sharing. Same resolution and frame count, but a much higher bitrate
and a slightly different length. The player uses the original, so a redirect to the share render
is treated as no answer and the page is asked instead.

Which one gets asked depends on scale. For a single clip the redirect is tried first and is
usually enough. For a batch it isn't: on profiles that disguise their clips, nearly every
disguised clip comes back as the share render, so the redirect is a wasted request every time
(measured: usable for 2 of 197 disguised clips, 0 of 15 on another).

Medal rate-limits the clip page hard and answers 429 with `retry-after: 10`. A page fetch that
gave up on the first 429 was indistinguishable from a genuinely private clip — which is how
clips used to go missing silently. Retries now honour `retry-after` (a probe that retried on
0.3/1/2.5/6s recovered 19 of 67 throttled clips; one that waited out the advertised 10s
recovered 255 of 256).

**Remembering them.** Resolving a clip is the expensive part of a read, and the same clip gets
asked for more than once: the link walk chases every clip that still has no link, and a failed
download asks again. So `medal/url-cache.js` keeps the url it obtained, keyed by clip id, until the deadline
inside that url passes — it reads `auth=exp=` rather than assuming
a lifetime, and holds back a minute early so a url is never handed out on its last seconds. An
unsigned url is not cached, because there's no way to know when it dies. The one caller that
bypasses the cache is a download retry: the url that just failed is still inside its own window,
so a hit would hand back the exact dead url.

Measured on a real profile, 1323 of 1440 clips are disguised, so this is the hot path. Asking for
the same six clips twice costs six page fetches without the cache and none with it.

**Remembering the refusals too.** The cache only helps a clip that *has* a url. A clip Medal refused
has nothing to cache, and the url cache is in-memory anyway, so it dies with the process — which meant
every reload of a big profile paid for the same refusals all over again. A refusal therefore goes into
the stored card as `linkFailed` plus `linkFailedAt`, and the walk asks the queue before it asks Medal:
a clip already resolved is answered for free, and one refused inside the last day is left alone.

A day, not forever. A refusal is sometimes wrong *for a while* rather than permanently — a re-encode,
a lifted rate limit, Medal briefly broken — so a verdict that never expires is a clip that can never be
recovered. The wait is short enough that a temporarily-broken clip is picked up the next day with
nothing asked of the user, and the card says when the last attempt was ("refused, last tried Mar 4,
09:30") with an **ask again** button for the user who knows better. That button is a `force` flag on the
walk request rather than a local edit, because the server is the one that reads the stored refusal
before it spends a page.

The rule lives in `shared/link-retry.js` because both ends ask the question — the walk before it buys a
page, the page before it hands the walk a list it would only filter back out. Two copies of the number
is how one end starts chasing what the other is deliberately leaving alone.

**Bounded walks.** One walk covers at most 2,000 clip pages or 30 minutes, whichever comes first, and
says which in its snapshot. A job that never ends is a job a page can never stop waiting on. It isn't a
cap on the queue: a page still missing links simply asks again, which is what pressing **Fetch**
does.

---

## Downloading

**Byte-range fan-out.** Medal's CDN throttles every connection to about 2.5 MB/s but allows
roughly 6.25 MB/s in total, so a lone download only ever gets half the bandwidth. When you save
a clip bigger than 8 MB, the server fetches it in several byte ranges at once and stitches the
pieces back together as it writes them to disk — the parallel pieces land in one file, and the
whole clip never sits in memory. A single clip on its own takes about 3 MB/s to about 6 MB/s.

Doing it in the browser instead wouldn't help: it only keeps six connections open to the server
and spends most of them on other clips. The parallel piece count is capped (8) because Medal also
limits aggregate speed per client — pushing past that measured *slower* than a single stream.

That cap is a pool the whole server shares, so a multi-clip save splits it: with four clips
downloading at once each one gets about two pieces in flight rather than eight, and the batch
still tops out near the same 6 MB/s aggregate. Fan-out is what stops one big clip from being the
bottleneck, not what makes a large batch faster than a small one.

**Believing the CDN, and falling back when it doesn't.** A piece is only accepted if the CDN's
`Content-Range` header says it sent exactly the bytes that were asked for — the right window, the
same total the plan was built on, and a body that is neither short nor long. A 206 that omits the
header, shifts the window, or disagrees with its own `Content-Length` is rejected rather than
stitched in, because a mis-answered range is otherwise indistinguishable from a good piece and would
produce a corrupt file that still renames and reports itself as saved. When a ranged fetch fails that
way — a CDN that won't honour `Range` correctly — the partial file is discarded and the clip is
retried as one plain request, which is slower but always correct. A cancellation or a disk error is
never downgraded to that fallback; those are re-thrown, not retried as a single stream.

**Writing straight to disk.** Each clip is streamed to its own `.mp4` in a dated subfolder of the
output folder in bounded pieces, so peak memory is a fixed slice per clip no matter how big the
batch is. Several
clips download at once (up to the CDN socket cap), and the page is told which clips are in flight and
how far each has got every time it asks — a clip that fails is counted and skipped rather than
aborting the batch. Each file's modified date is stamped with the date the clip was recorded.

**Who names the file.** The server does. The page sends clip records and no filename; when a batch
starts, the server builds each name from the stored template (see
[the filename template](#the-filename-template)) and the clip's own fields, then truncates and
de-duplicates as it always has. That's what lets a save finish correctly with its tab closed: the
names were decided before the first byte, from settings the server holds rather than a page that may
be gone.

The date and time in both the file names and the subfolder's stamp are in the *browser's* timezone
rather than the server's: the page sends its IANA zone name (`America/Los_Angeles`) with the request,
and the server renders the calendar fields in that zone. A name rather than a minute offset, because
a fixed offset is wrong for half the year somewhere — a July clip and a December clip from a zone with
daylight saving need different offsets, and `Intl` with the zone name gets both right. It matters
because the server's own zone (`TZ`) may not be the user's — without it, a batch pressed at 3 a.m. PST
on a server set to UTC would be filed under `11.00.00`. An unrecognised zone name falls back to UTC,
and no header at all means the server's own zone.

**Stale links.** Every url Medal signs carries its own deadline, nested in the `auth=exp=` part of
the query string. A content list's `contentUrl` is good for about an hour; a thumbnail, a single
clip's `contentUrl`, and any url obtained from a clip page are good for about six. Either way a
queue left open long enough stops downloading. A failed fetch is re-resolved from the clip's
page link and retried once before being skipped.

**Who says a clip has been saved.** The server does, and the page never does. As each file lands, the
save moves that clip out of the queue and onto the done list (`markSaved` in
`src/queue/store.js`), and as each one fails it marks the clip still sitting in the queue
(`markFailed`). It has to be that way round: a batch runs on the server's clock and can finish with
every tab closed, so a page that stamped its own cards from the snapshots it happened to be watching
would leave a reload showing a saved clip as unsaved, and a second tab would never hear the batch
happened.

That's also why there's no retry list and no retry endpoint. A clip a batch couldn't write never left
the queue, so "retry" is pressing **Download** again — and the queue is the only place a clip can be
waiting. A clip removed from the queue mid-batch is simply ignored when its file lands, rather than
resurrected.

---

## How a page learns what's happening

Every long job answers one question the same way: **a page asks, and the answer is complete on its
own.** `POST /add`, `POST /profile`, `POST /lookup`, `POST /sizes`, `POST /links` and `POST /download`
start the work and reply `202` with a JSON snapshot; `GET` on the same path replies with that same
snapshot again, as often as the page likes. Nothing is pushed, and no connection is held open.

```mermaid
sequenceDiagram
    participant P as Page
    participant S as Server
    P->>S: POST /download (the clips' links)
    S-->>P: 202 { job, total, done: 0, running: true, clips }
    loop every 1.5s while running
        P->>S: GET /download?job=…
        S-->>P: { job, total, done: 7, active: […], running: true }
    end
    P->>S: GET /download?job=…
    S-->>P: { job, total, done: 23, running: false }
```

That property — *complete on its own* — is the whole design. A poll that is delayed, dropped, or
never sent costs nothing, because the next one draws the same bar. So there is no state in the pipe,
and therefore nothing to reconnect, replay, resume, or hand over between tabs. A reload, a
navigation, a phone locking its screen, and a tab Firefox has put in the background are all the same
thing: a question that went unanswered for a while.

The alternative was tried first and removed. Each page held a long-lived response that the server
wrote progress lines to as they happened. It works, but every line is a piece of state that exists
only in that pipe, so the design grows a machine around it: a doorbell endpoint announcing that a job
exists, a per-job stream that has to seed a late viewer, a reconnect-and-resume path, and — because
Firefox caps one origin at six persistent connections — a leader election so only one tab of six
holds the socket and relays frames to its siblings over `BroadcastChannel`. Roughly 700 lines of
client code existed to move bytes that a `GET` could have fetched.

The measured reason for the rewrite: Firefox delays a *backgrounded* tab's request for a long-lived
stream by 3–20 seconds, while short requests from the same tab go out in 1–2 ms. So a save looked
frozen in every tab except the one in front. Polling is immune to that, and it also means a tab that
opens mid-save needs no special path at all — it asks, and draws.

Two intervals, deliberately different: **1.5 s** while watching a job, because progress has to look
live, and **5 s** for the idle question "did another tab start a save?", which nobody is waiting on.
A poll that fails is retried; eight in a row (~12 s) gives up, which is longer than a container takes
to restart and short enough that a server that's gone for good frees the page in well under a minute.
A `404` means the job finished and has been forgotten, which is a different answer from "the server
isn't answering" and is drawn differently.

One consequence worth naming: **Cancel does not stop the asking.** Pressing it sends the `DELETE` and
then polls *sooner*, because the terminal snapshot — the one with `running: false` and the final
counts — is the only thing that tells the page the job is over. Stopping the poll alongside the
`DELETE` was the old behaviour, and it was harmless when the server pushed a closing line down the
stream; under polling it leaves the page locked around a bar that can never move.

`GET /profile`, `GET /lookup`, `GET /sizes` and `GET /links` also take `?seen=N`: the page passes back
the count it was last given and only the rest comes back, so a thousand-clip profile isn't re-serialised
to every open tab on every poll. It's an optimisation and nothing else — leave it off and the reply is
the same list from the beginning, which is what a page that has lost its place has to be sent.

They then part company, because they write to different places. A profile scrape's list *is* its answer,
so once it's over the whole sorted list goes out regardless of `seen` — finishing is the moment the
order becomes the one the queue is meant to read. A lookup, a size pass and a link walk each write
their answers into the queue as they land, so their `seen` slicing never stops, and a page
that comes back late can read the clips, sizes or urls off `/queue` instead of polling at all.

That difference is the reason all three are jobs at all. A disguised clip's url costs a whole clip page
(~285 KB, ~7 a second), a pasted link costs a Medal request, and a size costs a CDN round trip — and all
three used to run inside the page, streaming for as long as the tab stayed open, so a reload threw
minutes of paid-for requests away and started buying the same ones again. On the server's clock they
keep going with nobody watching, and a page that arrives halfway through is told where they got to.

---

## The queue

What the page shows is held **on the server**, in memory (`src/queue/`,
`src/routes/queue.js`). That's the difference between a page that remembers and a page that
imitates one: the browser is a renderer of server state, so a reload, a duplicated tab, or a tab
opened an hour later all ask `GET /queue` and get the same answer. Nothing is mirrored between
tabs, because there's nothing to mirror — they're all looking at the same thing.

There are two lists, and the server decides which one a clip is on. The **queue** is what the user is
working on: what a **Download** press would take. The **done list** is what this instance has written
since it started, and a clip only moves into it when its file lands. Membership is the server's to
decide for the same reason the save is: a batch can finish with every tab closed.

**In memory, deliberately, and nothing about it is written to disk.** A queue is a few minutes of work
whose cost of losing is re-pasting a link; the cost of persisting it is a file in the user's data
folder, the write-and-rescue machinery that goes with it, and a list that outlives the machine it was
meant for — a Badge that had moved its downloads folder used to come back with a grid full of clips
already saved somewhere it no longer wrote. So a server restart empties both lists, and a page reload
or a new tab does not. The `data` folder and its bind mount stay because the server's own files live
there — today that's `settings.json`, the filename template (see
[the filename template](#the-filename-template)); only the queue stopped using it.

There is one queue per server instance. It used to be keyed to a per-browser cookie, which only
separated two browsers on one machine; with no login anywhere and the port loopback-only by default,
whoever can reach the port is already the same person.

The store keeps *display* state (title, thumbnail, size, whether it's ticked) and not *work* state.
Sizes and links are expensive to obtain, so they're worth keeping; a running scrape or save is a job
with its own store and its own rules, and the queue knows nothing about either.

The queue changes by **operations** — add clips, remove clips, set selection, record sizes, clear the
record — rather than by a page handing over a whole queue. That's not a saving in bytes, it's the
thing that makes a stale tab
harmless. A page sending "this is the queue" forces the server to guess whether a card it didn't receive
means *removed* or *hasn't heard about yet*, and it used to have to carry a save mark or a resolved
url across from the old queue on every write precisely so that guess couldn't erase what the server itself
had recorded. An operation can't erase what it doesn't name: `add` skips a clip the server already holds
instead of overwriting it, `select` touches `selected` and nothing else, `remove` names the clips that
left. So no tab has to be current to write safely, and the merges that worked around stale writes are
gone.

Two of those fields record something that has already been *paid for* and can't be re-derived:
`linkFailed`/`linkFailedAt`, which is what stops a walk re-buying a clip page for a clip Medal already
refused, and `savedAs`/`savedAt`, which is the name the save actually wrote — the page's template may
have changed since, and a batch de-dups collisions with `_2` suffixes only the writer saw. Both are
written by the server as the work happens rather than by a page reporting it afterwards, because the
work outlives the page — a batch can finish with every tab closed, and so can a link walk. A page that
echoed them back would be claiming a fact it only ever heard from the server, and the one moment it
could get that wrong is the moment it matters: mid-batch, from a snapshot it joined late. So
`cardForClip` in `public/js/app/queue.js` doesn't send them.

A clip that has been saved is queued again by naming it: an `add` that matches a clip on the done list
puts a fresh card on the queue and leaves the done row exactly where it is, so the clip now sits in both
lists at once. It used to refuse, on the theory that re-reading a profile you'd half-downloaded shouldn't
quietly put the saved ones back — but that turned a paste that overlapped a finished batch into a silent
no-op, and a clip you've downloaded is a clip you may well want again: a second copy, a different
file-name template, or the file back after deleting it. It then moved the card and dropped the row, which
kept a clip out of both lists but threw away the record of the copy you already had. Keeping the row is
the better trade: the fresh card inherits the resolved `url`/`size` the record already paid for, and the
old row survives as its own history. Each save mints a fresh `doneId` on the card, so downloading the
same clip twice grows a second row rather than overwriting the first. **Download again** is that same
`add` — it copies the clip onto the queue and touches none of its rows — while **Remove** names one row
by its `doneId`, because the user's X is on one row of possibly several.

Tabs still tell each other when either list changes, over `BroadcastChannel`, so a change is instant in
every open tab rather than waiting for one of them to reload. The channel is scoped to one browser, so
it reaches the tabs sharing this page's queue right now; the server is what makes a change survive a
reload, reach a tab that opens later, or reach a tab in another browser pointed at the same server.
Both halves are needed — the channel makes a change instant, the server makes it shared.

What the channel no longer does is carry job progress. Since every tab asks the server for that
itself, there is nothing for one tab to relay to another, and no tab has to be elected to ask on the
others' behalf.

---

## The links box's draft

The queue is the server's, and so is the text in the links box (`src/routes/draft.js`,
`public/js/app/draft.js`) — one string in memory, capped at a megabyte, emptied by a restart exactly
like the queue is.

It's the one thing on the page that holds text nothing on the server can re-derive: the queue comes
back from the queue, but the paste that produced it does not. It used to live in `localStorage`, which
bought the same convenience for a reload and cost two things: a second *browser* on the same server
couldn't see it, and a draft could outlive the server it was meant for.

The page writes on a 400 ms debounce and once more from `pagehide` with `keepalive` (size-gated,
because the browser *fails* rather than downgrades a keepalive request over its 64 KiB budget), and
refuses an over-cap paste locally rather than uploading it to be refused. A sibling's change is adopted
by re-reading, never merged — but not while the user is in the box or typed in it in the last five
seconds, because this tab's own write is what announced the change and may not have landed yet. Two
tabs typing at once is last-write-wins: the server holds one string, has no version number, and has no
way to tell one tab from another. Merging two half-typed pastes is how a draft ends up containing both
of them interleaved.

---

## The filename template

The **Settings** drawer's settings — the part order, which parts are switched on, and the date format —
live on the server (`src/settings/filename-settings.js`, `src/routes/filename-settings.js`), not in one
browser's `localStorage`.

That move is what makes the rest of the naming story work. The drawer's preview and the batch's writer
read the same one object, so a preview can't promise a name the files don't have; a second tab, a
second browser and a restart all find the same template; and a batch that outlives its tab is still
named from the settings the user chose, because the server had them already. It's the only thing the
server writes to disk — `settings.json` in its data folder, written as a temp file and renamed, so a
crash mid-write can't leave half a template behind. A file the server can't parse is moved aside to a
`.corrupt-*` sibling (the newest three are kept) and the defaults are used, rather than overwriting
data the server couldn't read.

The rules for what a valid template is live in `shared/filename.js`, next to the code that turns a
template into a name, and both ends run them: the store before it writes, and the page before it
uploads anything. A rule stated twice is a rule that eventually disagrees with itself, and the
disagreement shows up as a panel showing one name and files carrying another.

The page writes on a 300 ms debounce, and a write that's refused or doesn't arrive puts the panel back
to the last settings the server confirmed and says so in the status line — a panel showing a template
the server doesn't have is worse than one that admits it failed. **Reset** is a normal write of the
defaults, sent straight away rather than on the debounce, so a reload can't land in the window between
pressing it and the write. A sibling tab's change is adopted by re-reading, exactly as with the draft.

`localStorage` is only touched once, on the first load after this change: if it still holds a template
from the old page and the server has nothing stored, that template is uploaded and the key deleted. If
the server already has settings, they win and the key is simply dropped — the server is the one the
files are named by.

---

## Shared link rules

`shared/medal-links.js` is plain ESM with no runtime imports, so the *same file* is loaded by
Node (`import`) and by the page (`/shared/medal-links.js`, via the import map in `index.html`).
This matters because the two ends have to agree: the browser decides which links are profiles,
and the server re-parses the link it is handed to find the profile name. Any drift between them
would show up as a profile being fetched as a clip.

Four more files are shared for the same reason — each holds one number or one rule that one end
enforces and the other has to describe:

| File | Who asks |
| --- | --- |
| `link-retry.js` | the walk, before it buys a clip page for a refused clip; the page, before it hands the walk a list |
| `link-walk-limits.js` | the walk and the lookup enforce their page and time bounds; the status line quotes them |
| `queue-limit.js` | the store cuts the queue and the done list off at 5,000 together; the page explains the dropped tail |
| `grid-insert.js` | the store places new clips in the queue; the page reproduces the same order in its own copy, so the tiles don't jump as a paste arrives a run at a time |

`shared/filename.js` and `shared/timezone.js` are shared the same way, and more tightly: the panel's
preview and the server's writer call the *same* `buildFilename`, so the name a user sees before
pressing **Download** is the name that lands on disk. `timezone.js` is why that works from either end —
it renders a clip's calendar fields in a named IANA zone with `Intl`, because a `Date` only knows the
machine's own zone and the server's is not the user's.

---

[← Usage](usage.md) · [API reference →](api.md)
