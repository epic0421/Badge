import { before, after, test } from "node:test";
import assert from "node:assert/strict";

import { normalizeLinks, parseLinks } from "../../public/js/lib/links.js";
import { findChrome, openBrowser } from "../helpers/browser.mjs";
import { startServer } from "../helpers/server.mjs";

// What "Add to queue" does to the box itself.
//
// Pressing Add tidies the paste: it trims the blank lines a paste pulled out of a chat log arrives
// with, and it takes the share cruft (`?invite=…`, `?utm_source=…`, a `#t=`) off each Medal link. The
// lines keep the order they were typed in and nothing is dropped — a link is tidied, never removed.
// Tidying the links matters because the queue card is stored without them (the server canonicalizes
// before it fetches), so a box that kept the cruft showed a different link than the queue did.
//
// None of it happens as the user types — only on the button — so a caret never moves mid-edit. And it
// has to reach the server's copy too, or the two disagree and the next reload puts the cruft back.
// That round trip is what a unit test of the pure helper can't see, so the browser cases below drive
// the real page against the real server with a fake Medal.
//
// A machine with no browser skips the browser cases rather than failing them; the helper's own rules
// are checked in bare Node regardless.

const NO_BROWSER = findChrome() ? false : "no Chrome binary on this machine";

const clipLink = (i) => `https://medal.tv/clips/1aaaaaaaaaaaaa${i}`;

test("normalizeLinks takes the query and fragment off each Medal link", () => {
  assert.equal(normalizeLinks("https://medal.tv/clips/abc?invite=cr-MSxpN2ks"), "https://medal.tv/clips/abc");
  assert.equal(normalizeLinks("https://medal.tv/games/rl/clips/abc?utm_source=share#t=10"), "https://medal.tv/games/rl/clips/abc");
  assert.equal(normalizeLinks("https://medal.tv/u/exampleuser?x=1"), "https://medal.tv/u/exampleuser");
});

test("normalizeLinks keeps the path, the order and the blank lines inside the paste", () => {
  // The path is the clip's identity, so it survives exactly as typed; only the query and fragment go.
  assert.equal(normalizeLinks("  https://medal.tv/clips/a\n\nhttps://medal.tv/clips/b?x=1  "), "https://medal.tv/clips/a\n\nhttps://medal.tv/clips/b");
});

test("normalizeLinks leaves a line that isn't a Medal link alone", () => {
  // A half-typed or mistyped line must survive a Fetch press untouched, cruft and all.
  assert.equal(normalizeLinks("medal\nhttps://notmedal.tv/clips/x?y=1"), "medal\nhttps://notmedal.tv/clips/x?y=1");
  // The bare form is tidied but not rewritten into a scheme it didn't have.
  assert.equal(normalizeLinks("medal.tv/clips/x?invite=y"), "medal.tv/clips/x");
});

test("normalizeLinks is a no-op on a paste that's already tidy", () => {
  const tidy = `${clipLink(0)}\n${clipLink(1)}`;
  assert.equal(normalizeLinks(tidy), tidy);
});

test("parseLinks keeps a Medal link however its host is spelled", () => {
  // Regression: an upper-case host survived `normalizeLinks` (its test is case-insensitive) so it sat
  // in the box looking accepted, but `parseLinks` never rewrote it into a scheme, the strict link test
  // rejected it, and it fell into `invalid` — which no caller reads. The paste was silently discarded,
  // while the same line pasted by a script reached the server and worked.
  assert.deepEqual(parseLinks("HTTPS://MEDAL.TV/clips/abc").clips, ["https://medal.tv/clips/abc"]);
  assert.deepEqual(parseLinks("Medal.Tv/u/ExampleUser").profiles, ["https://medal.tv/u/ExampleUser"]);
  // A different host is still not a Medal link, in any case.
  assert.deepEqual(parseLinks("https://NOTMEDAL.TV/clips/abc").clips, []);
});

let server;
let browser;
let page;
let origin;

before(async () => {
  if (NO_BROWSER) return;
  server = await startServer({ clips: 0 });
  origin = server.origin;
  browser = await openBrowser();
  page = browser.page;
  await page.goto(`${origin}/`);
});

after(async () => {
  await browser?.close();
  server?.stop();
});

/** The draft as the server holds it. */
const serverDraft = async () => (await (await fetch(`${origin}/draft`)).json()).text;

/** Polls the server's draft until it reads `text`, so a case never races the write. */
async function waitForDraft(text) {
  for (let i = 0; i < 100; i += 1) {
    if ((await serverDraft()) === text) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the server's draft never became ${JSON.stringify(text)}`);
}

/** Types `text` into the box and waits for the page to have taken it. */
async function typeLinks(text) {
  await page.type("#links", text);
  await page.waitForSelector("#add-button:not([disabled])");
}

test("Add to queue trims the blank lines around the paste, in the box and on the server", { skip: NO_BROWSER }, async () => {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  const pasted = `\n\n  ${clipLink(0)}\n${clipLink(1)}  \n\n\n`;
  await typeLinks(pasted);
  await page.click("#add-button");

  const trimmed = `${clipLink(0)}\n${clipLink(1)}`;
  assert.equal(await page.prop("#links", "value"), trimmed, "the box loses the blank lines around the paste");
  await waitForDraft(trimmed);

  for (let i = 0; i < 100; i += 1) {
    const { clips } = await (await fetch(`${origin}/queue`)).json();
    if (clips.length === 2) {
      assert.deepEqual(clips.map((clip) => clip.link), [clipLink(0), clipLink(1)], "and both clips were queued");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test("the trim leaves everything inside the paste alone", { skip: NO_BROWSER }, async () => {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  // A blank line between two links is part of the paste, not padding around it: it separates them, and
  // dropping it would be the button editing what the user typed.
  const pasted = `  ${clipLink(2)}\n\n${clipLink(3)}\n  `;
  await typeLinks(pasted);
  await page.click("#add-button");

  const trimmed = `${clipLink(2)}\n\n${clipLink(3)}`;
  assert.equal(await page.prop("#links", "value"), trimmed, "only the outside is touched");
  await waitForDraft(trimmed);
});

test("a box that's already trimmed is left exactly as it is", { skip: NO_BROWSER }, async () => {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  const pasted = `${clipLink(4)}\n${clipLink(5)}`;
  await typeLinks(pasted);
  await page.click("#add-button");

  assert.equal(await page.prop("#links", "value"), pasted, "nothing to trim, nothing changed");
  await waitForDraft(pasted);
});

test("Add to queue takes the ?invite cruft off the link, in the box, on the server and in the queue", { skip: NO_BROWSER }, async () => {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  // The shape Medal's own share button produces: a /games/<game>/clips/<id> path with an invite query.
  const pasted = "https://medal.tv/games/fakegame/clips/1aaaaaaaaaaaaa6?invite=cr-MSxpN2ksMTEyMDM2NDE3MA";
  await typeLinks(pasted);
  await page.click("#add-button");

  // Only the query comes off; the path is the clip's identity and stays exactly as typed.
  const stripped = "https://medal.tv/games/fakegame/clips/1aaaaaaaaaaaaa6";
  assert.equal(await page.prop("#links", "value"), stripped, "the box loses the invite");
  await waitForDraft(stripped);

  for (let i = 0; i < 100; i += 1) {
    const { clips } = await (await fetch(`${origin}/queue`)).json();
    if (clips.length === 1) {
      assert.equal(clips[0].link, stripped, "and the queue card carries the same stripped link");
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
