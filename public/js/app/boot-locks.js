// @ts-check

import { isWritingPhase } from "../../../shared/boot-state.js";

/** @typedef {{ addPhase: string | null, addFetching: boolean, addRunning: boolean, saveRunning: boolean }} BootJobFacts */

/**
 * Read boot job metadata.
 *
 * @param {Document} [doc]
 * @returns {BootJobFacts}
 */
export function readBootJobFacts(doc = globalThis.document) {
  /** @param {string} name */
  const read = (name) => doc?.querySelector(`meta[name="badge:${name}"]`)?.getAttribute("content") || "";
  const addPhase = read("running-add") || null;
  const addRunning = addPhase !== null && addPhase !== "done";
  return {
    addPhase: addRunning ? addPhase : null,
    addFetching: addRunning && isWritingPhase(addPhase),
    addRunning,
    saveRunning: read("running-save") === "running",
  };
}

/**
 * Create controls for the server's boot-time job claims.
 *
 * @param {{
 *   elements?: {
 *     linksBox?: HTMLTextAreaElement | null,
 *     addButton?: HTMLButtonElement | null,
 *     clearTextButton?: HTMLButtonElement | null,
 *     clearQueueButton?: HTMLButtonElement | null,
 *     cancelFetchButton?: HTMLButtonElement | null,
 *     downloadButton?: HTMLButtonElement | null,
 *   },
 *   filenameLock?: (locked: boolean) => void,
 *   doc?: Document,
 * }} deps
 */
export function createBootLocks({ elements = {}, filenameLock = () => {}, doc = undefined } = {}) {
  const facts = readBootJobFacts(doc);
  let addClaim = facts.addRunning;
  let saveClaim = facts.saveRunning;

  /** Apply the initial server claims. */
  function apply() {
    if (!addClaim && !saveClaim) return;
    const fetching = addClaim && facts.addFetching;
    const busy = addClaim || saveClaim;
    if (elements.linksBox) elements.linksBox.disabled = fetching;
    if (elements.addButton) elements.addButton.disabled = busy;
    if (elements.clearTextButton) elements.clearTextButton.disabled = busy;
    if (elements.clearQueueButton) elements.clearQueueButton.disabled = busy;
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
     * Combine boot claims with later store snapshots.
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
    /** Drop the add claim and report whether it existed. @returns {boolean} */
    releaseAdd: () => {
      const had = addClaim;
      addClaim = false;
      return had;
    },
    /** Drop the save claim and report whether it existed. @returns {boolean} */
    releaseSave: () => {
      const had = saveClaim;
      saveClaim = false;
      return had;
    },
  };
}
