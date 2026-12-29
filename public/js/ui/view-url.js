// @ts-check

import { parseQueueView, queueViewSearch } from "../../../shared/view-state.js";

/** @typedef {import("../../../shared/view-state.js").QueueView} QueueView */

const VIEW_KEYS = ["page", "state", "donePage", "filter"];

/**
 * Update only the view parameters, preserving the other view state and unrelated URL parameters.
 *
 * @param {Partial<QueueView>} view
 * @param {{ location?: Location, history?: History }} [deps]
 */
export function updateViewUrl(view, { location = globalThis.location, history = globalThis.history } = {}) {
  const url = new URL(location.href);
  const current = parseQueueView(url.search);
  const params = new URLSearchParams(queueViewSearch({ ...current, ...view }));
  for (const key of VIEW_KEYS) url.searchParams.delete(key);
  for (const [key, value] of params) url.searchParams.set(key, value);
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
}
