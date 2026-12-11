# Development

## Tests

No dependencies — it uses Node's built-in test runner.

```bash
npm test          # or: node --test test/
```

The suite covers the parts with real logic behind them, not the wiring (the runner prints the
total — it's grown since this doc was written, and a number here only goes stale):

| Area | What's checked |
| --- | --- |
| Link parsing | every spelling of a clip dedupes to one; run-together pastes split; near-miss hosts (`notmedal.tv`) don't |
| Cross-site gate | a foreign `Origin` refused, `Sec-Fetch-Site` honoured, a non-JSON `POST` refused, `curl` still allowed |
| Static serving | path traversal, symlink escapes, sibling directories sharing the root's name, malformed escapes |
| CDN allow-list | wrong port, wrong scheme, wrong host all refused |
| `isUsableVideoUrl` | Medal's stand-in and its share re-encode both refused |
| CDN socket budget | a piece cancelled while queued for a socket never fetches |
| Size probes | `content-range` and `content-length` both read, a redirect off-host refused |
| Request bodies | oversized bodies, and a multi-byte character split across chunks surviving |
| Retry policy | `retry-after` honoured and capped, sockets released between attempts |
| Worker pool | input order preserved, limit honoured, first error propagated |
| `/metadata`, `/resolve` | ndjson streaming, out-of-order records, fast clips flushed before slow ones finish |
| Profile jobs | snapshot/progress/result lines, re-attaching mid-scrape, joining a scrape already running, cancel-by-id |
| `/download` | files written to disk, stale-url retry, per-file modified date set to the clip's date, name sanitising and de-duplication, per-clip failure skipped |
| Download jobs | job attach and snapshot, the snapshot carrying the batch's cards, cancel reporting its counters, job-id validation on both verbs, a second batch refused with 409 |
| Status channel | a client told the current state on connect, every client hearing a batch open and close, a hung-up socket dropped, the doorbell never carrying a job id |
| `/status` route | the stream opening with the current state and staying open, and a batch started after a page connects ringing that page — the only test that boots the route against the job store |
| Collection store | replace-not-merge writes, cards that aren't clip-shaped dropped, the card and client caps, eviction never taking the newest, a read keeping a grid alive |
| Collection identity | ids unguessable and round-tripping, a hand-made id ignored, a bogus one not hiding a good one, the cookie's flags on the wire |
| `/collection` route | a fresh browser given an identity by its first read, one browser never seeing another's grid, a body that isn't a clip list refused rather than taken as "cleared", `PATCH` of a gone collection answering `404`, a cross-site write refused — the only test that boots the route through the router and the access gate |
| Shutdown | a running batch cancelled and its temp file cleaned before exit, a batch asked for during shutdown refused, a profile read waited for rather than abandoned |
| Leaving the page (browser) | a refresh during a save or a fetch not prompted for, and one that isn't |
| Job viewer (browser) | the `ready`/`promise` handshake settling on every path, cancel-by-id, a job that vanished |
| Save handling (browser) | a second tab reported as busy, a reload re-attaching to the running batch, nothing running reported idle, the snapshot's cards reaching the caller that draws them, a mirrored card that already has a size marked final |
| Save progress bar (browser) | counts kept while the bar is held back, and drawn the moment it's released rather than on the next event |
| Status watch (browser) | an idle page going to look when the doorbell rings, a busy page holding the bell and retrying, a bell naming no save ignored, a tab promoted to leader opening the connection it wasn't holding |
| Tab bridge (browser) | exactly one leader however many tabs, a follower opening no socket at all, the leader feeding its frames to its siblings, a leader closing or dying silently handing the role over, two tabs holding an election at once agreeing on the winner |
| Filename boot script | the inline copy in `index.html` still agrees with `lib/filename.js` |
| Filenames, filtering, formatting | part ordering and toggling, date formats, AND-matching, byte formatting, names trimmed by byte and never mid-character |

Everything is pure Node — no external tools needed to run the suite.

---

## Where to start reading

The tree is grouped by *what a file is for*, not by which runtime it runs in.

```
server.js                HTTP server: timeouts, security headers, Host allow-list, shutdown

shared/
  medal-links.js         link parsing — imported by BOTH the server and the browser
  filename-limit.js      the 255-byte path-component limit — same reason

src/                     the server
  config.js              shared constants and environment configuration
  router.js              the route table (method checks, error shapes)

  routes/                one file per endpoint — start here to follow a request
    clips.js             POST /metadata (many clip links -> clip records)
    profile.js           POST/GET/DELETE /profile (a whole medal.tv/u/<name> profile, as a job)
    sizes.js             POST /sizes (bulk file-size probe, streamed)
    resolve.js           POST /resolve (streams clip video urls)
    download.js          POST/GET/DELETE /download (writes each clip to the output folder, streams progress)
    status.js            GET /status (the doorbell telling open pages a save started or stopped)
    collection.js        GET/PUT/PATCH/DELETE /collection (the grid, held per browser)

  collection/            the grid the page shows, held on the server
    cards.js             the one shape a clip takes when handed back to a page, and its limits
    identity.js          the cookie that says "this browser", and the flags that make it load-bearing
    store.js             one collection per browser: replace, tick, empty, and the caps on both

  jobs/                  work that runs on the server's clock, not the request's
    job-store.js         the registry, viewer handshake and finished-job sweep both jobs share
    profile-jobs.js      a profile scrape as a resumable job
    download-jobs.js     a save batch as a resumable job
    status.js            the server-sent-events channel a save batch rings when it opens or closes

  medal/                 everything that reads Medal itself (API + HTML)
    clip.js              reads one clip's info (API first, then page fallback)
    clip-url.js          finds the real file for a clip Medal shows as login-only
    clip-html.js         pulls clip data out of a clip page (JSON-LD, then meta tags)
    records.js           turns Medal's clip records into our clip shape (profile/resolve)
    profile.js           reads every clip on a medal.tv/u/<name> profile
    url-cache.js         remembers resolved urls until each one's own signature expires
    guest-session.js     Medal guest tokens: sign-up, pool, budget-aware rotation on 401/429

  cdn/                   everything that talks to cdn.medal.tv
    client.js            url allow-list, redirect policing, socket budget, byte ranges
    stream.js            fetches one video in byte ranges and writes it to disk
    size.js              asks the CDN how big a clip's file is

  http/                  the HTTP plumbing under the routes
    access.js            the cross-site gate: Origin, Sec-Fetch-Site and JSON-only bodies
    helpers.js           request-body / JSON-response helpers, plus the ndjson stream and
                         job-id lookup both job endpoints share
    static.js            serves public/ and shared/ (path-traversal defence)

  utils/
    concurrency.js       the worker-pool the POST endpoints share

public/                  what the browser loads
  index.html             page markup
  css/                   styles, one file per area (base.css first, responsive.css last)
    base.css             design tokens, reset, page shell, masthead, footer
    controls.css         panels, the links box, buttons
    collection.css       collection head, progress bar, clip cards, empty state
    filter.css           title filter
    pager.css            pagination
    filename.css         the Advanced filename-builder panel
    responsive.css       narrow-screen overrides
  js/
    main.js              button handlers (start reading here)

    app/                 long-running jobs and the state they share
      state.js           the list of clips
      profile.js         reads a profile by following its server job (POST/GET /profile)
      download.js        asks the server to save the batch into its output folder, and follows the job
      collection.js      reads and writes the server-side grid (GET/PUT/PATCH/DELETE /collection)
      save-progress.js   the save progress bar's counts (the drawing is handed in, so it's testable)
      resolve.js         asks for clip video urls as they arrive (POST /resolve)

    ui/                  everything that touches the DOM
      render.js          drawing clip cards + status text
      filename-panel.js  the Advanced panel for filename parts

    lib/                 DOM-free logic (so it can be unit-tested)
      links.js           cleaning up pasted links (delegates to shared/)
      filename.js        GAME_uploader_title_yyyy-MM-dd_hh.mm.ss
      filter.js          title matching for the collection filter box
      format.js          formatBytes, formatDate
      ndjson.js          reads a streamed ndjson response one record at a time
      job-stream.js      the shared reader for a server-side job (profile scrape or save batch)
      scrape-ownership.js which tab may cancel a profile read, and the claim it reuses on reload
      tab-bridge.js      elects one leader tab to hold the server connection, and fans its frames out
      status-watch.js    listens for the server's "a save started" bell, and looks when it's safe to
      leave-guard.js     whether leaving the page is worth the browser's "are you sure?" prompt

test/                    node --test suite, mirroring the source layout
  server/                tests for src/
  browser/               tests for public/js/ (lib/ and the DOM-free parts of app/)
  shared/                tests for shared/medal-links.js
```

---

## Conventions

- **Comments explain *why*.** Nearly every non-obvious constant in this codebase carries a measured
  number or a failure it exists to prevent. When changing one, update the reason with it.
- **Endpoints never throw at the caller.** Handlers return an error shape (`{ clips, error }`) or a
  plain-text response; the router catches anything that escapes, logs the detail, and answers with
  a fixed sentence. A detail from Medal is never shown to a user verbatim.
- **A stream that stops early is normal.** A closed response means the tab went away — the handler
  stops fetching and says nothing.
- **`shared/` must stay runtime-agnostic.** No Node APIs, no DOM: it is imported by both ends.
- **No dependencies.** Adding one means a lockfile, an install step, and an audit surface. The
  absence of both is the feature; the tests use Node's runner and everything the app needs comes
  from the standard library.

---

## Adding an endpoint

1. Write the handler in `src/routes/`, one file per endpoint.
2. Register it in `src/router.js` with `add("POST", "/path", { handler })`. The router then enforces
   the method check, the 413 on oversized bodies, and the error shape for you — a handler that
   forgets to check its own method is no longer possible.
3. Answer failures with `sendError()` (plain text) so the page can show them verbatim.
4. Add a test in `test/server/`. The existing route tests drive handlers against a real
   `node:http` server, which is the pattern to copy.

---

[← Security](security.md) · [README](../README.md)
