// @ts-check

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
    const fetching = addClaim && facts.addFetching;
    const busy = fetching || saveClaim;
    if (elements.linksBox) elements.linksBox.disabled = fetching;
    if (elements.addButton) elements.addButton.disabled = busy;
    if (elements.clearTextButton) elements.clearTextButton.disabled = busy;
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
