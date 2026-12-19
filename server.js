// @ts-check
// Entry point. `node server.js` (Node 26+, no deps), then open http://localhost:21475.
//
// This file is deliberately thin. It owns exactly one job: turn a bad setting into one readable line
// instead of a raw Node stack. The server itself — the socket, the gates, the routes, shutdown — lives
// in src/server.js, which this file imports.
//
// The split is necessary, not stylistic. src/config.js validates the environment the moment it is first
// imported and throws on a value it can't use. Every module that reads a setting imports it, so the
// throw fires while the module graph is still being assembled — before a single line of a body could
// run, and therefore before any `process.on("uncaughtException")` handler exists to catch it. A static
// `import` of the server can't be wrapped in a try/catch for the same reason: the whole graph is
// evaluated first. Only a dynamic `import()` defers that evaluation to a point where the throw is
// catchable, which is the one thing this file is for.

try {
  await import(new URL("./src/server.js", import.meta.url).href);
} catch (error) {
  // A bad setting is fixable and has a one-line answer, so it gets one — printed straight to stderr so
  // it survives any LOG_LEVEL, including `quiet`, which would otherwise hide the only reason the process
  // never came up. This matches how config.js reports an unrecognised TZ: a startup problem is printed,
  // not filtered. The error is identified by name rather than `instanceof` because the launcher can't
  // import config.js to get the class — importing it is exactly what throws.
  if (error instanceof Error && error.name === "ConfigError") {
    console.error(`config error: ${error.message}`);
    process.exit(1);
  }
  // Anything else is a genuine failure to start, not a setting to fix. There is no one-line answer for
  // it, so keep the stack — but say what happened first, so a stack at the top of a log is not mistaken
  // for the access log's own output.
  console.error("badge failed to start");
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
}
