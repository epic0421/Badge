// @ts-check

import { STATE_FILTERS } from "../../../shared/queue-state.js";
import { makeElement } from "./dom.js";

/** @typedef {"done" | "downloading" | "failed" | "queued" | "waiting"} ClipState */

/**
 * @param {{
 *   container: HTMLDivElement,
 *   getStateFilter: () => ClipState | "all",
 *   onChange: (key: ClipState | "all") => void
 * }} options
 * @returns {(counts: Record<ClipState | "all", number>) => void}
 */
export function createStateFilterRenderer({ container, getStateFilter, onChange }) {
  return (counts) => {
    if (container.childElementCount !== STATE_FILTERS.length) {
      container.replaceChildren(
        ...STATE_FILTERS.map(({ key, label }) => {
          const button = makeElement("button", `btn-plain state-filter state-filter-${key}`, label);
          button.type = "button";
          button.dataset.stateFilter = key;
          const count = makeElement("span", "state-filter-count");
          button.append(count);
          return button;
        }),
      );
    }
    for (const element of container.children) {
      const button = /** @type {HTMLButtonElement} */ (element);
      const key = /** @type {ClipState | "all"} */ (button.dataset.stateFilter);
      button.onclick = () => onChange(key);
      button.setAttribute("aria-pressed", String(getStateFilter() === key));
      /** @type {HTMLSpanElement} */ (button.querySelector(".state-filter-count")).textContent = String(counts[key] ?? 0);
    }
  };
}
