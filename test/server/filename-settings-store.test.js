import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFilenameSettingsStore, SETTINGS_FILE } from "../../src/settings/filename-settings.js";
import { DEFAULT_SETTINGS, DEFAULT_ORDER, ALL_PARTS } from "../../shared/filename.js";

// The store is the only thing the server writes to disk, and it's the only copy of a preference
// someone chose deliberately — so what's pinned down here is that a write lands, that a bad body
// never reaches the file, that a restart finds the same settings, and that a file the store can't
// read is rescued rather than overwritten.
//
// Every test gets its own throwaway file. `SETTINGS_FILE` is asserted separately, because the
// Docker mount and the deployment docs both point at it by name.

/** A folder that starts empty, and the settings path inside it. */
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-settings-"));
  return { dir, file: path.join(dir, "settings.json") };
}

const CUSTOM = { order: ["time", "date", "title", "username", "game"], enabled: ["time", "title"], dateFormat: "dmy" };

/** The file's contents, or null when there isn't one. */
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

test("a store with no file answers with the defaults", () => {
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  assert.deepEqual(store.get(), { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
  assert.equal(read(file), null, "reading must not create the file — a first run writes nothing");
});

test("the singleton persists under the data folder the deployment docs name", () => {
  // docs/deployment.md, docker/compose.yml and the Dockerfile all point at this path. A rename here
  // silently changes where the user's settings live, and the bind mount stops being the settings.
  assert.equal(path.basename(SETTINGS_FILE), "settings.json");
  assert.equal(path.basename(path.dirname(SETTINGS_FILE)), "data");
});

test("a valid write is stored, returned, and written to disk", () => {
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  const result = store.set(CUSTOM);
  assert.equal(result.ok, true);
  assert.deepEqual(result.settings, CUSTOM);
  assert.deepEqual(store.get(), CUSTOM);
  assert.deepEqual(JSON.parse(read(file)), CUSTOM, "the file holds exactly what was stored");
});

test("the file on disk is readable by a person, not one line", () => {
  // Settings are the one server file a user is expected to open, and the two six-item lists make a
  // compact line unreadable. `load` parses the file, so the indentation costs nothing.
  const { file } = scratch();
  createFilenameSettingsStore({ file }).set(CUSTOM);
  const body = read(file);
  assert.ok(body.includes("\n"), "the file spans more than one line");
  assert.match(body, /^  "order": \[$/m, "top-level keys are indented two spaces");
  assert.match(body, /^    "time",$/m, "list items are indented one level deeper");
  assert.ok(body.endsWith("\n"), "the file ends with a newline");
});

test("the settings handed out are a copy, so a caller can't write into the store", () => {
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  store.set(CUSTOM);
  const leaked = store.get();
  leaked.order.push("game");
  leaked.dateFormat = "compact";
  assert.deepEqual(store.get(), CUSTOM, "mutating a reply must not change what the store holds");
});

test("a new store instance reads the same file — which is what a restart means", () => {
  const { file } = scratch();
  createFilenameSettingsStore({ file }).set(CUSTOM);

  const after = createFilenameSettingsStore({ file });
  assert.deepEqual(after.get(), CUSTOM);
});

test("an in-memory store validates but never touches a file", () => {
  const store = createFilenameSettingsStore({ file: null });
  assert.equal(store.set(CUSTOM).ok, true);
  assert.deepEqual(store.get(), CUSTOM);
  assert.equal(store.set({ order: "nope" }).ok, false);
});

// ---- every kind of invalid write is refused, and refuses *without* writing ----

const BAD = [
  ["not an object", "settings.json"],
  ["an array", [1, 2, 3]],
  ["null", null],
  ["missing order", { enabled: ["title"], dateFormat: "iso" }],
  ["order that isn't a list", { order: "title", enabled: ["title"], dateFormat: "iso" }],
  ["order missing a part", { order: ["game", "username", "title", "date"], enabled: ["title"], dateFormat: "iso" }],
  ["order with a duplicate", { order: ["game", "game", "username", "title", "date", "time"], enabled: ["title"], dateFormat: "iso" }],
  ["order with an unknown part", { order: ["game", "username", "title", "date", "emoji"], enabled: ["title"], dateFormat: "iso" }],
  ["no enabled parts at all", { order: DEFAULT_ORDER, enabled: [], dateFormat: "iso" }],
  ["enabled that isn't a list", { order: DEFAULT_ORDER, enabled: "title", dateFormat: "iso" }],
  ["enabled with an unknown part", { order: DEFAULT_ORDER, enabled: ["title", "emoji"], dateFormat: "iso" }],
  ["enabled with a repeat", { order: DEFAULT_ORDER, enabled: ["title", "title"], dateFormat: "iso" }],
  ["an unknown date format", { order: DEFAULT_ORDER, enabled: ["title"], dateFormat: "beep" }],
  ["a missing date format", { order: DEFAULT_ORDER, enabled: ["title"] }],
];

for (const [label, body] of BAD) {
  test(`a write with ${label} is refused, with a message, and changes nothing`, () => {
    const { file } = scratch();
    const store = createFilenameSettingsStore({ file });
    store.set(CUSTOM);

    const result = store.set(body);
    assert.equal(result.ok, false, `${label} must not be accepted`);
    assert.equal(typeof result.message, "string");
    assert.ok(result.message.length > 10, `the refusal has to say something useful, saw: ${result.message}`);
    assert.deepEqual(store.get(), CUSTOM, "a refused write leaves the stored settings alone");
    assert.deepEqual(JSON.parse(read(file)), CUSTOM, "a refused write never touches the file");
  });
}

test("a refusal names the field that's wrong", () => {
  // A `400` that only says "invalid" leaves a caller with nothing to fix. The page shows this
  // sentence in the status line, so it has to point at the thing the user can actually change.
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  assert.match(store.set({ order: DEFAULT_ORDER, enabled: [], dateFormat: "iso" }).message, /enabled/);
  assert.match(store.set({ order: DEFAULT_ORDER, enabled: ["title"], dateFormat: "beep" }).message, /dateFormat/);
  assert.match(store.set({ order: ["game"], enabled: ["title"], dateFormat: "iso" }).message, /order/);
});

test("extra fields in the body are dropped rather than stored", () => {
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  store.set({ ...CUSTOM, evil: "<script>", order2: [] });
  assert.deepEqual(store.get(), CUSTOM, "only the three settings fields survive");
});

// ---- the file on disk ----

test("the write is atomic: no half-written file is ever left behind", () => {
  // The store writes a temp file and renames it, so a crash mid-write leaves the old file or the
  // new one. What a reader must never see is a truncated JSON document — which is what a plain
  // `writeFileSync` to the target can leave.
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  store.set(CUSTOM);

  // Every file in the folder after a write is either the settings or a temp file that's already
  // been renamed away.
  const leftovers = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "a completed write leaves no temp file");
  assert.doesNotThrow(() => JSON.parse(read(file)));
});

test("the settings file is written for the owner only", () => {
  const { file } = scratch();
  createFilenameSettingsStore({ file }).set(CUSTOM);
  // Not a security boundary — the file holds a template, not secrets — but the data folder is the
  // one folder a container bind-mounts, and a preference file has no business being world-readable.
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// ---- a file that can't be read ----

test("an unparseable settings file is moved aside, and the store starts with the defaults", () => {
  const { dir, file } = scratch();
  fs.writeFileSync(file, '{"order": ["game", "username", "title", "date", "ti');

  const store = createFilenameSettingsStore({ file });
  assert.deepEqual(store.get(), { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });

  const aside = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));
  assert.equal(aside.length, 1, "the unreadable file must survive the boot, under its own name");
  assert.equal(fs.readFileSync(path.join(dir, aside[0]), "utf8"), '{"order": ["game", "username", "title", "date", "ti');
  assert.equal(read(file), null, "the target is left clear, so the next write isn't an overwrite of data we couldn't read");
});

test("a file that parses but isn't settings starts with the defaults and is left alone", () => {
  const { dir, file } = scratch();
  fs.writeFileSync(file, JSON.stringify({ hello: "world" }));

  const store = createFilenameSettingsStore({ file });
  assert.deepEqual(store.get(), { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
  // Readable, so not data worth rescuing — but it must not be deleted either, because a human needs
  // to see what was there.
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
  assert.deepEqual(JSON.parse(read(file)), { hello: "world" });
});

test("a folder we can't read is not a reason the server can't start", () => {
  const store = createFilenameSettingsStore({ file: path.join(os.tmpdir(), "badge-does-not-exist", "settings.json") });
  assert.deepEqual(store.get(), { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
});

test("at most three unreadable files are kept", () => {
  const { dir, file } = scratch();
  // Each boot that finds garbage rescues it, so a file that goes bad once and then keeps starting
  // with defaults produces one sibling per restart, forever, in the folder the user bind-mounted for
  // their clips. The newest is the one worth looking at, so older ones go.
  //
  // Pre-created with sortable names, rather than produced by five restarts: the rescue name carries
  // a millisecond stamp, and five boots inside one millisecond would collide.
  const stamp = (n) => `2026-01-0${n}T00-00-00-000Z`;
  const existing = [1, 2, 3, 4, 5].map((n) => `settings.json.corrupt-0000-${stamp(n)}`);
  for (const name of existing) fs.writeFileSync(path.join(dir, name), "old garbage");
  fs.writeFileSync(file, "not json at all");

  createFilenameSettingsStore({ file });

  const aside = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));
  assert.equal(aside.length, 3, `expected the newest three rescues, saw ${aside.length}`);
  // The two oldest pre-existing rescues are gone, the two newest are still there, and the one this
  // boot just made is the newest of all.
  assert.ok(!aside.includes(existing[0]) && !aside.includes(existing[1]), "the oldest rescues are the ones deleted");
  assert.ok(aside.includes(existing[3]) && aside.includes(existing[4]), "the newest pre-existing rescues survive");
  assert.equal(aside.length, 3);
});

test("the rescue this boot just made survives pruning even when its pid is shorter than the older ones'", () => {
  // The rescue name is `<file>.corrupt-<pid>-<stamp>`, and pid lengths vary between boots. Sorting
  // the whole name compares the pid before the timestamp, so a short pid sorts first no matter how
  // recent the stamp is — which would let pruning delete the file we just moved aside. The previous
  // test dodged this by giving every pre-created rescue the same pid.
  const { dir, file } = scratch();
  // Three older rescues from a long pid, all stamped well in the past. Lexicographically these sort
  // *after* anything from a short pid, so a whole-name sort treats them as the newest and keeps them
  // while deleting the recent rescue made below.
  const older = [
    "settings.json.corrupt-99999-2000-01-01T00-00-00-000Z",
    "settings.json.corrupt-99999-2000-01-02T00-00-00-000Z",
    "settings.json.corrupt-99999-2000-01-03T00-00-00-000Z",
  ];
  for (const name of older) fs.writeFileSync(path.join(dir, name), "old garbage");
  fs.writeFileSync(file, "not json at all");

  const originalPid = process.pid;
  Object.defineProperty(process, "pid", { value: 1234, configurable: true });
  try {
    createFilenameSettingsStore({ file });
  } finally {
    Object.defineProperty(process, "pid", { value: originalPid, configurable: true });
  }

  const aside = fs.readdirSync(dir).filter((name) => name.startsWith("settings.json.corrupt-"));
  const madeThisBoot = aside.find((name) => name.includes(".corrupt-1234-"));
  assert.ok(madeThisBoot, "the rescue this boot just made must not be pruned in favour of older ones");
  assert.equal(aside.length, 3, `expected the newest three rescues, saw ${aside.length}`);
  // Sorting by the timestamp, the oldest of the pre-existing rescues is the one that goes.
  assert.ok(!aside.includes(older[0]), "the oldest rescue is the one deleted");
});

test("a corrupt rescue doesn't disturb a settings file that reads fine", () => {
  const { dir, file } = scratch();
  createFilenameSettingsStore({ file }).set(CUSTOM);
  fs.writeFileSync(path.join(dir, "settings.json.corrupt-1234-2026-01-01T00-00-00-000Z"), "old garbage");

  const store = createFilenameSettingsStore({ file });
  assert.deepEqual(store.get(), CUSTOM, "a good file is still a good file");
  assert.ok(fs.existsSync(path.join(dir, "settings.json.corrupt-1234-2026-01-01T00-00-00-000Z")), "an old rescue is nobody's business to delete");
});

test("a failed disk write is refused, cleans its temp file, and leaves the previous settings in memory", () => {
  const { dir, file } = scratch();
  fs.mkdirSync(file);
  const store = createFilenameSettingsStore({ file });

  const result = store.set(CUSTOM);
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.match(result.message, /couldn't be saved to disk/);
  assert.deepEqual(store.get(), { order: DEFAULT_ORDER, enabled: DEFAULT_ORDER, dateFormat: "iso" });
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("the data folder is created if it isn't there", () => {
  // A fresh container has the folder because the image makes it, but a plain `node server.js` in a
  // checkout doesn't — and the settings are the first thing anyone writes there.
  const { dir, file } = scratch();
  const nested = path.join(dir, "data", "settings.json");
  createFilenameSettingsStore({ file: nested }).set(CUSTOM);
  assert.deepEqual(JSON.parse(read(nested)), CUSTOM);
  assert.ok(fs.existsSync(path.join(dir, "data")));
});

test("every part is accepted in any order, and any non-empty subset may be enabled", () => {
  const { file } = scratch();
  const store = createFilenameSettingsStore({ file });
  const reversed = [...ALL_PARTS].reverse();
  assert.equal(store.set({ order: reversed, enabled: reversed, dateFormat: "compact" }).ok, true);
  assert.equal(store.set({ order: reversed, enabled: ["date"], dateFormat: "mdy" }).ok, true);
  assert.deepEqual(store.get(), { order: reversed, enabled: ["date"], dateFormat: "mdy" });
});

test("the old predictable temp symlink cannot overwrite another file", () => {
  const { dir, file } = scratch();
  const target = path.join(dir, "target.txt");
  const oldTemporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(target, "safe");
  fs.symlinkSync(target, oldTemporary);
  try {
    const store = createFilenameSettingsStore({ file });
    assert.equal(store.set(CUSTOM).ok, true);
    assert.equal(fs.readFileSync(target, "utf8"), "safe");
    assert.equal(fs.lstatSync(oldTemporary).isSymbolicLink(), true);
    assert.deepEqual(JSON.parse(read(file)), CUSTOM);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
