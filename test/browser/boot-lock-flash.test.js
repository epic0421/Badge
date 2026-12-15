import { before, after, test } from "node:test";
import assert from "node:assert/strict";

import { findChrome, openBrowser } from "../helpers/browser.mjs";
import { startServer } from "../helpers/server.mjs";

// Reload halfway through a profile fetch and the job carries on server-side. The page that comes back
// must be locked from its very first frame — the links box, "Add to queue" and "Clear text" unusable,
// "Cancel fetch" in the bar — because a paste aimed at a grid that's still being written is the one
// thing a running fetch can't use.
//
// It used to unlock for a frame or two on every such reload. The store's one subscriber fires the
// instant it registers, with the "nothing running" answer the page happens to hold before any flow has
// asked the server, and that answer drove the controls.
//
// So this watches every frame of a reload. A `page.evaluate` sampling loop can't: it dies with
// "Execution context was destroyed" the moment the navigation starts, which is exactly the window worth
// seeing. The recorder is installed with `addInitScript` instead, runs before the page's own scripts on
// every document, and writes into `window`, which the test reads back afterwards.
//
// The fake Medal is deliberately slow (`pageDelayMs`) so the job is still reading when the reload
// lands. A machine with no browser skips the file rather than failing it.

const NO_BROWSER = findChrome() ? false : "no Chrome binary on this machine";

/**
 * Samples the add-side controls once a frame and records only the frames where something changed.
 *
 * Each entry is `[milliseconds, linksDisabled, addDisabled, clearTextDisabled, cancelVisible,
 * clearQueueDisabled, summaryBlank, labelBlank]`.
 *
 * The last two are the reason the store subscriber's first call is skipped rather than merely made
 * safe: `setFetching` and `setBusy` repaint the summary line and the Download label from the renderer's
 * in-memory queue, which is still empty until the page has read the server's back. So a repaint at the
 * wrong moment doesn't unlock anything — it blanks the "600 clips · about 9.4 KB" the server had just
 * written into the HTML.
 */
const RECORDER = `
  window.__probe = { frames: [], prev: null };
  const sample = () => {
    const q = (s) => document.querySelector(s);
    const cancel = q("#cancel-fetch-button");
    const row = [
      Boolean(q("#links")?.disabled),
      Boolean(q("#add-button")?.disabled),
      Boolean(q("#clear-text-button")?.disabled),
      Boolean(cancel) && !cancel.hidden && getComputedStyle(cancel).display !== "none",
      Boolean(q("#clear-queue-button")?.disabled),
      (q("#summary")?.textContent || "").trim() === "",
      (q("#download-label")?.textContent || "").trim() === "",
    ];
    const key = row.join(",");
    if (key !== window.__probe.prev) {
      window.__probe.prev = key;
      window.__probe.frames.push([Math.round(performance.now()), ...row]);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
`;

let server;
let browser;
let page;
let origin;

before(async () => {
  if (NO_BROWSER) return;
  // 600 clips at 60 per page is ten pages; 800 ms a page keeps the read going for eight seconds, so
  // the whole observation window — reload, queue read back, recorder read out — sits inside the job.
  // Anything shorter and the job finishes mid-case and every control legitimately unlocks.
  server = await startServer({ clips: 600, pageDelayMs: 800 });
  origin = server.origin;
  browser = await openBrowser();
  page = browser.page;
  await page.addInitScript(RECORDER);
  await page.goto(`${origin}/`);
});

after(async () => {
  await browser?.close();
  server?.stop();
});

const frames = () => page.evaluate("return window.__probe.frames");
/** Asks the server, not the page: the job metas are stamped when the HTML is served and never rewritten. */
const jobIsRunning = async () => {
  const body = await (await fetch(`${origin}/add`)).json();
  return Boolean(body.running);
};

/** Starts a profile fetch and waits until the server has both a running job and a queue with clips. */
async function startFetch() {
  await fetch(`${origin}/queue`, { method: "DELETE" });
  await page.reload();
  await page.waitForSelector("#links:not([disabled])");
  await page.type("#links", "https://medal.tv/u/exampleuser");
  await page.click("#add-button");
  // The queue has to hold something before the reload, or the served HTML has no summary line to
  // blank and the case proves nothing about the first paint.
  for (let i = 0; i < 200; i += 1) {
    const body = await (await fetch(`${origin}/queue`)).json();
    if ((body.clips?.length ?? 0) > 0 && (await jobIsRunning())) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the add job never put anything on the queue");
}

test("a reload during a fetch is locked from its first frame", async () => {
  if (NO_BROWSER) return;
  await startFetch();

  await page.reload();
  // Wait for the page to have read the queue back. Until it has, the renderer has nothing to repaint
  // and every control is still wherever the served markup left it — the flash this guards against only
  // happens on the first repaint from a populated queue.
  await page.waitForSelector("#clips .row");
  // Read the frames while the job is still reading, so "unlocked" can only mean the bug.
  const recorded = await frames();
  // A page that stays locked the whole time records exactly one frame, which is the correct outcome.
  // More than one is fine — the queue arriving repaints the bar — but none of them may unlock.
  assert.ok(recorded.length >= 1, `the recorder saw nothing at all: ${JSON.stringify(recorded)}`);

  const [firstTime, linksDisabled, addDisabled, clearTextDisabled, cancelVisible, clearQueueDisabled, summaryBlank, labelBlank] =
    recorded[0];
  assert.ok(linksDisabled && addDisabled && clearTextDisabled, `first frame left the add side live: ${recorded[0].join(" ")}`);
  assert.ok(cancelVisible, `first frame hid the only control that stops the job: ${recorded[0].join(" ")}`);
  assert.ok(clearQueueDisabled, `first frame left "Clear queue" live: ${recorded[0].join(" ")}`);
  assert.ok(!summaryBlank && !labelBlank, `first frame had already blanked the server's summary: ${recorded[0].join(" ")}`);
  assert.ok(firstTime < 500, `first sample came too late to prove anything about the first paint (${firstTime} ms)`);

  // The frames after the first are the ones that used to flash: the module script has run, the store
  // has answered "nothing", and nothing has yet asked the server. "Clear queue" belongs in the check
  // because it is the renderer's control, not the markup's — it is the one that only the store's side
  // of the fix can leave open, and the queue is not empty here, so it has no other reason to be live.
  const unlocked = recorded.filter(([, links, add, , , clearQueue]) => !links || !add || !clearQueue);
  assert.deepEqual(unlocked, [], `a control went live while the server was still fetching: ${JSON.stringify(unlocked)}`);

  // And the summary line, which the server wrote into the HTML and which a repaint from an empty
  // in-memory queue erases rather than unlocks. It has no reason to be blank at any point in a case
  // where the queue is full the whole time.
  const blanked = recorded.filter(([, , , , , , summary, label]) => summary || label);
  assert.deepEqual(blanked, [], `the queue's summary was blanked mid-fetch: ${JSON.stringify(blanked)}`);
});

test("the same page unlocks once the job is no longer running", async () => {
  if (NO_BROWSER) return;
  // The lock is only a lock if it lets go. Cancel, and the controls have to come back on their own —
  // otherwise the test above would pass by leaving the page frozen.
  await page.click("#cancel-fetch-button");
  for (let i = 0; i < 200; i += 1) {
    if ((await page.prop("#links", "disabled")) === false) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  assert.equal(await page.prop("#links", "disabled"), false);
  assert.equal(await page.prop("#add-button", "disabled"), false);
  assert.equal(await page.prop("#cancel-fetch-button", "hidden"), true);
});

test("a reload with nothing running is not locked", async () => {
  if (NO_BROWSER) return;
  await fetch(`${origin}/queue`, { method: "DELETE" });
  await page.reload();
  await page.waitForSelector("#links");

  assert.equal(await jobIsRunning(), false, "the server should have nothing running for this case");
  const recorded = await frames();
  const [firstTime, linksDisabled, , , cancelVisible] = recorded[0];
  assert.ok(firstTime < 500, `first sample came too late to prove anything about the first paint (${firstTime} ms)`);
  // The two buttons stay disabled here because the box is empty, which is the ordinary rule and not a
  // lock. The links box is the tell: it ships enabled and only a running fetch takes it away.
  assert.ok(!linksDisabled, `an idle page locked its own links box: ${recorded[0].join(" ")}`);
  assert.ok(!cancelVisible, `an idle page showed a Cancel for a job that isn't running: ${recorded[0].join(" ")}`);
});
