# Development

## Tests

No dependencies — it uses Node's built-in test runner.

```bash
npm test          # or: node --test test/
```

The suite lives in `test/`, mirroring the source: `test/server/` for `src/`, `test/browser/` for
`public/js/`, and `test/shared/` for the code both ends import. It covers the parts with real logic
behind them, not the wiring — a link that dedupes wrong, a byte range that aborts its siblings, a
debounce that never fires, a card cap that evicts the newest entry. The route tests drive handlers
against a real `node:http` server rather than a mock, because the interesting failures (the access
gate, oversized bodies, the error shape) only show up when something is actually listening.

A good test here is named for the behaviour rather than the function, and says what would go wrong
without it — the same rule the comments follow. The browser tests import the DOM-free modules
directly and inject their collaborators (`fetchImpl`, `timer`, `now`), so the timing failures can be
driven from a fake clock instead of waiting on a real one. That includes the two long-running flows
(`app/fetch-flow.js`, `app/save-flow.js`), the queue's write scheduler (`app/queue.js`) and the links box's draft sync (`app/draft.js`): each
is a factory that takes the page's controls as arguments, so a test hands in fakes and drives the
whole flow. `main.js` and `ui/render.js` are the two files a test can't import — they need the import
map and a live DOM (`render.js` is a factory now, so the DOM lookup at least happens on demand rather
than at import time, but it still looks the elements up) — so they're covered through the behaviours
around them rather than directly, which is why a handful of tests (`status-messages`, `profile-attach`,
`tab-bridge`) assert against their source text instead.

Everything is pure Node — no external tools needed to run the suite.

### Tests that use a real browser

`test/browser/layout-rendered.test.js` is the exception. It starts the real server as a child process
with a fake Medal (`test/helpers/server.mjs`, `test/helpers/fake-medal.mjs`) and drives the page in
headless Chrome over the DevTools socket (`test/helpers/browser.mjs`), then asserts on what elements
actually compute to — track widths, stacking order, thumb-target sizes, where a word's text really
starts.

Those guarantees used to be regexes over `public/css/*.css`. A regex can pass while the rule it matched
is overridden by a later one, and it can fail while the behaviour survives in another file, so the
checks moved to the rendered result. What stays as text in `queue-layout.test.js` is what only a text
check can say: that a dead selector, a removed element id, or a second breakpoint isn't hiding
somewhere.

The driver uses Node 26's built-in `fetch` and `WebSocket`, so nothing is installed for it, and the
browser is found on the machine rather than downloaded — GitHub's `ubuntu-latest` runner ships one, so
CI does run these. A machine with no Chrome binary skips them instead of failing them, so the suite
still runs anywhere; the skip is reported as a skip, so a run that quietly stopped checking the layout
is visible in the totals.

### Type checking

`jsconfig.json` configures the editor: strict, `noEmit`, and `checkJs` off, so a file is only
checked once it opts in with `// @ts-check` at the top. The `@shared/*` path mapping mirrors the
import map in `index.html`, which is the one thing TypeScript can't see on its own.

Every non-test file is opted in now, the DOM-heavy ones (`main.js`, `ui/render.js`) included, so
`checkJs: false` in `jsconfig.json` is a historical setting rather than a live choice — it stays off
only because turning it on would also pull in anything a future file forgets to mark. Opting in was
rolled out a batch at a time, `src/` and `shared/` first, and each batch was pushed to zero errors
before the next started; that is why the annotation is still worth keeping per-file rather than
dropping it.

The checked files are kept error-free and gated in CI: the test job installs the CI-only tools from
the committed lockfile (`npm ci`) and runs
`tsc --project jsconfig.json --noUnusedLocals --noUnusedParameters`, which also fails on dead local
variables. TypeScript and `@types/node` are `devDependencies`, never part of the app or the image.
Checking happens in the editor as you type, and CI makes sure what the editor saw is still true at
merge time.

Worth knowing what this does *not* catch: none of the bugs found in the first two review passes were
type errors. They were wrong assumptions about what a filesystem call throws, or about what happens
when a server answers late — the kind of thing only a fault-injection test finds.

---

## Where to start reading

The tree is grouped by *what a file is for*, not by which runtime it runs in.

```
server.js                entry point: a thin launcher that turns a bad setting into one line, then
                         imports src/server.js
jsconfig.json            editor type-checking: strict, and opt-in per file (see below)

shared/
  medal-links.js         link parsing — imported by BOTH the server and the browser
  filename.js            the parts, the date formats, the validity rules, and buildFilename — same reason
  timezone.js            a clip's calendar fields in a named IANA zone, via Intl — same reason
  filename-limit.js      the 255-byte path-component limit — same reason
  queue-limit.js         the 5,000-clip cap over queue + done list — same reason
  link-walk-limits.js    how far one link walk or lookup may go — same reason
  link-retry.js          whether a clip Medal refused a link for is worth asking about again
  grid-insert.js         where new clips land in the queue — same reason
  boot-state.js          the first-paint strings (summary line, Download label, sample clip) and the
                         running-job phases the server writes into index.html and the page redraws

src/                     the server
  server.js              the socket, the gates in front of every request, the route wiring, shutdown
  config.js              shared constants and environment configuration, each value validated
  log.js                 the one logging path: levels, timestamps, and signed urls redacted
  preflight.js           the clip and state folders, checked once at startup, each in one sentence
  router.js              the route table (method checks, error shapes)

  routes/                one file per endpoint — start here to follow a request
    add.js               POST/GET/DELETE /add (the whole fetch: profile, clips, urls and sizes, as a job)
    download.js          POST/GET/DELETE /download (writes each clip to the output folder, answers a snapshot)
    queue.js             GET/POST/DELETE /queue (the queue and done list; changes by operation)
    draft.js             GET/PUT /draft (the links box's text, one string in memory)
    filename-settings.js GET/PUT /filename-settings (the filename template, the one thing on disk)

  settings/              the server's own persisted state
    filename-settings.js the filename template in memory and in settings.json: validate on write,
                         atomic write, corrupt file moved aside, defaults when nothing is stored

  queue/                 the queue the page works on, held in the server's memory
    cards.js             the one shape a clip takes when handed back to a page, and its limits
    store.js             the queue and the done list, in memory: add, remove, tick, sizes,
                         mark saved/failed, empty the queue, empty the done list, and the card cap

  jobs/                  work that runs on the server's clock, not the request's
    job-store.js         the registry and finished-job sweep the jobs share
    job-lifecycle.js     the one-way shutdown gate every job module installs
    shutdown.js          stops every kind of job, for the server's shutdown
    add-jobs.js          the whole fetch as one resumable job: a profile read, a clip scrape, a url
                         chase and a size pass, each a pump over its own queue, all four writing
                         straight into the stored grid
    download-jobs.js     a save batch as a resumable job, moving each clip to the done list as its
                         file lands and marking the ones that couldn't be written
    download-file.js     the writing half of a save: the batch's folder, a safe unique name, the
                         temp file, the rename, and the clip's own date on the finished file

  medal/                 everything that reads Medal itself (API + HTML)
    clip.js              reads one clip's info (API first, then page fallback)
    clip-url.js          finds the real file for a clip Medal shows as login-only
    clip-html.js         pulls clip data out of a clip page (JSON-LD, then meta tags)
    records.js           turns Medal's clip records into our clip shape
    profile.js           reads every clip on a medal.tv/u/<name> profile
    url-cache.js         remembers resolved urls until each one's own signature expires, and shares
                         a resolution already in flight for the same clip
    guest-session.js     Medal guest tokens: sign-up, pool, budget-aware rotation on 401/429

  cdn/                   everything that talks to cdn.medal.tv
    client.js            url allow-list, redirect policing, socket budget, byte ranges
    stream.js            fetches one video in byte ranges and writes it to disk
    size.js              asks the CDN how big a clip's file is

  http/                  the HTTP plumbing under the routes
    access.js            the cross-site gate: Origin, Sec-Fetch-Site and JSON-only bodies
    boot-state.js        serves index.html with the server's draft, settings and queue swapped in,
                         so the first paint is the settled page (the swaps are tested)
    helpers.js           request-body / JSON-response helpers and the job-id lookup both job
                         endpoints share
    security-headers.js  the CSP and the rest of the response headers
    static.js            serves public/ and shared/ (path-traversal defence, and the page's
                         per-response CSP nonce)

  utils/
    concurrency.js       the worker-pool the POST endpoints share
    response.js          releases an unread response body so its socket returns to the pool

public/                  what the browser loads
  index.html             page markup
  css/                   styles, one file per area (base.css first, responsive.css last)
    base.css             design tokens, reset, page shell, masthead, footer
    controls.css         panels, the links box, buttons, the "more" menu
    queue.css            the sticky action bar, state chips, the rows (the queue and the done list
                         share them), the bulk bar, the finished card, empty state
    filter.css           title filter and the state chips
    pager.css            pagination under a list (both pagers share the markup)
    filename.css         the settings drawer: the dialog, its backdrop, the file-name controls
    responsive.css       narrow-screen overrides
  js/
    main.js              the page's wiring: the controls both flows share, and the one observable
                         whose flags become buttons (start reading here)

    app/                 long-running jobs and the state they share
      state.js           the two lists the page is showing: the queue and the done list
      fetch-flow.js      everything "Fetch clips" does on the page: sending the links, drawing the one
                         server fetch's answers, its status line and bar, and what a clear refuses to draw
      add.js             starts and follows the server's fetch (POST/GET/DELETE /add), and the cancel
                         clicked before there's a job id to name
      save-flow.js       everything "Download" starts: the batch, its progress bar, and the idle
                         watch for another tab's batch
      download.js        asks the server to save the batch into its output folder, and follows the job
      queue.js           reads the server's two lists and sends the operations that change them,
                         and decides when they go out (a tick at once, sizes batched, both retried)
      draft.js           the links box's text, kept on the server: the debounce, the byte cap, and
                         when to refuse to overwrite the box
      boot-locks.js      the jobs the server named in the served markup, held as the page's first answer
                         so a reload mid-fetch is locked before any probe has been answered
      filename-settings.js the filename template, kept on the server: the debounce, the one-time
                         migration off localStorage, and putting the drawer back when a write fails
      save-progress.js   the save progress bar's counts (the drawing is handed in, so it's testable)

    ui/                  everything that touches the DOM
      render.js          createRenderer(): finds the controls, draws the rows (queue and done list,
                         both paged at 12), the chips, the two pagers, the bulk bar, the finished
                         card, the done list's "Clear done list" button and the status line
      settings-drawer.js the Settings dialog: opening, focus trap, Escape and backdrop close
      filename-panel.js  the drawer's file-name section: the tiles, the format menu, the
                         preview, and the status line a failed write puts a message in

    lib/                 DOM-free logic (so it can be unit-tested)
      links.js           cleaning up pasted links (delegates to shared/)
      filter.js          title matching for the queue's filter box
      format.js          formatBytes, formatDate
      http.js            one JSON request, and the three ways it can fail
      job-poll.js        the loop that asks a server-side job how it's going, and the three ways it stops
      job-watch.js       the idle page's slower ask: did another tab start a save?
      tab-bridge.js      tells sibling tabs the queue, the draft or the filename template changed, so
                         they re-read it

test/                    node --test suite, mirroring the source layout
  server/                tests for src/
  browser/               tests for public/js/ (lib/ and the DOM-free parts of app/)
  shared/                tests for shared/ (medal-links, filename, timezone, the limits)
```

---

## Conventions

- **Comments explain *why*.** Nearly every non-obvious constant in this codebase carries a measured
  number or a failure it exists to prevent. When changing one, update the reason with it.
- **Endpoints never throw at the caller.** Handlers return an error shape (`{ clips, error }`) or a
  plain-text response; the router catches anything that escapes, logs the detail, and answers with
  a fixed sentence. A detail from Medal is never shown to a user verbatim.
- **A job's answer is complete on its own.** A job endpoint never pushes and never holds a
  connection open, so a request that is delayed, dropped or never made costs nothing — the next one
  draws the same bar. Keep that property when changing a snapshot: the moment an answer depends on
  the one before it, the page needs a reconnect path again.
- **`shared/` must stay runtime-agnostic.** No Node APIs, no DOM: it is imported by both ends.
- **No runtime dependencies.** The app imports nothing outside the standard library, and the shipped
  image has no install step and no `node_modules`. That is the feature, and it is unchanged. The
  tests use Node's runner, and everything the app needs comes from the standard library. CI-only
  tooling (the type check and the dead-code check) lives in `devDependencies`, is installed from the
  committed lockfile, and is kept out of the image by `docker/Dockerfile.dockerignore` — so a
  dependency here never reaches a running container.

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
