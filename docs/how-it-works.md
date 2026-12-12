# How it works

The architecture, and the interesting problems Medal presents.

---

## Shape of the system

```mermaid
flowchart LR
    UI["Browser<br/>public/js/main.js"]
    R["router.js"]
    J["src/jobs<br/>profile + lookup + sizes<br/>+ links + download"]
    M["src/medal"]
    C["src/cdn"]
    Medal["medal.tv<br/>API and pages"]
    CDN["cdn.medal.tv<br/>video files"]

    UI -->|"POST / GET / DELETE<br/>/profile, /lookup, /sizes<br/>/links, /download"| R
    UI -->|"GET / POST / DELETE<br/>/collection · GET /retry"| R
    UI -.->|"every 1.5s: GET /download, /profile, /lookup,<br/>/sizes, /links for a snapshot of the job"| R
    R --> J
    R --> M
    R --> C
    J --> M
    J --> C
    M --> Medal
    C --> CDN
```

Three top-level areas: `shared/` (one copy of the link rules, used by both ends), `src/` (the
Node server), and `public/` (what the browser loads). `test/` mirrors both.

The split of labour is deliberate: **the browser decides what it wants, the server does
everything slow.** Medal's API needs a guest token, its pages need scraping, its CDN blocks
cross-origin requests, and a browser only keeps six HTTP/1.1 connections to one host — so every
fan-out happens server-side.

The five long jobs (a profile read, a paste of clip links, a size pass, a link walk, a save) sit in
`src/jobs/` rather than in their routes, because they run on the server's clock and outlive the request
that started them. That's what lets a tab close halfway through any of them and find the work still
there — each job writes its answers into the stored grid as it learns them. See [Jobs](api.md#jobs).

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
the stored card as `linkFailed` plus `linkFailedAt`, and the walk asks the grid before it asks Medal:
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
cap on the collection: a page still missing links simply asks again, which is what pressing **Fetch**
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

**Writing straight to disk.** Each clip is streamed to its own `.mp4` in a dated subfolder of the
output folder in bounded pieces, so peak memory is a fixed slice per clip no matter how big the
batch is. Several
clips download at once (up to the CDN socket cap), and the page is told which clips are in flight and
how far each has got every time it asks — a clip that fails is counted and skipped rather than
aborting the batch. Each file's modified date is stamped with the date the clip was recorded.

The subfolder's name is the moment the batch started, but in the *browser's* timezone rather than
the server's: the page sends its UTC offset with the request, and the server shifts the stamp by it.
That matters because the server's own zone (`TZ`) may not be the user's — without the offset,
a batch pressed at 3 a.m. PST on a server set to UTC would be filed under `11.00.00`.

**Stale links.** Every url Medal signs carries its own deadline, nested in the `auth=exp=` part of
the query string. A content list's `contentUrl` is good for about an hour; a thumbnail, a single
clip's `contentUrl`, and any url obtained from a clip page are good for about six. Either way a
collection left open long enough stops downloading. A failed fetch is re-resolved from the clip's
page link and retried once before being skipped.

**Who remembers what failed.** The clips a batch tried and didn't write are the server's record, not
the page's (`GET /retry`). It used to be a page-side array built from the snapshots that page happened
to be watching — so a reload lost it, and a batch that finished with every tab closed never produced
one at all. Only a batch that ran to the end is recorded: a cancelled one stopped early, so its
unsaved clips may never have been reached, and a batch whose output folder couldn't be made failed
every clip for one reason the user can go and fix. Whether each one is *worth* offering again is
worked out when someone asks rather than when the batch ends, because that answer depends on the grid
as it is now — a clip Medal refused is a guaranteed second failure until the link walk wins a url for
it, and then it isn't.

---

## How a page learns what's happening

Every long job answers one question the same way: **a page asks, and the answer is complete on its
own.** `POST /profile`, `POST /lookup`, `POST /sizes`, `POST /links` and `POST /download` start the work
and reply `202` with a JSON snapshot; `GET` on the same path replies with that same snapshot again, as
often as the page likes. Nothing is pushed, and no connection is held open.

```mermaid
sequenceDiagram
    participant P as Page
    participant S as Server
    P->>S: POST /download (the clips)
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
the same list from the beginning, which is what a page that has lost its grid has to be sent.

They then part company, because they write to different places. A profile scrape's list *is* its answer,
so once it's over the whole sorted list goes out regardless of `seen` — finishing is the moment the
order becomes the one the collection is meant to read. A lookup, a size pass and a link walk each write
their answers into the stored collection as they land, so their `seen` slicing never stops, and a page
that comes back late can read the clips, sizes or urls off `/collection` instead of polling at all.

That difference is the reason all three are jobs at all. A disguised clip's url costs a whole clip page
(~285 KB, ~7 a second), a pasted link costs a Medal request, and a size costs a CDN round trip — and all
three used to run inside the page, streaming for as long as the tab stayed open, so a reload threw
minutes of paid-for requests away and started buying the same ones again. On the server's clock they
keep going with nobody watching, and a page that arrives halfway through is told where they got to.

---

## The grid

The clip grid the page shows is held **on the server**, in one JSON file (`src/collection/`,
`src/routes/collection.js`). That's the difference between a page that remembers and a page that
imitates one: the browser is a renderer of server state, so a reload, a duplicated tab, or a tab
opened an hour later all ask `GET /collection` and get the same answer. Nothing is mirrored between
tabs, because there's nothing to mirror — they're all looking at the same thing.

There is one grid per server instance, and it lives in `data/collection.json` (under `DATA_DIR`), so
a restart comes back to the same list rather than an empty one. It used to be keyed to a per-browser
cookie, which only separated two browsers on one machine; with no login anywhere and the port
loopback-only by default, whoever can reach the port is already the same person.

If that file can't be parsed — a container killed mid-write, a disk that filled — the server starts
empty but first renames the unreadable bytes to a `collection.json.corrupt-<time>` sibling, so the
next write can't destroy a grid it simply couldn't read. Only the newest three of those are kept: a
grid that goes unreadable once and then keeps starting empty would otherwise leave one full
serialisation of an unreadable grid per restart, forever, in the folder the user bind-mounted.

The store keeps *display* state (title, thumbnail, size, whether it's ticked) and not *work* state.
Sizes and links are expensive to obtain, so they're worth keeping; a running scrape or save is a job
with its own store and its own rules, and the collection knows nothing about either.

The grid changes by **operations** — add clips, remove clips, set selection, record sizes — rather than
by a page handing over a whole grid. That's not a saving in bytes, it's the thing that makes a stale tab
harmless. A page sending "this is the grid" forces the server to guess whether a card it didn't receive
means *removed* or *hasn't heard about yet*, and it used to have to carry a download mark or a resolved
url across from the old grid on every write precisely so that guess couldn't erase what the server itself
had recorded. An operation can't erase what it doesn't name: `add` skips a clip the grid already holds
instead of overwriting it, `select` touches `selected` and nothing else, `remove` names the clips that
left. So no tab has to be current to write safely, and the merges that worked around stale writes are
gone.

Two of those fields record something that has already been *paid for* and can't be re-derived:
`savedAs`/`savedAt`, which is what makes a card say "Downloaded", and `linkFailed`/`linkFailedAt`,
which is what stops a walk re-buying a clip page for a clip Medal already refused. Both are written by
the server as the work happens rather than by a page reporting it afterwards, because the work outlives
the page — a batch can finish with every tab closed, and so can a link walk.

Tabs still tell each other when the grid changes, over `BroadcastChannel`, so a change is instant in
every open tab rather than waiting for one of them to reload. The channel is scoped to one browser, so
it reaches the tabs sharing this page's grid right now; the server is what makes a change survive a
reload, reach a tab that opens later, or reach a tab in another browser pointed at the same server.
Both halves are needed — the channel makes a change instant, the server makes it durable.

What the channel no longer does is carry job progress. Since every tab asks the server for that
itself, there is nothing for one tab to relay to another, and no tab has to be elected to ask on the
others' behalf.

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
| `collection-limit.js` | the store cuts the grid off at 5,000; the page explains the dropped tail |
| `grid-insert.js` | the store places new clips in the grid; the page reproduces the same order in its own copy, so the tiles don't jump as a paste arrives a run at a time |

---

[← Usage](usage.md) · [API reference →](api.md)
