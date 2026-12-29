import { test } from "node:test";
import assert from "node:assert/strict";

import { createFilenameSettingsSync, LEGACY_STORAGE_KEY } from "../../public/js/app/filename-settings.js";
import { DEFAULT_SETTINGS, DEFAULT_ORDER } from "../../shared/filename.js";

// The filename template, as the page holds it.
//
// The interesting half isn't the round trip — it's what happens when the server says no. A panel that
// kept showing a name the server refused to store is a panel that lies: the user would press Download
// and get files named by settings they can see are not the ones on screen. So every write here sends a
// whole object, adopts the server's reply rather than trusting what it sent, and puts the panel back to
// the last thing the server agreed to when the write fails.
//
// `filename-settings.js` imports only `../lib/http.js` and `../../../shared/filename.js`, so it can be
// driven straight from `node --test` with a fake `fetch` in place of a server.

const CUSTOM = { order: ["time", "date", "title", "username", "game"], enabled: ["time", "title"], dateFormat: "dmy" };

/**
 * Stands in for `fetch`, recording requests and answering from a script.
 *
 * A GET answers with the current `settings`, which is what a real server does once a PUT has landed.
 * `replies.PUT` is a list of canned responses handed out one per call — that's how a test describes a
 * server that refuses, or one that's gone away entirely.
 */
function stubFetch({ settings = null, replies = {}, throwOn = null } = {}) {
  const calls = [];
  const state = { settings: settings ? structuredClone(settings) : structuredClone(DEFAULT_SETTINGS) };
  const fetchImpl = async (url, options = {}) => {
    // The page uses the lowercase form `fetch` wants; the script is written in capitals.
    const method = (options.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: options.body ? JSON.parse(options.body) : null });
    // `throwOn` names the method that goes unanswered — a server that's stopped, not one that said
    // no. A GET that still answers is what lets a test set up "the server has CUSTOM" first.
    if (method === throwOn || throwOn === "*") throw new TypeError("failed to fetch");

    const scripted = (replies[method] ?? []).shift();
    if (scripted) return scripted;

    if (method === "GET") return jsonResponse(200, state.settings);
    if (method === "PUT") {
      state.settings = structuredClone(call_body(options));
      return jsonResponse(200, state.settings);
    }
    return jsonResponse(405, { message: "no" });
  };
  return { calls, fetchImpl, state };
}

const call_body = (options) => JSON.parse(options.body);

function jsonResponse(status, body) {
  const text = JSON.stringify(body);
  return { ok: status < 400, status, text: async () => text };
}

/** An error, which the server sends as plain text — that text is what the user is shown. */
function errorResponse(status, message) {
  return { ok: false, status, text: async () => message };
}

/** A settings client wired to a fake server, recording what the page was told. */
function harness(options = {}) {
  const announced = [];
  const changed = [];
  const statuses = [];
  const sync = createFilenameSettingsSync({
    announce: () => announced.push("filename"),
    onChanged: () => changed.push(sync.get()),
    setStatus: (text) => statuses.push(text),
    ...options,
  });
  return { sync, announced, changed, statuses };
}

// ---- the read ----

test("a reload finds the server's settings", async () => {
  const { fetchImpl } = stubFetch({ settings: CUSTOM });
  const { sync } = harness({ fetchImpl });

  const changed = await sync.adopt();

  assert.equal(changed, true, "the panel moved off the defaults");
  assert.deepEqual(sync.get(), CUSTOM);
  assert.equal(sync.isLoaded(), true);
});

test("a server we can't see is not 'the settings are the defaults'", async () => {
  // Emptying a user's template because one request failed would be the one way to lose settings the
  // server still has. So a failed read leaves the panel exactly where it was and says nothing.
  const { fetchImpl } = stubFetch({ throwOn: "*" });
  const { sync, statuses } = harness({ fetchImpl });

  assert.equal(await sync.adopt(), false);
  assert.deepEqual(sync.get(), structuredClone(DEFAULT_SETTINGS));
  assert.deepEqual(statuses, [], "a read nobody asked to see the result of is not worth a message");
});

test("a reply that isn't settings is reported, not rendered as defaults", async () => {
  const { fetchImpl } = stubFetch({ replies: { GET: [jsonResponse(200, { hello: "world" })] } });
  const { sync, statuses } = harness({ fetchImpl });

  assert.equal(await sync.adopt(), false);
  assert.match(statuses.join(" "), /settings/i);
});

test("a server read cannot overwrite a pending local change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchImpl } = stubFetch({ settings: DEFAULT_SETTINGS });
  const { sync } = harness({ fetchImpl });

  sync.change(CUSTOM);
  assert.equal(await sync.adopt(), false);
  assert.deepEqual(sync.get(), CUSTOM, "the pending edit must survive the older server answer");
});

test("a server read cannot overwrite a write already on the wire", async () => {
  let release;
  const fetchImpl = (url, options = {}) => {
    if ((options.method ?? "GET").toUpperCase() === "PUT") {
      return new Promise((resolve) => {
        release = () => resolve(jsonResponse(200, CUSTOM));
      });
    }
    return Promise.resolve(jsonResponse(200, DEFAULT_SETTINGS));
  };
  const { sync } = harness({ fetchImpl });
  sync.change(CUSTOM);
  const writing = sync.set(CUSTOM);
  try {
    assert.equal(await sync.adopt(), false);
    assert.deepEqual(sync.get(), CUSTOM, "the in-flight edit must survive the older server answer");
  } finally {
    release?.();
    await writing;
  }
});

test("a server read that started before a newer write cannot overwrite it", async () => {
  let release;
  const fetchImpl = (url, options = {}) => {
    const method = (options.method ?? "GET").toUpperCase();
    if (method === "PUT") return Promise.resolve(jsonResponse(200, JSON.parse(options.body)));
    return new Promise((resolve) => {
      release = () => resolve(jsonResponse(200, DEFAULT_SETTINGS));
    });
  };
  const { sync } = harness({ fetchImpl });
  const reading = sync.adopt();
  await sync.set(CUSTOM);
  release();
  assert.equal(await reading, false);
  assert.deepEqual(sync.get(), CUSTOM);
});

// ---- the debounced write ----

test("a burst of changes costs one request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchImpl, calls } = stubFetch();
  const { sync } = harness({ fetchImpl });

  sync.change({ ...CUSTOM, dateFormat: "mdy" });
  sync.change({ ...CUSTOM, dateFormat: "dotted" });
  sync.change(CUSTOM);

  t.mock.timers.tick(299);
  assert.deepEqual(calls.filter((c) => c.method === "PUT"), [], "nothing sent while the user is still fiddling");
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));

  const puts = calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1, "one request for the whole burst");
  assert.deepEqual(puts[0].body, CUSTOM, "the last change wins, and the whole object travels");
});

test("the panel is left showing the change while the write is pending", async () => {
  // A preview that snapped back on every drag would make the panel feel broken. The rollback only
  // happens when the server actually refuses.
  const { fetchImpl } = stubFetch();
  const { sync, changed } = harness({ fetchImpl });

  sync.change(CUSTOM);
  assert.deepEqual(sync.get(), CUSTOM);
  assert.deepEqual(changed.at(-1), CUSTOM);
});

test("a write is announced to the other tabs only once it has landed", async () => {
  // The announcement means "come and read the server". Saying it before the write lands would have a
  // sibling read a value this tab's write is about to overwrite.
  const { fetchImpl } = stubFetch({ replies: { PUT: [errorResponse(400, "no")] } });
  const { sync, announced } = harness({ fetchImpl });

  await sync.set(CUSTOM);
  assert.deepEqual(announced, [], "a refused write tells nobody anything");
});

test("a successful write announces and adopts the server's reply", async () => {
  const stored = { order: [...DEFAULT_ORDER], enabled: ["game"], dateFormat: "iso" };
  const { fetchImpl } = stubFetch({ replies: { PUT: [jsonResponse(200, stored)] } });
  const { sync, announced } = harness({ fetchImpl });

  const ok = await sync.set({ ...CUSTOM, dateFormat: "mdy" });
  assert.equal(ok, true);
  assert.deepEqual(sync.get(), stored, "the reply is the authority, not the body we sent");
  assert.deepEqual(announced, ["filename"]);
});

// ---- a write the server refuses ----

test("writes are serialized so an older response cannot overwrite a newer one", async () => {
  const pending = new Map();
  const fetchImpl = (url, options) => new Promise((resolve) => {
    const settings = JSON.parse(options.body);
    pending.set(settings.dateFormat, () => resolve(jsonResponse(200, settings)));
  });
  const { sync } = harness({ fetchImpl });
  const newer = { ...CUSTOM, dateFormat: "mdy" };
  const release = async (format) => {
    for (let i = 0; i < 20 && !pending.has(format); i++) await new Promise((resolve) => setImmediate(resolve));
    const fire = pending.get(format);
    assert.equal(typeof fire, "function", `the ${format} PUT should have started`);
    fire();
  };

  const olderWrite = sync.set(CUSTOM);
  const newerWrite = sync.set(newer);
  await release("dmy");
  await olderWrite;
  await release("mdy");
  await newerWrite;

  assert.deepEqual(sync.get(), newer, "the server applies the last edit last");
});

test("a refused write puts the panel back and says why", async () => {
  // The body is one the page's own check accepts, so the refusal really is the server's — which is
  // the case the page can't predict: a newer server with a stricter rule, or a settings file another
  // process has made unwritable.
  const { fetchImpl } = stubFetch({ settings: CUSTOM, replies: { PUT: [errorResponse(400, '"dateFormat" must be one of the known formats.')] } });
  const { sync, statuses, changed } = harness({ fetchImpl });
  await sync.adopt();

  const ok = await sync.set({ ...CUSTOM, dateFormat: "mdy" });
  assert.equal(ok, false);
  assert.deepEqual(sync.get(), CUSTOM, "the panel is back on the last settings the server agreed to");
  assert.match(statuses.join(" "), /dateFormat/, "the server's own sentence is what the user sees");
  assert.deepEqual(changed.at(-1), CUSTOM, "and the panel is told to repaint");
});

test("an unreachable server is told apart from a refused write", async () => {
  // The difference is what the user does next: a refusal means fix the template, an unreachable
  // server means try again. Both put the panel back, because those are the settings a download would
  // actually use.
  const { fetchImpl } = stubFetch({ settings: CUSTOM, throwOn: "PUT" });
  const { sync, statuses } = harness({ fetchImpl });
  await sync.adopt();

  const ok = await sync.set({ ...CUSTOM, dateFormat: "compact" });
  assert.equal(ok, false);
  assert.deepEqual(sync.get(), CUSTOM);
  assert.match(statuses.join(" "), /reach/i);
});

test("a template the server would refuse never costs a round trip", async () => {
  const { fetchImpl, calls } = stubFetch();
  const { sync, statuses } = harness({ fetchImpl });

  const ok = await sync.set({ order: ["title"], enabled: [], dateFormat: "iso" });
  assert.equal(ok, false);
  assert.deepEqual(calls.filter((c) => c.method === "PUT"), [], "checked locally first");
  assert.ok(statuses.length >= 1);
});

// ---- reset ----

test("Reset writes the defaults immediately, not on the debounce", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fetchImpl, calls, state } = stubFetch({ settings: CUSTOM });
  const { sync } = harness({ fetchImpl });
  await sync.adopt();

  await sync.set(structuredClone(DEFAULT_SETTINGS));

  assert.equal(calls.filter((c) => c.method === "PUT").length, 1, "a button press is not a drag");
  assert.deepEqual(state.settings, structuredClone(DEFAULT_SETTINGS));
});

// ---- the one-time migration ----

test("old localStorage settings are uploaded once, when the server holds nothing", async () => {
  const stored = { ...CUSTOM, dateFormat: "compact" };
  let removed = 0;
  const { fetchImpl, state } = stubFetch();
  const { sync } = harness({ fetchImpl });

  // The read comes first, so the migration knows the server is empty.
  await sync.adopt();
  const carried = await sync.migrate({ read: () => JSON.stringify(stored), remove: () => (removed += 1) });

  assert.equal(carried, true);
  assert.deepEqual(state.settings, stored, "the server now holds what the browser had");
  assert.equal(removed, 1, "and the key is deleted, so this runs once");
  assert.deepEqual(sync.get(), stored, "the panel shows the migrated template");
});

test("the migration leaves the key alone if the upload fails", async () => {
  // A failed upload that deleted the copy would silently settle for the defaults forever. Left in
  // place, the next load gets another chance.
  let removed = 0;
  const { fetchImpl } = stubFetch({ throwOn: "PUT" });
  const { sync } = harness({ fetchImpl });
  await sync.adopt();

  const carried = await sync.migrate({ read: () => JSON.stringify(CUSTOM), remove: () => (removed += 1) });
  assert.equal(carried, false);
  assert.equal(removed, 0);
});

test("a failed settings read never migrates over existing server settings", async () => {
  const { fetchImpl, state } = stubFetch({ settings: CUSTOM, throwOn: "GET" });
  const { sync } = harness({ fetchImpl });
  let removed = 0;

  assert.equal(await sync.adopt(), false);
  const carried = await sync.migrate({
    read: () => JSON.stringify({ ...CUSTOM, dateFormat: "mdy" }),
    remove: () => (removed += 1),
  });

  assert.equal(carried, false, "an unreadable server is not an empty server");
  assert.equal(removed, 0, "the legacy key remains available for a later retry");
  assert.deepEqual(state.settings, CUSTOM, "migration cannot overwrite the unknown server value");
});

test("the server wins when both it and localStorage hold a template", async () => {
  // localStorage is per browser; the whole point of the move is that two browsers on one machine get
  // one template. So the old copy is dropped, not uploaded.
  let removed = 0;
  const { fetchImpl, state } = stubFetch({ settings: CUSTOM });
  const { sync } = harness({ fetchImpl });
  await sync.adopt();

  const carried = await sync.migrate({ read: () => JSON.stringify({ ...CUSTOM, dateFormat: "mdy" }), remove: () => (removed += 1) });
  assert.equal(carried, false);
  assert.equal(removed, 1, "the stale copy is still deleted, so the question doesn't come back");
  assert.deepEqual(state.settings, CUSTOM, "the server's template is untouched");
});

test("nothing readable in localStorage is nothing to carry", async () => {
  for (const value of [null, "not json", JSON.stringify({ order: "nope" }), JSON.stringify({ ...CUSTOM, enabled: [] })]) {
    let removed = 0;
    const { fetchImpl } = stubFetch();
    const { sync } = harness({ fetchImpl });
    await sync.adopt();

    const carried = await sync.migrate({ read: () => value, remove: () => (removed += 1) });
    assert.equal(carried, false, `${JSON.stringify(value)} must not be uploaded`);
    assert.equal(removed, 1, "the key is done with either way");
  }
});

test("the migration reads a string, as localStorage holds it", async () => {
  // The old code stored a JSON string; a test that only ever handed over an object would miss a
  // migration that forgot to parse.
  const { fetchImpl, state } = stubFetch();
  const { sync } = harness({ fetchImpl });
  await sync.adopt();
  await sync.migrate({ read: () => JSON.stringify(CUSTOM), remove: () => {} });
  assert.deepEqual(state.settings, CUSTOM);
});

test("the key the migration deletes is the one the old code wrote", () => {
  // The old module's key, spelled out here so a rename in either place is a test failure rather than
  // a silent loss of someone's template.
  assert.equal(LEGACY_STORAGE_KEY, "medal.filenameParts");
});
