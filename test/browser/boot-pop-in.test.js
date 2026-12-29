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
      filters: rect('#filters'), stateFilters: rect('#state-filters'), pager: rect('#pager'),
      doneY: Math.round(q('#done-section').getBoundingClientRect().y),
      stateFilterCount: q('#state-filters')?.childElementCount || 0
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

test("refresh keeps state filters and the pager in their first-paint positions", { skip: NO_BROWSER }, async () => {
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
    assert.equal(first.stateFilterCount, 5, "all state filters are present in the first frame");
    assert.equal(first.stateFilters[3], 36, "the state filter row has its final height immediately");
    assert.equal(first.pager[4], false, "the pager is visible immediately when there are multiple pages");
    assert.deepEqual(frames.slice(1), [], "no later frame moves the state filters, pager, or done section");
  } finally {
    await browser.close();
    server.stop();
  }
});

test("refresh keeps row badge text and remove icons in their first-paint form", { skip: NO_BROWSER }, async () => {
  const server = await startServer({ clips: 1 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: [card] }),
    });
    assert.equal(queued.status, 200);
    await page.addInitScript(`
      window.__rowFrames = [];
      let previous = "";
      const sample = () => {
        const row = document.querySelector("#clips .row");
        const remove = row?.querySelector(".row-action");
        const key = JSON.stringify({
          badges: row ? [...row.querySelectorAll(".badge")].map((el) => el.textContent) : [],
          removeText: remove?.textContent ?? null,
          removeIcon: remove ? Boolean(remove.querySelector("svg")) : null,
          removeLabel: remove?.getAttribute("aria-label") ?? null
        });
        if (key !== previous) {
          previous = key;
          window.__rowFrames.push([Math.round(performance.now()), key]);
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    `);
    await page.goto(server.origin);
    await page.waitForSelector("html:not(.booting)");
    await page.waitForSelector("#clips .row");
    const frames = await page.evaluate("return window.__rowFrames");
    assert.ok(frames.length > 0, "the row recorder saw a frame");
    assert.deepEqual(frames.slice(1), [], "badges and remove icons do not change after the first paint");
  } finally {
    await browser.close();
    server.stop();
  }
});

test("refresh keeps size status text italic in the first paint", { skip: NO_BROWSER }, async () => {
  const server = await startServer({ clips: 1 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: [{ ...card, size: 0, probed: false }] }),
    });
    assert.equal(queued.status, 200);
    await page.addInitScript(`
      window.__sizeFrames = [];
      let previous = "";
      const sample = () => {
        const el = document.querySelector("#clips .row .cell-size .row-size");
        const key = JSON.stringify(el ? {
          text: el.textContent,
          className: el.className,
          fontStyle: getComputedStyle(el).fontStyle
        } : null);
        if (key !== previous) {
          previous = key;
          window.__sizeFrames.push(key);
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    `);
    await page.goto(server.origin);
    await page.waitForSelector("html:not(.booting)");
    await page.waitForSelector("#clips .row");
    const frames = await page.evaluate("return window.__sizeFrames");
    assert.ok(frames.length > 0, "the size recorder saw a frame");
    assert.equal(JSON.parse(frames[0]).fontStyle, "italic");
    assert.deepEqual(frames.slice(1), [], "the size status style does not change after the first paint");
  } finally {
    await browser.close();
    server.stop();
  }
});

test("refresh keeps the selected page and waiting state filter in the first paint", { skip: NO_BROWSER }, async () => {
  const cards = Array.from({ length: 13 }, (_, index) => ({
    ...card,
    link: `https://medal.tv/clips/${index}/clip`,
    url: index === 0 ? "" : `https://cdn.medal.tv/${index}.mp4`,
    title: `Clip ${index}`,
  }));
  const server = await startServer({ clips: 1 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: cards }),
    });
    assert.equal(queued.status, 200);
    await page.goto(server.origin);
    await page.waitForSelector("html:not(.booting)");
    await page.waitForSelector("#clips .row");
    await page.type("#filter", "Clip");
    await page.click("#pager-next");
    assert.match(await page.evaluate("return document.getElementById('pager-info').textContent"), /Page 2 of 2/);

    await page.addInitScript(`
      window.__viewFrames = [];
      let previous = "";
      const sample = () => {
        const key = JSON.stringify({
          search: location.search,
          filter: document.getElementById("filter")?.value,
          waiting: document.querySelector('[data-state-filter="waiting"]')?.getAttribute("aria-pressed"),
          pager: document.getElementById("pager-info")?.textContent,
          titles: [...document.querySelectorAll("#clips .row-title")].map((el) => el.textContent),
          empty: document.getElementById("empty")?.hidden
        });
        if (key !== previous) {
          previous = key;
          window.__viewFrames.push(key);
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    `);
    await page.reload();
    await page.waitForSelector("html:not(.booting)");
    await page.waitForSelector("#clips .row");
    const pageFrames = await page.evaluate("return window.__viewFrames");
    assert.ok(pageFrames.length > 0, "the view recorder saw a frame");
    assert.deepEqual(pageFrames.slice(1), [], "the selected page does not pop in after the first paint");
    const pageState = await page.evaluate(`return {
      filter: document.getElementById('filter').value,
      pager: document.getElementById('pager-info').textContent,
      titles: [...document.querySelectorAll('#clips .row-title')].map((el) => el.textContent)
    }`);
    assert.equal(pageState.filter, "Clip");
    assert.match(pageState.pager, /Page 2 of 2/);
    assert.deepEqual(pageState.titles, ["Clip 12"]);

    await page.click('[data-state-filter="waiting"]');
    await page.reload();
    await page.waitForSelector("html:not(.booting)");
    await page.waitForSelector("#clips .row");
    const waitingFrames = await page.evaluate("return window.__viewFrames");
    assert.ok(waitingFrames.length > 0, "the waiting view recorder saw a frame");
    assert.deepEqual(waitingFrames.slice(1), [], "the waiting rows do not pop in after the first paint");
    const waitingState = await page.evaluate(`return {
      filter: document.getElementById('filter').value,
      stateFilter: document.querySelector('[data-state-filter="waiting"]').getAttribute('aria-pressed'),
      titles: [...document.querySelectorAll('#clips .row-title')].map((el) => el.textContent)
    }`);
    assert.equal(waitingState.filter, "Clip");
    assert.equal(waitingState.stateFilter, "true");
    assert.deepEqual(waitingState.titles, ["Clip 0"]);
  } finally {
    await browser.close();
    server.stop();
  }
});

test("refresh keeps the selected done page in the first paint", { skip: NO_BROWSER }, async () => {
  const cards = Array.from({ length: 13 }, (_, index) => ({
    ...card,
    link: `https://medal.tv/clips/${index}/clip`,
    url: `https://cdn.medal.tv/${index}.mp4`,
    title: `Clip ${index}`,
  }));
  const server = await startServer({ clips: 1 });
  const browser = await openBrowser();
  const page = browser.page;
  try {
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: cards }),
    });
    assert.equal(queued.status, 200);
    const started = await fetch(`${server.origin}/download`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cards.map((clip) => clip.link)),
    });
    assert.equal(started.status, 202);
    const { job } = await started.json();
    for (let i = 0; i < 300; i += 1) {
      const status = await (await fetch(`${server.origin}/download?job=${job}`)).json();
      if (!status.running) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stored = await (await fetch(`${server.origin}/queue`)).json();
    assert.equal(stored.done.length, cards.length, "the batch must finish before testing pagination");
    await page.goto(server.origin);
    await page.waitForSelector("html:not(.booting)");
    await page.click("#done-toggle");
    await page.waitForVisible("#done-list .row");
    await page.click("#done-pager-next");
    const before = await page.evaluate(`return {
      pager: document.getElementById('done-pager-info').textContent,
      titles: [...document.querySelectorAll('#done-list .row-title')].map((el) => el.textContent)
    }`);
    assert.match(before.pager, /Page 2 of 2/);
    assert.equal(before.titles.length, 1);

    await page.addInitScript(`
      window.__donePageFrames = [];
      let previous = "";
      const sample = () => {
        const key = JSON.stringify({
          pager: document.getElementById("done-pager-info")?.textContent,
          titles: [...document.querySelectorAll("#done-list .row-title")].map((el) => el.textContent)
        });
        if (key !== previous) {
          previous = key;
          window.__donePageFrames.push(key);
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    `);
    await page.reload();
    await page.waitForSelector("html:not(.booting)");
    await page.waitForVisible("#done-list .row");
    const frames = await page.evaluate("return window.__donePageFrames");
    assert.ok(frames.length > 0, "the done-page recorder saw a frame");
    assert.deepEqual(frames.slice(1), [], "the selected done page does not pop in after the first paint");
    const restored = await page.evaluate(`return {
      pager: document.getElementById('done-pager-info').textContent,
      titles: [...document.querySelectorAll('#done-list .row-title')].map((el) => el.textContent)
    }`);
    assert.match(restored.pager, /Page 2 of 2/);
    assert.deepEqual(restored.titles, before.titles);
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
