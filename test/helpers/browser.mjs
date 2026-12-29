// A dependency-free driver for a headless Chrome, so a test can assert on what the page actually
// renders rather than on the text of a stylesheet.
//
// Node 26 has `fetch` and `WebSocket` built in, so talking CDP needs no package: launch Chrome with
// `--remote-debugging-port`, ask its DevTools endpoint for the page target, and drive it over a
// socket. Nothing here is installed by the project — the browser is found on the machine, and a
// machine without one gets a skip rather than a failure.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Where a Chrome-ish binary might be, in the order we'd rather use it. */
function candidates() {
  const list = [];
  if (process.env.CHROME) list.push(process.env.CHROME);
  const cache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).filter((d) => d.startsWith("chromium-")).sort().reverse()) {
      list.push(path.join(cache, dir, "chrome-linux64", "chrome"), path.join(cache, dir, "chrome-linux", "chrome"));
    }
  }
  list.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return list.filter((p) => existsSync(p));
}

/** A Chrome binary on this machine, or null. */
export function findChrome() {
  return candidates()[0] ?? null;
}

/** A port nothing is holding, for the server and the DevTools socket. */
export async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      // Read inside the callback: the port belongs to this probe, and resolving it later would let a
      // second call see the first one's.
      const address = probe.address();
      probe.close(() => resolve(address && typeof address === "object" ? address.port : 0));
    });
  });
}

/**
 * Launches headless Chrome and returns a page plus a `close`. Throws if the machine has no browser —
 * callers should catch that and skip.
 */
export async function openBrowser({ width = 1280, height = 900 } = {}) {
  const chrome = findChrome();
  if (!chrome) throw new Error("no Chrome binary on this machine");

  const debugPort = await freePort();
  const profileDir = path.join(os.tmpdir(), `badge-cdp-${debugPort}`);
  const proc = spawn(
    chrome,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const wsUrl = await (async () => {
    for (let i = 0; i < 150; i += 1) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        const page = targets.find((t) => t.type === "page");
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      } catch {
        /* not up yet */
      }
      await sleep(100);
    }
    throw new Error("Chrome did not come up");
  })();

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${msg.method}: ${msg.error.message} ${JSON.stringify(msg.error.data ?? msg.error)}`));
    else p.resolve(msg.result);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 60_000).unref();
    });

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };

  // `DOM.querySelector` works from a node, and the document's is the one node that always exists. It
  // has to be re-fetched after a navigation, because the id refers to the old document's root.
  let documentRoot = 0;
  const root = async () => {
    if (!documentRoot) {
      const { root: node } = await send("DOM.getDocument", { depth: 0 });
      documentRoot = node.nodeId;
    }
    return documentRoot;
  };

  let viewport = { width, height };
  let mobile = false;
  const metrics = () =>
    send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("DOM.enable");
  await send("CSS.enable");
  await metrics();

  const page = {
    evaluate,
    async goto(url) {
      await send("Page.navigate", { url });
      for (let i = 0; i < 200; i += 1) {
        if ((await evaluate("return document.readyState")) === "complete") return;
        await sleep(50);
      }
    },
    /** Reloads and waits, dropping the cached document node the pseudo-state calls work from. */
    async reload() {
      documentRoot = 0;
      await send("Page.reload");
      for (let i = 0; i < 200; i += 1) {
        if ((await evaluate("return document.readyState")) === "complete") return;
        await sleep(50);
      }
    },
    /**
     * Runs `source` on every document this page loads from now on, including the ones reached by a
     * reload, and before any of the page's own scripts.
     *
     * The only way to observe the first frames of a reload: a `page.evaluate` sampling loop dies with
     * "Execution context was destroyed" the moment the navigation starts, so anything recorded that way
     * is missing exactly the frames worth checking. Write into `window` here and read it back after.
     */
    async addInitScript(source) {
      await send("Page.addScriptToEvaluateOnNewDocument", { source });
      return true;
    },
    async waitForSelector(selector, timeoutMs = 20_000) {
      for (let i = 0; i < timeoutMs / 50; i += 1) {
        if (await evaluate(`return Boolean(document.querySelector(${JSON.stringify(selector)}))`)) return;
        await sleep(50);
      }
      throw new Error(`timeout waiting for ${selector}`);
    },
    /**
     * Waits for the element to be *laid out*, not merely present.
     *
     * `waitForSelector` answers as soon as the node exists, and most of what this page draws is in the
     * document but hidden — `#finished` ships with `hidden`, and the page only lifts it once its first
     * render has run. A computed style read straight after a reload therefore measures the hidden
     * variant, which is a different answer and sometimes no answer at all.
     *
     * "Laid out" is `display: none` off, `visibility: hidden` off and a box with a width, rather than
     * `offsetParent`, which is null for a fixed element and so would never settle for one.
     */
    async waitForVisible(selector, timeoutMs = 20_000) {
      for (let i = 0; i < timeoutMs / 50; i += 1) {
        const shown = await evaluate(`{
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return false;
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && el.getBoundingClientRect().width > 0;
        }`);
        if (shown) return;
        await sleep(50);
      }
      throw new Error(`timeout waiting for ${selector} to be visible`);
    },
    async waitForText(selector, text, timeoutMs = 20_000) {
      for (let i = 0; i < timeoutMs / 50; i += 1) {
        const value = await evaluate(`return document.querySelector(${JSON.stringify(selector)})?.textContent || "";`);
        if (value.includes(text)) return value;
        await sleep(50);
      }
      throw new Error(`timeout waiting for ${selector} to contain ${JSON.stringify(text)}`);
    },
    async click(selector) {
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); return true`);
    },
    async type(selector, text) {
      await evaluate(`{
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(text)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }`);
    },
    async setViewport(w, h) {
      viewport = { width: w, height: h };
      await metrics();
    },
    /**
     * Pretends to be a phone. `pointer: coarse` — which is what the stylesheet's touch block keys on —
     * only turns on for a device the browser believes has a finger, not for a narrow window, so a test
     * that cares about thumb sizes has to ask for the device rather than the width.
     */
    async mobile(isMobile) {
      mobile = isMobile;
      await metrics();
      // Chrome refuses `maxTouchPoints: 0` alongside `enabled: false`, so the points stay and only the
      // switch goes back off.
      await send("Emulation.setTouchEmulationEnabled", { enabled: isMobile, maxTouchPoints: 1 });
    },
    /**
     * Pretends the user asked for `prefers-reduced-motion: reduce` (or any other media feature), so a
     * test can read what the `@media` block does to the page rather than reading its text.
     */
    async emulateMedia(features) {
      await send("Emulation.setEmulatedMedia", {
        media: "",
        features: Object.entries(features).map(([name, value]) => ({ name, value })),
      });
    },
    /** The computed style and box of the first element matching `selector`, for layout assertions. */
    async styleOf(selector, props) {
      return evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const cs = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        const out = { box: { w: Math.round(box.width), h: Math.round(box.height), x: Math.round(box.x), y: Math.round(box.y) } };
        for (const p of ${JSON.stringify(props)}) out[p] = cs[p];
        return out;
      `);
    },
    /** The same, for every element matching `selector`. */
    async stylesOf(selector, props) {
      return evaluate(`
        const cs = (el) => {
          const s = getComputedStyle(el);
          const box = el.getBoundingClientRect();
          const out = { box: { w: Math.round(box.width), h: Math.round(box.height), x: Math.round(box.x), y: Math.round(box.y) } };
          for (const p of ${JSON.stringify(props)}) out[p] = s[p];
          return out;
        };
        return [...document.querySelectorAll(${JSON.stringify(selector)})].map(cs);
      `);
    },
    /**
     * Where an element's first piece of text actually starts and ends, measured with a Range. A
     * stylesheet's `justify-content` is only a means; what a reader sees is where the word lands, and a
     * Range is the only thing that reports the position of a bare text node.
     */
    async textRect(selector) {
      return evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const range = document.createRange();
        range.selectNodeContents(el);
        const rect = range.getBoundingClientRect();
        return { x: Math.round(rect.x), right: Math.round(rect.right), w: Math.round(rect.width) };
      `);
    },
    /**
     * The x a cell's contents start at — its border box plus its padding. Two cells in the same grid
     * column only line up if their *content* does, and the header's cells and the rows' cells carry
     * their own padding.
     */
    async contentX(selector) {
      return evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const cs = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return Math.round(box.x + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft));
      `);
    },
    /** A DOM property (`disabled`, `hidden`, `value`) of the first element matching `selector`. */
    async prop(selector, name) {
      return evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        return el ? (el[${JSON.stringify(name)}] ?? null) : null;
      `);
    },
    /**
     * Holds a pseudo-class on an element, so a test can read the style a `:hover` or `:focus-visible`
     * rule produces without a mouse. CDP's `CSS.forcePseudoState` is the only way to ask a headless
     * browser for the focus ring: it is deliberately not reachable by keyboard-simulated input,
     * because whether a synthetic Tab counts as "visible" focus depends on where focus came from.
     */
    async forceState(selector, states) {
      const { nodeId } = await send("DOM.querySelector", { nodeId: await root(), selector });
      if (!nodeId) throw new Error(`no element for ${selector}`);
      await send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: states });
      return true;
    },
    async clearState(selector) {
      const { nodeId } = await send("DOM.querySelector", { nodeId: await root(), selector });
      if (nodeId) await send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      return true;
    },
  };

  return {
    page,
    async close() {
      try {
        ws.close();
      } catch {
        /* already gone */
      }
      proc.kill("SIGKILL");
      await sleep(150);
      rmSync(profileDir, { recursive: true, force: true });
    },
  };
}
