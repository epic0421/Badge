import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

// src/config.js reads the environment when it's imported, so every case here needs a *fresh*
// import with a chosen environment. `loadConfig` gives each one a distinct query string, which
// makes Node treat it as a separate module instance rather than handing back the cached one.
//
// `tzAfterImport` is read before the environment is put back, because importing config.js assigns
// process.env.TZ as a side effect — restoring the environment afterwards would undo exactly the
// thing some cases are checking.
const ENV_NAMES = [
  "PORT",
  "HOST",
  "ALLOWED_HOSTS",
  "USER_AGENT",
  "TZ",
  "FETCH_TIMEOUT_MS",
  // The validated counts. Listed so a case that sets one can't leak it into the next case, or into
  // the rest of the suite — a `CDN_CONNECTIONS=0` left in the environment would break cdn.test.js.
  "CDN_CONNECTIONS",
  "LOOKAHEAD",
  "SAVE_CONCURRENCY",
  "BUFFER_BYTES",
  "RATE_LIMIT_BURST",
];

async function loadConfig(env) {
  const saved = {};
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }

  try {
    const url = new URL(`../../src/config.js?case=${JSON.stringify(env)}`, import.meta.url);
    const config = await import(url.href);
    return { config, error: null, tzAfterImport: process.env.TZ };
  } catch (error) {
    return { config: null, error, tzAfterImport: process.env.TZ };
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * What the machine itself says its zone is, read the way `config.js` reads it.
 *
 * `loadConfig({})` imports config.js with `TZ` removed, so the default it computes is the system
 * zone. Asking `Intl` for the same answer only works if the question is asked under the same
 * environment — and `Intl` follows `process.env.TZ` in this process, so reading it while the test
 * suite runs under `TZ=Pacific/Honolulu` reports Honolulu while the module under test reports the
 * machine's own zone. Same environment on both sides, restored afterwards so the rest of the file is
 * unaffected.
 */
function machineZone() {
  const saved = process.env.TZ;
  delete process.env.TZ;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

test("a declared-but-empty PORT, ALLOWED_HOSTS or TZ refuses to start", async () => {
  // The point of the check: under Docker these arrive from a required .env, so a blank line is a
  // half-edited file, and a server that comes up anyway looks healthy while failing every request.
  for (const name of ["PORT", "ALLOWED_HOSTS", "TZ"]) {
    const { error } = await loadConfig({ [name]: "" });
    assert.ok(error instanceof Error, `${name}: expected a throw`);
    assert.match(error.message, new RegExp(`^${name} is set but empty`));
    assert.match(error.message, /Remove the line to use the default/);
  }
});

test("every config refusal is a ConfigError, which is how the launcher recognises one", async () => {
  // The root `server.js` launcher prints a `ConfigError` as one line and exits, but dumps any other
  // error with its stack. It can't `instanceof` the class — importing config.js is the thing that
  // throws — so it matches `error.name`, which makes the name a contract rather than a label. A
  // refactor that renamed it, or a new validation that threw a plain Error, would silently trade a
  // one-line message for a stack trace.
  const cases = [["PORT", ""], ["TZ", ""], ["PORT", "70000"], ["CDN_CONNECTIONS", "2.5"]];
  for (const [name, value] of cases) {
    const { error } = await loadConfig({ [name]: value });
    assert.ok(error, `${name}=${value} should have refused to start`);
    assert.equal(error.name, "ConfigError", `${name}=${value}`);
  }
});

test("a declared-but-empty USER_AGENT falls back to the default rather than refusing to start", async () => {
  // Optional settings use the same blank-to-default path, including whitespace-only values.
  for (const value of ["", "   "]) {
    const { config, error } = await loadConfig({ USER_AGENT: value });
    assert.equal(error, null);
    assert.equal(config.USER_AGENT, config.DEFAULT_USER_AGENT);
  }
});

test("whitespace-only counts as empty, and a padded real value is trimmed", async () => {
  assert.ok((await loadConfig({ PORT: "   " })).error);

  const { config, error } = await loadConfig({ PORT: " 8080 ", ALLOWED_HOSTS: " badge.local " });
  assert.equal(error, null);
  assert.equal(config.PORT, 8080);
  assert.equal(config.ALLOWED_HOSTS, "badge.local");
});

test("a PORT outside 1-65535, or not a whole number, is a startup error naming the range", async () => {
  // `server.listen` refuses these too, but asynchronously and with a raw ERR_SOCKET_BAD_PORT stack that
  // names no setting. Checking here means the launcher can name `PORT` instead.
  for (const value of ["70000", "21475.5", "0", "-1", "not-a-port", "65536"]) {
    const { error } = await loadConfig({ PORT: value });
    assert.ok(error, `PORT=${value} should have refused to start`);
    assert.match(error.message, /^PORT must be a whole number between 1 and 65535/, `PORT=${value}`);
  }

  // A real value well inside the range still works, so the ceiling is a ceiling and not a surprise.
  const { config, error } = await loadConfig({ PORT: "80" });
  assert.equal(error, null);
  assert.equal(config.PORT, 80);
});

test("the pool sizes must be whole numbers too, and name themselves when they aren't", async () => {
  // A fractional `CDN_CONNECTIONS` of 2.5 asks for two and a half sockets.
  const cases = [
    ["CDN_CONNECTIONS", "2.5"],
    ["CDN_CONNECTIONS", "0"],
    ["LOOKAHEAD", "0"],
    ["SAVE_CONCURRENCY", "-4"],
    ["BUFFER_BYTES", "0"],
    ["BUFFER_BYTES", "lots"],
  ];
  for (const [name, value] of cases) {
    const { error } = await loadConfig({ [name]: value });
    assert.ok(error, `${name}=${value} should have refused to start`);
    assert.match(error.message, new RegExp(`^${name} must be a whole number between`), `${name}=${value}`);
  }

  // A real value at the top of a range is accepted, so the ceiling is a ceiling and not a surprise.
  const { config, error } = await loadConfig({ CDN_CONNECTIONS: "64", LOOKAHEAD: "1", SAVE_CONCURRENCY: "64" });
  assert.equal(error, null);
  assert.equal(config.CDN_CONNECTIONS, 64);
  assert.equal(config.LOOKAHEAD_PARTS, 1);
  assert.equal(config.SAVE_CONCURRENCY_CLIPS, 64);
});

test("FETCH_TIMEOUT_MS falls back unless it is a usable AbortSignal timeout", async () => {
  for (const value of ["0.5", "4294967296", "lots", "0", "-1"]) {
    const { config, error } = await loadConfig({ FETCH_TIMEOUT_MS: value });
    assert.equal(error, null);
    assert.equal(config.FETCH_TIMEOUT_MS, 20_000, `${value} must use the default`);
  }
  const { config, error } = await loadConfig({ FETCH_TIMEOUT_MS: "1000" });
  assert.equal(error, null);
  assert.equal(config.FETCH_TIMEOUT_MS, 1000);
});

test("a fractional rate-limit burst falls back instead of creating a permanently full bucket", async () => {
  const { config, error } = await loadConfig({ RATE_LIMIT_BURST: "0.5" });
  assert.equal(error, null);
  assert.equal(config.RATE_LIMIT_BURST, 200);
});

test("omitting them entirely is fine and yields the documented defaults", async () => {
  const { config, error } = await loadConfig({});
  assert.equal(error, null);
  assert.equal(config.PORT, 21475);
  assert.equal(config.ALLOWED_HOSTS, config.DEFAULT_ALLOWED_HOSTS);
  assert.equal(config.USER_AGENT, config.DEFAULT_USER_AGENT);
  assert.equal(config.TIMEZONE, config.DEFAULT_TIMEZONE);
  assert.equal(config.HOST, "127.0.0.1");
});

test("HOST defaults to loopback, because the app has no login", async () => {
  // The default is the whole point of the setting: an unconfigured server must not be reachable from
  // the rest of the network. Widening it is a deliberate act, so it has to be asked for.
  const { config } = await loadConfig({});
  assert.equal(config.HOST, "127.0.0.1");

  const widened = await loadConfig({ HOST: "0.0.0.0" });
  assert.equal(widened.error, null);
  assert.equal(widened.config.HOST, "0.0.0.0", "the Docker image relies on being able to ask for this");
});

test("USER_AGENT falls back to the same string DEFAULT_USER_AGENT exports", async () => {
  const { config } = await loadConfig({});
  // The startup log reports "default" by comparing against DEFAULT_USER_AGENT, so the two must be
  // one value rather than two copies that can drift apart.
  assert.equal(config.USER_AGENT, config.DEFAULT_USER_AGENT);
  assert.match(config.DEFAULT_USER_AGENT, /^Mozilla\/5\.0 .*Chrome\/\d+/);
});

test("TZ is applied to the process, so dates are built in the configured zone", async () => {
  const { config, tzAfterImport } = await loadConfig({ TZ: "Pacific/Honolulu" });
  assert.equal(config.TIMEZONE, "Pacific/Honolulu");
  // Assigning process.env.TZ is what makes it take effect; if the assignment were dropped, the
  // exported constant would still look right while every date stayed in the old zone.
  assert.equal(tzAfterImport, "Pacific/Honolulu");
});

test("an unrecognised TZ falls back to the default instead of silently using UTC", async () => {
  const { config, error, tzAfterImport } = await loadConfig({ TZ: "Mars/Olympus_Mons" });
  assert.equal(error, null); // a bad zone is corrected, not fatal
  assert.equal(config.TIMEZONE, config.DEFAULT_TIMEZONE);
  assert.equal(tzAfterImport, config.DEFAULT_TIMEZONE);
});

test("the default timezone is the machine's own, not a name written into the source", async () => {
  // A hardcoded default stamped every batch folder in Los Angeles no matter who ran the server. The
  // default has to be whatever the machine already says, which is the same answer `Intl` gives with
  // no TZ in play — so it's read the same way here rather than repeated as a literal.
  const { config } = await loadConfig({});
  assert.equal(config.DEFAULT_TIMEZONE, machineZone());
  // And it's a real zone name, not a typo that would only surface as a silent UTC fallback.
  new Intl.DateTimeFormat("en-US", { timeZone: config.DEFAULT_TIMEZONE }).format(new Date());
});

test("the default follows the machine instead of a literal in the source", async () => {
  // The regression this guards is the literal itself: if `DEFAULT_TIMEZONE` ever goes back to a
  // hardcoded name, these two come back identical and only one of them matches the machine.
  const a = await loadConfig({ TZ: "Pacific/Honolulu" });
  const b = await loadConfig({ TZ: "Atlantic/Reykjavik" });
  assert.equal(a.config.DEFAULT_TIMEZONE, "Pacific/Honolulu");
  assert.equal(b.config.DEFAULT_TIMEZONE, "Atlantic/Reykjavik");
});

test("OUTPUT_DIR defaults inside the app, so a plain `node server.js` needs no setup", async () => {
  const { config } = await loadConfig({});
  // Anchored on the module's own location rather than the cwd, which is what makes the default
  // independent of where the server was started from.
  const appRoot = path.resolve(new URL("../../", import.meta.url).pathname);
  assert.equal(config.OUTPUT_DIR, path.join(appRoot, "downloads"));
});
