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
async function loadConfig(env) {
  const saved = {};
  for (const name of ["PORT", "ALLOWED_HOSTS", "USER_AGENT", "TZ"]) {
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

test("a declared-but-empty PORT, ALLOWED_HOSTS, USER_AGENT or TZ refuses to start", async () => {
  // The point of the check: under Docker these arrive from a required .env, so a blank line is a
  // half-edited file, and a server that comes up anyway looks healthy while failing every request.
  for (const name of ["PORT", "ALLOWED_HOSTS", "USER_AGENT", "TZ"]) {
    const { error } = await loadConfig({ [name]: "" });
    assert.ok(error instanceof Error, `${name}: expected a throw`);
    assert.match(error.message, new RegExp(`^${name} is set but empty`));
    assert.match(error.message, /Remove the line to use the default/);
  }
});

test("whitespace-only counts as empty, and a padded real value is trimmed", async () => {
  assert.ok((await loadConfig({ PORT: "   " })).error);

  const { config, error } = await loadConfig({ PORT: " 8080 ", ALLOWED_HOSTS: " badge.local " });
  assert.equal(error, null);
  assert.equal(config.PORT, 8080);
  assert.equal(config.ALLOWED_HOSTS, "badge.local");
});

test("omitting them entirely is fine and yields the documented defaults", async () => {
  const { config, error } = await loadConfig({});
  assert.equal(error, null);
  assert.equal(config.PORT, 21475);
  assert.equal(config.ALLOWED_HOSTS, config.DEFAULT_ALLOWED_HOSTS);
  assert.equal(config.USER_AGENT, config.DEFAULT_USER_AGENT);
  assert.equal(config.TIMEZONE, config.DEFAULT_TIMEZONE);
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

test("the default timezone is the one the docs promise", async () => {
  const { config } = await loadConfig({});
  assert.equal(config.DEFAULT_TIMEZONE, "America/Los_Angeles");
  // And it's a real zone name, not a typo that would only surface as a silent UTC fallback.
  new Intl.DateTimeFormat("en-US", { timeZone: config.DEFAULT_TIMEZONE }).format(new Date());
});

test("OUTPUT_DIR defaults inside the app, so a plain `node server.js` needs no setup", async () => {
  const { config } = await loadConfig({});
  // Anchored on the module's own location rather than the cwd, which is what makes the default
  // independent of where the server was started from.
  const appRoot = path.resolve(new URL("../../", import.meta.url).pathname);
  assert.equal(config.OUTPUT_DIR, path.join(appRoot, "downloads"));
});
