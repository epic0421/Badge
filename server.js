// @ts-check
// Entry point. `node server.js` (Node 26+, no deps), then open http://localhost:21475.
//
// This file is deliberately thin. It owns exactly one job: turn a bad setting into one readable line
// instead of a raw Node stack. The server itself — the socket, the gates, the routes, shutdown — lives
// in src/server.js, which this file imports.
//
// The split is necessary, not stylistic. src/config.js validates the environment the moment it is first
// imported, so a bad value throws while the module graph is still being assembled — before a line of any
// body runs, and therefore before any `uncaughtException` handler exists to catch it. A static `import`
// can't be wrapped in a try/catch for the same reason. Only a dynamic `import()` defers that evaluation
// to a point where the throw is catchable, which is the one thing this file is for.

try {
  await import(new URL("./src/server.js", import.meta.url).href);
} catch (error) {
  // Written to stderr directly, not through the logger: `LOG_LEVEL=quiet` suppresses even `error`, and
  // a container that exits with no output at all is the worst case on this path.
  if (error instanceof Error && error.name === "ConfigError") {
    console.error(`config error: ${error.message}`);
    process.exit(1);
  }
  // Anything else is not a setting to fix, and has no one-line answer, so the stack stays.
  console.error("badge failed to start");
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
}
