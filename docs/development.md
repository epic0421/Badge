# Development

## Run and test

Badge requires Node 26 or newer and has no runtime dependencies.

```bash
node server.js
node --test test/
# or: npm test
```

The suite uses Node's built-in test runner. Server route tests use real `node:http` servers. Browser
tests start the real server with a fake Medal service and drive headless Chrome through the DevTools
protocol. A machine without Chrome skips those browser cases rather than failing the suite.

## Static checks

Install the development dependencies, then run:

```bash
./node_modules/.bin/tsc --project jsconfig.json --noEmit --noUnusedLocals --noUnusedParameters
./node_modules/.bin/knip --config knip.jsonc
```

CI runs the tests, `npm ci`, TypeScript, and Knip. Type checking is opt-in per file with `// @ts-check`;
JSDoc supplies the types. Keep those directives and JSDoc when editing comments.

## CI validation

`.github/workflows/publish-image.yml` runs the `test` and `smoke` jobs on pull requests. Pushes to `main`
and release tags also run `build` and `cleanup`; `build` depends on `test`, and `cleanup` depends on
`build`. All applicable jobs must succeed.

After pushing, find the run and wait for its result with GitHub CLI:

```bash
gh run list --workflow "Publish image" --branch main --limit 1
gh run watch <run-id> --exit-status
```

The local test and static checks above cover the `test` job. The `smoke` job additionally builds the
image and checks that `/healthz` and `/` answer successfully.

## Logging

Server logs use a readable `LEVEL [scope] message — key: value` format. Field names are humanized,
values are quoted when needed, errors and warnings go to stderr, and info/debug messages go to stdout.
Signed CDN URLs are redacted before logging.

## Project layout

| Path | Purpose |
| --- | --- |
| `server.js` | Thin launcher that reports configuration errors |
| `src/` | HTTP server, routes, jobs, Medal/CDN clients, queue, and settings |
| `shared/` | Rules shared by server and browser |
| `public/` | Browser markup, styles, assets, and ES modules |
| `test/server/` | Server and route tests |
| `test/browser/` | Browser-module and real-browser tests |
| `test/shared/` | Shared pure-function tests |
| `test/helpers/` | Fake Medal, server, and browser helpers |

## Editing guidance

Prefer small, behavior-focused changes and existing tests. Comments should explain non-obvious
invariants such as races, cancellation, security boundaries, and byte limits; repetitive prose can be
removed. Do not remove JSDoc or TypeScript directives when trimming comments.
