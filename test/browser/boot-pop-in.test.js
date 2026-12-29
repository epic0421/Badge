import { test } from "node:test";
import assert from "node:assert/strict";

import { findChrome, openBrowser } from "../helpers/browser.mjs";
import { startServer } from "../helpers/server.mjs";

const NO_BROWSER = findChrome() ? false : "no Chrome binary on this machine";
const link = "https://medal.tv/clips/1aaaaaaaaaaaaa0";
const card = {
  link,
  url: "https://cdn.medal.tv/mediac/1aaaaaaaaaaaaa0.mp4?auth=x",
  title: "Clip 0",
  game: "FakeGame",
  username: "exampleuser",
  date: "2026-01-01T00:00:00.000Z",
  size: 16,
  probed: true,
};

const layoutRecorder = `
  window.__layoutFrames = [];
  let previous = "";
  const sample = () => {
    const q = (s) => document.querySelector(s);
    const rect = (s) => {
      const el = q(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), el.hidden];
    };
    const key = JSON.stringify({
      filters: rect('#filters'), chips: rect('#chips'), pager: rect('#pager'),
      doneY: Math.round(q('#done-section').getBoundingClientRect().y),
      chipCount: q('#chips')?.childElementCount || 0
    });
    if (key !== previous) {
      previous = key;
      window.__layoutFrames.push([Math.round(performance.now()), key]);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
`;

const doneRecorder = `
  window.__doneFrames = [];
  let previous = "";
  const sample = () => {
    const key = JSON.stringify([
      document.getElementById('clear-done-button')?.hidden,
      document.getElementById('done-body')?.hidden
    ]);
    if (key !== previous) {
      previous = key;
      window.__doneFrames.push([Math.round(performance.now()), key]);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
`;

test("refresh keeps filter chips and the pager in their first-paint positions", { skip: NO_BROWSER }, async () => {
  const server = await startServer({ clips: 600, pageDelayMs: 800 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    await page.addInitScript(layoutRecorder);
    await page.goto(server.origin);
    await fetch(`${server.origin}/add`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ links: ["https://medal.tv/u/exampleuser"] }),
    });
    for (let i = 0; i < 200; i += 1) {
      const body = await (await fetch(`${server.origin}/queue`)).json();
      const job = await (await fetch(`${server.origin}/add`)).json();
      if ((body.clips?.length ?? 0) > 0 && job.running) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await page.reload();
    await page.waitForSelector("#clips .row");
    const frames = await page.evaluate("return window.__layoutFrames");
    assert.ok(frames.length > 0, "the layout recorder saw a frame");
    const first = JSON.parse(frames[0][1]);
    assert.equal(first.chipCount, 5, "all filter chips are present in the first frame");
    assert.equal(first.chips[3], 36, "the chip row has its final height immediately");
    assert.equal(first.pager[4], false, "the pager is visible immediately when there are multiple pages");
    assert.deepEqual(frames.slice(1), [], "no later frame moves the chips, pager, or done section");
  } finally {
    await browser.close();
    server.stop();
  }
});

test("an open done fold restores its clear button before the first paint", { skip: NO_BROWSER }, async () => {
  const server = await startServer({ clips: 1 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    await page.goto(server.origin);
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: [card] }),
    });
    assert.equal(queued.status, 200);
    const started = await fetch(`${server.origin}/download`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([link]),
    });
    assert.equal(started.status, 202);
    const { job } = await started.json();
    for (let i = 0; i < 300; i += 1) {
      const status = await (await fetch(`${server.origin}/download?job=${job}`)).json();
      if (!status.running) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await page.evaluate(`sessionStorage.setItem("medal.doneOpen", "1")`);
    await page.addInitScript(doneRecorder);
    await page.reload();
    await page.waitForSelector("#done-list .row");
    const frames = await page.evaluate("return window.__doneFrames");
    assert.ok(frames.length > 0, "the done-fold recorder saw a frame");
    const first = JSON.parse(frames[0][1]);
    assert.equal(first[0], false, "the clear button is visible in the first frame");
    assert.equal(first[1], false, "the fold is open in the first frame");
    assert.deepEqual(frames.slice(1), [], "the restored controls do not pop in later");
  } finally {
    await browser.close();
    server.stop();
  }
});
