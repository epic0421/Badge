// @ts-check
// ---- What the server said was running when it sent this page ----
//
// A job outlives the page that started it. Reload halfway through a fetch and the work carries on, so
// the page that comes back has to be locked from its first frame — but the store only learns about a
// job once a flow has asked the server and been answered, and until then it says "nothing", which is a
// true answer about this page's knowledge and a wrong one about the server. The store's one subscriber
// fires the moment it registers, with that answer, and used to unlock the links box and the bar for a
// frame or two on every reload during a fetch.
//
// So the page reads the job facts out of the markup that carried them (see ../../../src/http/boot-state.js,
// which stamps them and locks the served controls too) and treats them as the starting answer. The
// claim is dropped only once this page's own probe has come back, because a second tab — which learns
// nothing from its own probes, since it never started the job — must not clear a lock a reload would
// have kept.
//
// Deliberately kept out of the store: the store's three flags are what the flows publish, and a
// page-only fourth would be one more thing for them to keep in step.
//
// The locks are written straight to the controls rather than through the renderer's `setFetching` and
// `setBusy` on purpose. Both of those repaint from the in-memory queue, which is still empty when this
// runs, so routing the locks through them would wipe the summary line and the Download label the server
// just painted — the very shift `boot-state.js` exists to prevent. Everything touched here is a control
// the renderer only ever sets again from a flag, so it cannot disagree with what follows.

// Relative rather than `@shared/` so `node --test` can load this module without the page's import map,
// the same rule `fetch-flow.js` follows for the shared modules it needs.
import { isWritingPhase } from "../../../shared/boot-state.js";

/**
 * @typedef {{ addPhase: string | null, addFetching: boolean, addRunning: boolean, saveRunning: boolean }} BootJobFacts
 */

/**
 * Reads the two job metas `src/http/boot-state.js` fills in. Both ship empty, so an idle server's
 * markup arrives untouched and an unrecognised value simply means "nothing running".
 *
 * @param {Document} [doc] defaults to the live document; tests pass their own
 * @returns {BootJobFacts}
 */
export function readBootJobFacts(doc = globalThis.document) {
  /** @param {string} name */
  const read = (name) => doc?.querySelector(`meta[name="badge:${name}"]`)?.getAttribute("content") || "";
  const addPhase = read("running-add") || null;
  return {
    addPhase,
    // A job in any phase but `sizing` can still put clips on the grid, which is the only thing that
    // makes a Download press or a new paste unsafe. `phaseOf` on the server answers the same question.
    addFetching: addPhase !== null && isWritingPhase(addPhase),
    addRunning: addPhase !== null,
    saveRunning: read("running-save") === "running",
  };
}

/**
 * `elements` is deliberately the four controls this locks rather than the page's whole element map:
 * `disabled` and `hidden` are what's written here, and naming the control types says which of them
 * carry `disabled` at all — a `HTMLElement` doesn't, so the annotation would have to lie.
 *
 * @param {{
 *   elements?: {
 *     linksBox?: HTMLTextAreaElement | null,
 *     addButton?: HTMLButtonElement | null,
 *     clearTextButton?: HTMLButtonElement | null,
 *     cancelFetchButton?: HTMLButtonElement | null,
 *     downloadButton?: HTMLButtonElement | null,
 *   },
 *   filenameLock?: (locked: boolean) => void,
 *   doc?: Document,
 * }} deps
 *   `doc` defaults to the live document; a test can hand over its own to stand in for a busy server.
 */
export function createBootLocks({ elements = {}, filenameLock = () => {}, doc = undefined } = {}) {
  const facts = readBootJobFacts(doc);
  // The two claims are separate because they are handed back at different moments: the add side as
  // soon as the page's own probe is answered, the save side only when a save it finds has finished.
  let addClaim = facts.addRunning;
  let saveClaim = facts.saveRunning;

  /**
   * Locks what the server says is busy, before anything has been asked.
   *
   * The served markup already ships these controls locked, so in the normal case this changes nothing;
   * it is here because the swaps in `boot-state.js` are string matches against the markup on disk, and
   * a markup edit can silently stop one landing. Called once, at load, while both claims are the
   * server's.
   */
  function apply() {
    if (!addClaim && !saveClaim) return;
    // The same split `syncFetchButton` in main.js applies once the flows take over: a fetch freezes the
    // box because a paste aimed at a grid that's still being written is the one thing it can't use, but
    // a save leaves it open — the queue is settled, and typing the next batch is harmless.
    const fetching = addClaim && facts.addFetching;
    const busy = fetching || saveClaim;
    if (elements.linksBox) elements.linksBox.disabled = fetching;
    if (elements.addButton) elements.addButton.disabled = busy;
    if (elements.clearTextButton) elements.clearTextButton.disabled = busy;
    // The bar's Cancel is the one control that stays live during a fetch, so it is shown here rather
    // than left for the renderer, which only unhides it once a flow has published `addRunning`.
    if (addClaim && elements.cancelFetchButton) {
      elements.cancelFetchButton.hidden = false;
      if (elements.downloadButton) elements.downloadButton.hidden = true;
    }
    if (saveClaim) filenameLock(true);
  }

  return {
    facts,
    apply,
    /**
     * The three flags as the controls should read them: the store's answer, or the server's for as long
     * as this page's probe has not replaced it.
     *
     * Only the add side of the renderer reads this. `setBusy` and `setFetching` are still fed the raw
     * store values, because at load they would repaint the summary line and the Download label from a
     * queue this page has not read yet; `paintBootJobFlags` in main.js gives them the boot answer once
     * the queue is on the page.
     *
     * @param {{ fetching: boolean, saving: boolean, addRunning: boolean }} snapshot
     */
    effective(snapshot) {
      return {
        fetching: Boolean(snapshot.fetching) || (addClaim && facts.addFetching),
        saving: Boolean(snapshot.saving) || saveClaim,
        addRunning: Boolean(snapshot.addRunning) || addClaim,
      };
    },
    /**
     * This page asked the server for itself, so the add side is the flows' to lock from here on.
     *
     * @returns {boolean} whether a claim was actually dropped — the caller re-syncs the controls when
     *   true, and there is nothing to re-sync when the claim was already gone.
     */
    releaseAdd: () => {
      const had = addClaim;
      addClaim = false;
      return had;
    },
    /** This page asked, and the save side is the flows' to lock from here on. */
    releaseSave: () => {
      const had = saveClaim;
      saveClaim = false;
      return had;
    },
  };
}
