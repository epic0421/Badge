import { test } from "node:test";
import assert from "node:assert/strict";

import { createDraftSync, MAX_DRAFT_BYTES, utf8Bytes } from "../../public/js/app/draft.js";
import { MAX_DRAFT_BYTES as SERVER_MAX_DRAFT_BYTES } from "../../src/routes/draft.js";
import { KEEPALIVE_BODY_BUDGET_BYTES } from "../../public/js/lib/http.js";

// The links box's text, as the page holds it.
//
// The interesting half isn't the round trip — it's the two moments a naive implementation gets wrong.
// The first is the last few characters before a reload: a debounce that hasn't fired yet means the
// server never saw them, so the box comes back shorter than the user left it. The second is two tabs:
// the server holds one string and can't tell one tab from another, so a page that paints whatever the
// server last said will happily type over the user's caret.
//
// `draft.js` imports only `../lib/http.js`, so unlike the renderer it can be driven straight from
// `node --test` with a textarea-shaped object in place of a textarea.

/** A textarea, as far as this module cares: it only ever touches `value`. */
function box(value = "") {
  return { value };
}

/**
 * Stands in for `fetch`, recording requests and answering from a script.
 *
 * `script` maps a method to the replies to hand out in order; a GET answers with the current `text`,
 * which is what a real server does once a PUT has landed.
 */
function stubFetch({ text = "", replies = {}, throwOnRequest = false } = {}) {
  const calls = [];
  const state = { text };
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? "GET";
    const call = {
      url,
      method,
      keepalive: options.keepalive === true,
      body: options.body ? JSON.parse(options.body) : null,
    };
    calls.push(call);
    if (throwOnRequest) throw new TypeError("failed to fetch");

    const scripted = (replies[method] ?? []).shift();
    if (scripted) return scripted;

    if (method === "GET") return jsonResponse(200, { text: state.text });
    if (method === "PUT") {
      state.text = call.body.text;
      return jsonResponse(200, { ok: true, bytes: utf8Bytes(state.text) });
    }
    return jsonResponse(405, { message: "no" });
  };
  return { calls, fetchImpl, state };
}

function jsonResponse(status, body) {
  const text = JSON.stringify(body);
  return { ok: status < 400, status, text: async () => text };
}

/** An error, which the server sends as plain text — that text is what the user is shown. */
function errorResponse(status, message) {
  return { ok: false, status, text: async () => message };
}

/**
 * A draft client wired to a fake box, recording what the page was told.
 *
 * `document` is only read to ask where the caret is, and bare Node has none — so the harness stands in
 * for it, and hands back a `focus` that moves it. Callers must `t.after(harness.restore)`.
 */
function harness(initial = "", options = {}) {
  const textarea = box(initial);
  const announced = [];
  const changed = [];
  const statuses = [];
  const previous = globalThis.document;
  Object.defineProperty(globalThis, "document", { value: { activeElement: null }, configurable: true });
  const draft = createDraftSync({
    box: textarea,
    announce: () => announced.push("draft"),
    onChanged: () => changed.push(textarea.value),
    setStatus: (text) => statuses.push(text),
    ...options,
  });
  return {
    draft,
    textarea,
    announced,
    changed,
    statuses,
    focus: () => {
      globalThis.document.activeElement = textarea;
    },
    restore: () => Object.defineProperty(globalThis, "document", { value: previous, configurable: true }),
  };
}

test("the page's cap is the server's cap", () => {
  // The page refuses an over-cap paste without uploading it, quoting a number in the sentence. If the
  // two ever disagree, the page refuses text the server would have taken — or uploads a megabyte to be
  // told no, which is the thing the local check exists to avoid.
  assert.equal(MAX_DRAFT_BYTES, SERVER_MAX_DRAFT_BYTES);
});

// ---- the round trip ----

test("a reload finds the box full of what the server holds", async (t) => {
  const { fetchImpl } = stubFetch({ text: "https://medal.tv/clips/aaa\nhttps://medal.tv/clips/bbb" });
  const { draft, textarea, restore } = harness("", { fetchImpl });
  t.after(restore);

  await draft.adopt();

  assert.equal(textarea.value, "https://medal.tv/clips/aaa\nhttps://medal.tv/clips/bbb");
});

test("a box the user emptied is emptied on the server too", async (t) => {
  // "Clear text" is a button, not a keystroke, so it writes immediately: a box the user has just
  // emptied refilling itself on reload reads as the button having failed.
  const { fetchImpl, state } = stubFetch({ text: "old links" });
  const { draft, textarea, restore } = harness("old links", { fetchImpl });
  t.after(restore);

  await draft.setText("");

  assert.equal(textarea.value, "");
  assert.equal(state.text, "", "and the server agrees");
});

test("a write is announced to the other tabs", async () => {
  // The announcement is what makes a second tab re-read; without it the other tab only catches up when
  // it happens to reload.
  const { fetchImpl } = stubFetch();
  const { draft, announced } = harness("", { fetchImpl });

  await draft.setText("https://medal.tv/clips/aaa");

  assert.deepEqual(announced, ["draft"]);
});

test("writes are serialized so an older response cannot overwrite a newer edit", async () => {
  const pending = new Map();
  const calls = [];
  const fetchImpl = (url, options = {}) => {
    const text = options.body ? JSON.parse(options.body).text : null;
    calls.push(text);
    if (options.method !== "PUT") return Promise.resolve(jsonResponse(200, { ok: true }));
    return new Promise((resolve) => pending.set(text, () => {
      pending.delete(text);
      resolve(jsonResponse(200, { ok: true }));
    }));
  };
  const { draft } = harness("", { fetchImpl });
  const release = async (text) => {
    for (let i = 0; i < 20 && !pending.has(text); i++) await new Promise((resolve) => setImmediate(resolve));
    const fire = pending.get(text);
    assert.equal(typeof fire, "function", `the ${text} PUT should have started`);
    fire();
  };

  const olderWrite = draft.setText("old");
  const newerWrite = draft.setText("new");
  await release("old");
  await olderWrite;
  await release("new");
  await newerWrite;
  await draft.flushOnLeave();

  assert.deepEqual(calls, ["old", "new"], "the server receives edits in user order");
});

test("a server read cannot overwrite an immediate write in flight", async () => {
  let resolveWrite;
  const fetchImpl = (url, options = {}) => {
    if (options.method === "PUT") {
      return new Promise((resolve) => {
        resolveWrite = () => resolve(jsonResponse(200, { ok: true }));
      });
    }
    return Promise.resolve(jsonResponse(200, { text: "old" }));
  };
  const { draft, textarea } = harness("old", { fetchImpl });

  const clearing = draft.setText("");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(draft.applyDraft("old"), false, "the in-flight clear owns the box");
  resolveWrite();
  await clearing;
  assert.equal(textarea.value, "");
});

test("a write that didn't land isn't announced", async () => {
  // Announcing a change the server refused would have the sibling tabs re-read a draft that never
  // changed, and — worse — tell this tab's user nothing had gone wrong.
  const { fetchImpl } = stubFetch({ replies: { PUT: [errorResponse(500, "nope")] } });
  const { draft, announced, statuses } = harness("", { fetchImpl });

  const ok = await draft.setText("anything");

  assert.equal(ok, false);
  assert.deepEqual(announced, []);
  assert.deepEqual(statuses, ["nope"], "the server's own sentence is what the user sees");
});

test("a server that can't be reached is said out loud", async () => {
  // The box still holds the text, so nothing is lost *now* — but it won't come back after a reload,
  // and a user who doesn't know that will lose it.
  const { fetchImpl } = stubFetch({ throwOnRequest: true });
  const { draft, statuses } = harness("", { fetchImpl });

  const ok = await draft.setText("https://medal.tv/clips/aaa");

  assert.equal(ok, false);
  assert.match(statuses[0], /Can't reach the server/);
});

test("a server that isn't there is not read as an empty draft", async (t) => {
  // Emptying the box because a request failed would throw away text the user has and the server may
  // still hold — the one case where "no answer" must not be treated as "nothing".
  const { fetchImpl } = stubFetch({ throwOnRequest: true });
  const { draft, textarea, restore } = harness("https://medal.tv/clips/aaa", { fetchImpl });
  t.after(restore);

  await draft.adopt();

  assert.equal(textarea.value, "https://medal.tv/clips/aaa");
});

// ---- the debounce ----

test("typing writes once, after the pause", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { fetchImpl, calls } = stubFetch();
  const { draft, textarea } = harness("", { fetchImpl });

  textarea.value = "https://medal";
  draft.typed();
  t.mock.timers.tick(200);
  textarea.value = "https://medal.tv/clips/aaa";
  draft.typed();
  t.mock.timers.tick(200);
  assert.deepEqual(calls, [], "a paste in progress isn't worth a request per pause");

  t.mock.timers.tick(400);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].body.text, "https://medal.tv/clips/aaa", "the whole box, not the first half of it");
});

test("a box that hasn't changed since the last write doesn't cost a request", async (t) => {
  // Every reload adopts the server's text and then sees a `input` event or two; sending it straight
  // back would be a write that changes nothing, announced to every other tab.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { fetchImpl, calls } = stubFetch({ text: "same" });
  const { draft, textarea, restore } = harness("same", { fetchImpl });
  t.after(restore);

  await draft.adopt();
  textarea.value = "same";
  draft.typed();
  t.mock.timers.tick(10_000);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls.filter((c) => c.method === "PUT"), []);
});

// ---- the cap ----

test("an over-cap paste is refused without being uploaded", async () => {
  const { fetchImpl, calls } = stubFetch();
  const { draft, statuses } = harness("", { fetchImpl });

  const tooBig = "x".repeat(MAX_DRAFT_BYTES + 1);
  const ok = await draft.setText(tooBig);

  assert.equal(ok, false);
  assert.deepEqual(calls, [], "the byte count is known here, so the text doesn't need to travel");
  assert.match(statuses[0], new RegExp(`over a limit of ${MAX_DRAFT_BYTES.toLocaleString("en-US")}`));
});

test("the cap is in bytes, not characters", async () => {
  // A paste of CJK links is three bytes a character on the wire, and a page that counted characters
  // would upload a text the server refuses.
  const text = "漢".repeat(Math.floor(MAX_DRAFT_BYTES / 3) + 1);
  assert.ok(utf8Bytes(text) > MAX_DRAFT_BYTES, "the fixture is over the cap in bytes");
  assert.ok(text.length <= MAX_DRAFT_BYTES, "and under it in characters");

  const { fetchImpl, calls } = stubFetch();
  const { draft } = harness("", { fetchImpl });
  const ok = await draft.setText(text);

  assert.equal(ok, false);
  assert.deepEqual(calls, []);
});

// ---- two tabs ----

test("a tab the user is typing in is never painted over", async (t) => {
  // Last-write-wins, from the page's side: the server's answer wins *unless* someone is in the box
  // here, in which case this tab's next write wins instead.
  const { fetchImpl } = stubFetch({ text: "what the other tab wrote" });
  const { draft, textarea, changed, focus, restore } = harness("what I'm typing", { fetchImpl });
  t.after(restore);

  focus();
  await draft.adopt();

  assert.equal(textarea.value, "what I'm typing", "the caret and the text are left alone");
  assert.deepEqual(changed, [], "and the page isn't told to re-sync controls it didn't change");
});

test("a tab that typed a moment ago is not painted over either", async (t) => {
  // The caret case isn't enough on its own: this tab's own write is what announces the change to its
  // siblings, so a sibling that adopts instantly reads back a value the server hadn't taken yet.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { fetchImpl } = stubFetch({ text: "the other tab's text" });
  const { draft, textarea, restore } = harness("", { fetchImpl });
  t.after(restore);

  textarea.value = "https://medal.tv/clips/";
  draft.typed();

  assert.equal(draft.applyDraft("the other tab's text"), false, "the grace period covers the write in flight");
  assert.equal(textarea.value, "https://medal.tv/clips/");

  // Past the grace, a tab left open while someone else works does catch up. Let the debounced
  // request finish first; advancing a mocked timer does not drain its promise chain.
  t.mock.timers.tick(6_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(draft.applyDraft("the other tab's text"), true);
  assert.equal(textarea.value, "the other tab's text");
});

test("a tab that isn't editing adopts the change straight away", (t) => {
  const { fetchImpl } = stubFetch();
  const { draft, textarea, changed, restore } = harness("stale text", { fetchImpl });
  t.after(restore);

  assert.equal(draft.applyDraft("what the other tab wrote"), true);
  assert.equal(textarea.value, "what the other tab wrote");
  assert.deepEqual(changed, ["what the other tab wrote"], "the page is told to re-sync its controls");
});

test("adopting text the box already holds changes nothing and says nothing", (t) => {
  const { fetchImpl } = stubFetch();
  const { draft, changed, restore } = harness("the same text", { fetchImpl });
  t.after(restore);

  assert.equal(draft.applyDraft("the same text"), false);
  assert.deepEqual(changed, []);
});

test("a server read that started before a write cannot overwrite the newer text", async () => {
  let release;
  const fetchImpl = (url, options = {}) => {
    if (options.method === "PUT") return Promise.resolve(jsonResponse(200, { ok: true }));
    return new Promise((resolve) => {
      release = () => resolve(jsonResponse(200, { text: "old" }));
    });
  };
  const { draft, textarea } = harness("old", { fetchImpl });
  const reading = draft.adopt();
  await draft.setText("new");
  release();
  assert.equal(await reading, null);
  assert.equal(textarea.value, "new");
});

test("a delayed debounce cannot be overwritten by an older server value", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { fetchImpl, calls } = stubFetch({ text: "server" });
  const { draft, textarea, restore } = harness("server", { fetchImpl });
  t.after(restore);
  textarea.value = "local";
  draft.typed();
  t.mock.timers.tick(6_000);
  assert.equal(draft.applyDraft("server"), false, "the pending debounce still owns the box");
  await new Promise((resolve) => setTimeout(resolve, 450));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(textarea.value, "local");
  assert.deepEqual(calls.filter((call) => call.method === "PUT").map((call) => call.body.text), ["local"]);
});

// ---- leaving the page ----

test("the last edit before a reload is sent with keepalive", async (t) => {
  // A request started from `pagehide` is only finished by the browser if it's small and flagged, so
  // this is the only thing standing between a debounce that hasn't fired and a box that comes back
  // missing the last few seconds of typing.
  const { fetchImpl, calls, state } = stubFetch();
  const { draft, textarea, restore } = harness("", { fetchImpl });
  t.after(restore);

  textarea.value = "https://medal.tv/clips/aaa";
  draft.typed();
  await draft.flushOnLeave();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].keepalive, true);
  assert.equal(state.text, "https://medal.tv/clips/aaa");
});

test("leaving with nothing outstanding spends no request", async (t) => {
  const { fetchImpl, calls } = stubFetch({ text: "already saved" });
  const { draft, textarea, restore } = harness("already saved", { fetchImpl });
  t.after(restore);

  await draft.adopt();
  await draft.flushOnLeave();

  assert.deepEqual(calls.filter((c) => c.method === "PUT"), []);
});

test("a draft too big for the keepalive budget is sent without the flag", async (t) => {
  // The browser *fails* a keepalive request over its budget rather than downgrading it. Asking
  // unconditionally would turn a write that had a chance into one that had none.
  const { fetchImpl, calls } = stubFetch();
  const { draft, textarea, restore } = harness("", { fetchImpl });
  t.after(restore);

  textarea.value = "x".repeat(KEEPALIVE_BODY_BUDGET_BYTES + 1);
  draft.typed();
  await draft.flushOnLeave();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].keepalive, false);
});

test("a draft over the cap is not sent on the way out", async (t) => {
  // It was refused on the way in and would be refused again; the box keeps the text, the server keeps
  // what it last accepted.
  const { fetchImpl, calls } = stubFetch();
  const { draft, textarea, restore } = harness("", { fetchImpl });
  t.after(restore);

  textarea.value = "x".repeat(MAX_DRAFT_BYTES + 1);
  await draft.flushOnLeave();

  assert.deepEqual(calls, []);
});
