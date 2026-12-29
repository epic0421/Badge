# AGENTS.md

## Project purpose

Badge is a small Medal.tv clip downloader. A browser ES-module UI talks to a Node.js HTTP server;
the server performs the slow Medal and CDN work and writes `.mp4` files to disk. The application has
no runtime dependencies and targets Node.js 26 or newer.

This file is guidance for coding agents working in the repository. Read the linked documentation
before making changes that affect behavior, configuration, deployment, or security.

## Runtime and dependencies

- Use Node.js 26+; `package.json` declares `"type": "module"` and `engines.node: ">=26"`.
- The shipped application has no runtime dependencies and no build step.
- TypeScript and Knip are development-only tools, pinned in `package.json` and `package-lock.json`.
- Docker is the primary deployment method; the image contains Node 26 and the source directly.
- Do not add a runtime package or a build system unless the task requires one.

## Run locally

From the repository root:

```bash
node server.js
```

The default address is <http://localhost:21475>. Configuration is read from environment variables;
see [Configuration](docs/configuration.md) for defaults and validation rules.

## Run with Docker

From `docker/`:

```bash
cp .env.example .env
mkdir -p downloads state
docker compose up
```

To build the current checkout instead, run this from the repository root:

```bash
docker compose -f docker/compose.build.yml up --build
```

`docker/.env` is required by Compose and is ignored by Git. Keep local credentials and machine-specific
values out of commits. See [Deployment](docs/deployment.md) for volumes, ownership, health checks,
and shutdown behavior.

## Validation commands

Run the complete test suite with Node's built-in test runner:

```bash
node --test test/
# or: npm test
```

Install development dependencies only when needed, then run the same static checks used by CI:

```bash
npm ci
npx --no-install tsc --project jsconfig.json --noEmit --noUnusedLocals --noUnusedParameters
npx --no-install knip --config knip.jsonc
```

For a focused change, run the smallest relevant test file first, then the full suite and static checks.
The CI workflow is [.github/workflows/publish-image.yml](.github/workflows/publish-image.yml).

## Repository map

| Path | Purpose |
| --- | --- |
| [server.js](server.js) | Thin launcher that reports configuration errors |
| [src/](src/) | HTTP server, routes, jobs, Medal/CDN clients, queue, and settings |
| [shared/](shared/) | Rules shared by server and browser |
| [public/](public/) | Browser markup, styles, assets, and ES modules |
| [test/server/](test/server/) | Server, route, and job tests |
| [test/browser/](test/browser/) | Browser-module and real-browser tests |
| [test/shared/](test/shared/) | Shared pure-function tests |
| [test/helpers/](test/helpers/) | Fake Medal, server, and browser helpers |
| [docs/](docs/) | Usage, API, architecture, configuration, deployment, security, and development docs |
| [docker/](docker/) | Compose files, image definition, and local environment template |

Important implementation areas:

- [src/server.js](src/server.js) and [src/router.js](src/router.js): HTTP lifecycle and routing.
- [src/jobs/](src/jobs/): fetch/download job registries, worker pools, cancellation, and shutdown.
- [src/medal/](src/medal/): Medal API, profile/clip readers, guest sessions, and URL caching.
- [src/cdn/](src/cdn/): outbound allow-listing, range validation, size probes, and streaming.
- [src/queue/](src/queue/): in-memory queue and done-list operations.
- [public/js/](public/js/): browser flows, polling, rendering, drafts, and settings synchronization.

## API quick reference

The complete contract is in [API reference](docs/api.md). Browser writes use same-origin checks;
`POST` and `PUT` require `content-type: application/json`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST`, `GET`, `DELETE` | `/add` | Start or join, poll, and cancel fetch jobs |
| `POST`, `GET`, `DELETE` | `/download` | Start, poll, and cancel download batches |
| `GET`, `POST`, `DELETE` | `/queue` | Read, update, and clear the queue/done list |
| `GET`, `PUT` | `/draft` | Read and replace the links-box draft |
| `GET`, `PUT` | `/filename-settings` | Read and replace filename settings |
| `GET` | `/healthz` | Fixed liveness response |
| `GET`, `HEAD` | `/*` | Serve static files |

Job ids are 24 lowercase hexadecimal characters. Job polling accepts a `job` id and, where supported,
a `seen` cursor. A named job that has been forgotten returns `404`; a second download while one is
running returns `409`.

## Architecture and state

The browser sends links and queue operations; the server owns the stored grid and long-running jobs.
Fetch jobs use overlapping pumps for profile reads, clip scrapes, URL resolution, and size probes.
Download jobs resolve selected links from the queue/done list, build filenames from stored settings
and the server's configured timezone, and stream files to temporary `.part` paths before renaming them.

State has different lifetimes:

| State | Lifetime and location |
| --- | --- |
| Queue, done list, links-box draft | Server memory; cleared on restart |
| Filename settings | Persisted in the data directory |
| Medal guest tokens | Persisted in the data directory |
| Downloaded clips | Persisted in the output directory |
| Temporary downloads | `.badge-*.part`; ignored by Git |

Jobs are polled through JSON snapshots rather than a push channel. Only one download batch runs at a
time. Fetch jobs may briefly overlap a replacement while the older job winds down.

## Invariants to preserve

- **Cancellation:** late responses must not write cards, events, counters, or stale browser state.
  Shared clip-page lookups use a separate producer abort signal. The producer stops when its last
  caller leaves; a new caller after that must start a fresh lookup rather than inherit an aborted entry.
  URL and size work must capture its source card identity; late responses and events are dropped when
  that card is no longer stored. Shared URL lookups use source-aware keys when a source is supplied.
  Profile walks also abort and drain unused prefetch requests and release their guest session on every exit.
- **Downloads:** completed files are renamed only after a complete write. Cancellation cleans up
  in-flight temporary files. Ordinary cancellation may retain completed files, but a queue clear must
  discard late finalization and remove any new file that could not be recorded. If the output folder
  cannot be created, every task and its stored queue card are marked failed with the batch reason so the
  clips remain retryable.
- **Shutdown:** close the HTTP listener before cancelling and awaiting jobs. The process has a
  12-second forced-exit deadline; Compose allows a longer stop grace period.
- **Queue writes:** preserve operation order and flush pending writes before starting a download.
  Leave-time flushes must await in-flight drains rather than overtaking them. Done-list rendering must
  invalidate when the state array is replaced, not only when its length changes. Every stored card needs
  a valid Medal page link; URL-only cards are rejected. The combined cap includes done-list-only saves.
  URL, refusal, and failure stamps enforce field and serialized-size limits, and sizes are nonnegative
  safe integers.
- **Settings synchronization:** ignore server reads while a local edit or write is pending, and reject
  responses from older write generations so they cannot erase a debounced change.
- **Outbound requests:** fetch only from `medal.tv` and `cdn.medal.tv` over HTTPS on the default port.
  Check every redirect hop and require each target to be a usable video URL, not merely an allowed host.
  Non-OK responses cannot supply metadata or `Location` headers, and signed URLs must be redacted in errors.
- **Profile failures:** distinguish HTTP 429, network or timeout failures, HTTP 5xx responses, malformed
  responses, and other errors. Keep clips from completed pages and report the actual reason the walk
  stopped.
- **Startup and first paint:** draft, filename-settings, and stored-queue boot reads have bounded
  deadlines; failed nonessential reads must not keep unrelated UI boot-locked. Render the requested
  queue page and the first page of done rows in the initial HTML instead of replacing an empty panel
  after JavaScript initializes.
- **Static files and browser writes:** preserve path containment checks, Host allow-listing, Origin /
  `Sec-Fetch-Site` gates, JSON content-type requirements, and the exact `GET /healthz` exemption.
- **Configuration validation:** `FETCH_TIMEOUT_MS` must be an integer from 1 through 4,294,967,295;
  invalid values fall back to the default rather than reaching `AbortSignal.timeout`.

## Testing guidance

The suite uses `node:test`. Server route tests use real `node:http` servers. Browser tests use fake
Medal fixtures and headless Chrome through the DevTools protocol; cases are skipped when Chrome is
unavailable. Add focused regression tests for behavior introduced or fixed by a change, especially
races, cancellation, state replacement, and boundary conditions. Browser and server helpers must
remove their temporary Chrome profiles and server data/output directories when they stop.

For manual UI validation, use a browser available in your environment rather than relying only on
headless tests.

A temporary server can be started with isolated state and output folders:

```bash
env DATA_DIR=/tmp/badge-agent-data \
    OUTPUT_DIR=/tmp/badge-agent-downloads \
    DEBUG_DIR=/tmp/badge-agent-debug \
    PORT=21476 node server.js
```

Verify readiness with `curl --fail http://localhost:21476/healthz`, then open
<http://localhost:21476/> in a browser available in your environment. Stop the server and remove the
temporary folders when finished.

For real Medal testing, use a small profile and download only a handful of clips. Do not add personal
profile names, downloaded media, or other test data to the repository. A useful refresh check is to
click **Download**, refresh the page, and confirm that **Cancel download** remains visible while
**Cancel fetch** stays hidden.

## Troubleshooting

- **Configuration errors:** `server.js` reports invalid settings cleanly. Explicitly empty `PORT`,
  `HOST`, `ALLOWED_HOSTS`, or `TZ` values are startup errors; see [Configuration](docs/configuration.md).
- **Port or bind failures:** `EADDRINUSE` and `EACCES` are logged by the server. Choose another port
  or adjust the bind address deliberately rather than changing unrelated configuration.
- **Output-folder failures:** make sure `OUTPUT_DIR` is writable. A batch that cannot create its
  folder marks every task failed with the batch reason so the clips remain retryable.
- **Docker permission failures:** align host mount ownership with the container user. Changing
  `PUID` or `PGID` requires a rebuild, and `DEBUG_DIR` must remain under `/tmp`.
- **Health checks:** `/healthz` checks liveness only; it does not verify Medal/CDN connectivity or
  output-volume writability.
- **Restart behavior:** queue, done-list, and draft state are memory-only. Downloaded files, filename
  settings, and guest tokens have their own persistent locations.

## Editing conventions

- Use ES modules and preserve `// @ts-check` directives and JSDoc types when editing checked files.
- Make precise, behavior-focused changes; avoid unrelated cleanup and pre-existing issue fixes.
- Comment non-obvious invariants such as races, cancellation, security boundaries, and byte limits.
  Do not add repetitive comments.
- Use existing linters, tests, and tooling. Add tooling only when the task requires it.
- Update directly related documentation when behavior or configuration changes.
- Do not commit secrets, local environment files, dependencies, downloaded clips, runtime state, or
  temporary test artifacts. [.gitignore](.gitignore) lists the project's ignored paths.

## Git workflow

The repository uses `main`. Review the complete diff before committing. Use a descriptive imperative
subject consistent with recent commits (for example, `Fix ...` or `Update ...`), and add a brief body
for non-trivial changes explaining what changed and why. Do not amend or force-push without explicit
approval. Do not skip pre-commit hooks or commit signing. Push only with approval.

## CI and image publishing

Pull requests run the test and smoke jobs. Pushes to `main` and release tags build and publish
multi-architecture images to `ghcr.io/epic0421/badge`. The workflow pins its actions and uses scripts
for platform tagging and package-version pruning; review the workflow and those scripts together when
changing CI behavior. See [.github/workflows/publish-image.yml](.github/workflows/publish-image.yml)
and [Deployment](docs/deployment.md).

## Documentation

- [Usage](docs/usage.md)
- [How it works](docs/how-it-works.md)
- [API reference](docs/api.md)
- [Configuration](docs/configuration.md)
- [Deployment](docs/deployment.md)
- [Security](docs/security.md)
- [Development](docs/development.md)
