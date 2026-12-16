import { before, after, test } from "node:test";
import assert from "node:assert/strict";

import { findChrome, openBrowser } from "../helpers/browser.mjs";
import { startServer } from "../helpers/server.mjs";

// What "Add to queue" does to the box itself.
//
// A paste pulled out of a chat log or a spreadsheet usually arrives with blank lines at each end, and
// those are what the box then shows as empty rows. Pressing Add trims the outside of the paste — the
// lines themselves keep the order they were typed in, and nothing inside the paste is touched.
//
// The trim has to reach the server's copy too, or the two disagree and the next reload puts the blank
// lines back. That's the part a unit test of the box can't see, so this drives the real page against
// the real server with a fake Medal.
//
// A machine with no browser skips the file rather than failing it.

const NO_BROWSER = findChrome() ? false : "no Chrome binary on this machine";

const clipLink = (i) => `https://medal.tv/clips/1aaaaaaaaaaaaa${i}`;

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
