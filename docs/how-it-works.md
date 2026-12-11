# How it works

The architecture, and the interesting problems Medal presents.

---

## Shape of the system

```mermaid
flowchart LR
    UI["Browser<br/>public/js/main.js"]
    R["router.js"]
    J["src/jobs<br/>profile + download"]
    M["src/medal"]
    C["src/cdn"]
    Medal["medal.tv<br/>API and pages"]
    CDN["cdn.medal.tv<br/>video files"]

    UI -->|"POST /metadata,<br/>/sizes, /resolve"| R
    UI -->|"POST / GET / DELETE<br/>/profile, /download"| R
    UI -->|"GET / PUT / PATCH / DELETE<br/>/collection"| R
    R -.->|"GET /status — held open,<br/>pushed when a save opens or closes"| UI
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

The two long jobs (a profile read, a save) sit in `src/jobs/` rather than in their routes, because
they run on the server's clock and outlive the request that started them. See
[Jobs](api.md#jobs).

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
asked for more than once: the page chases every clip that still has no link, and a failed download
asks again. So `medal/url-cache.js` keeps the url it obtained, keyed by clip id, until the deadline
inside that url passes — it reads `auth=exp=` rather than assuming
a lifetime, and holds back a minute early so a url is never handed out on its last seconds. An
unsigned url is not cached, because there's no way to know when it dies. The one caller that
bypasses the cache is a download retry: the url that just failed is still inside its own window,
so a hit would hand back the exact dead url.

Measured on a real profile, 1323 of 1440 clips are disguised, so this is the hot path. Asking for
the same six clips twice costs six page fetches without the cache and none with it.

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
clips download at once (up to the CDN socket cap), and the page gets a live progress line per clip
as it starts, advances, finishes, or fails — a clip that fails is skipped rather than aborting the
batch. Each file's modified date is stamped with the date the clip was recorded.

The subfolder's name is the moment the batch started, but in the *browser's* timezone rather than
the server's: the page sends its UTC offset with the request, and the server shifts the stamp by it.
That matters because the server's own zone (`TZ`) may not be the user's — without the offset,
a batch pressed at 3 a.m. PST on a server set to UTC would be filed under `11.00.00`.

**Stale links.** Every url Medal signs carries its own deadline, nested in the `auth=exp=` part of
the query string. A content list's `contentUrl` is good for about an hour; a thumbnail, a single
clip's `contentUrl`, and any url obtained from a clip page are good for about six. Either way a
collection left open long enough stops downloading. A failed fetch is re-resolved from the clip's
page link and retried once before being skipped.

---

## The grid, and one connection per browser

The clip grid the page shows is held **on the server**, keyed to the browser by a cookie
(`src/collection/`, `src/routes/collection.js`). That's the difference between a page that remembers
and a page that imitates one: the browser is a renderer of server state, so a reload, a duplicated
tab, or a tab opened an hour later all ask `GET /collection` and get the same answer. Nothing is
mirrored between tabs, because there's nothing to mirror — they're all looking at the same thing.

The store keeps *display* state (title, thumbnail, size, whether it's ticked) and not *work* state.
Sizes and links are expensive to obtain, so they're worth keeping; a running scrape or save is a job
with its own store and its own rules, and the collection knows nothing about either.

The one thing the browser still has to negotiate is **who holds the `GET /status` connection**. Each
tab used to hold its own long-lived doorbell, and Firefox caps one origin at six persistent
connections (`network.http.max-persistent-connections-per-server`) — so six tabs spent the entire
budget on doorbells and every ordinary request the page made, including the HTML of a newly
duplicated tab, queued behind them. Chromium's cap is higher, which is why it mostly doesn't show up
there.

So the tabs elect a leader (`public/js/lib/tab-bridge.js`) and only it opens the socket, relaying each
frame to its siblings over `BroadcastChannel`, which is in-process and costs no connection at all.
The rule is *earliest boot time wins*, which is stable without negotiation: a tab that starts later
always has a later boot time, so a newcomer can never steal the role and a leader never has to defend
it. What's left is detecting a leader that vanished, which is what the heartbeat and the watchdog are
for — and the reason the peer list is rebuilt per election rather than accumulated: a tab that has
since died must not keep winning the election it's no longer part of.

`BroadcastChannel` is also the right *reach* for the collection. It's scoped to one browser, which is
exactly the scope the server's collection is keyed to, so a tab that changes the grid tells its
siblings to re-read it instantly — while a second **browser** never hears it and finds the same grid
by asking the server instead. Both halves are needed: the channel makes a change instant, the server
makes it survive a restart and reach a tab that opens later.

---

## Shared link rules

`shared/medal-links.js` is plain ESM with no runtime imports, so the *same file* is loaded by
Node (`import`) and by the page (`/shared/medal-links.js`, via the import map in `index.html`).
This matters because the two ends have to agree: the browser decides which links are profiles,
and the server re-parses the link it is handed to find the profile name. Any drift between them
would show up as a profile being fetched as a clip.

---

[← Usage](usage.md) · [API reference →](api.md)
