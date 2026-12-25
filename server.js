// @ts-check
// Load dynamically so configuration errors can be reported cleanly.

try {
  await import(new URL("./src/server.js", import.meta.url).href);
} catch (error) {
  // Config errors are concise; other failures retain their stack.
  if (error instanceof Error && error.name === "ConfigError") {
    console.error(`config error: ${error.message}`);
    process.exit(1);
  }
  console.error("badge failed to start");
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
}
