// @ts-check

import { STATE_FILTERS } from "./queue-state.js";

/**
 * @typedef {{ page: number, stateFilter: "all" | "queued" | "downloading" | "failed" | "waiting" | "done", filter: string, donePage: number }} QueueView
 */

/**
 * Read the queue view from the URL. Pages are one-based on the wire and zero-based in the renderer.
 *
 * @param {string} [search]
 * @returns {QueueView}
 */
export function parseQueueView(search = "") {
  const params = new URLSearchParams(search);
  const requestedPage = Number(params.get("page") ?? 1);
  const requestedDonePage = Number(params.get("donePage") ?? 1);
  const requestedState = params.get("state") ?? "all";
  const stateFilter = STATE_FILTERS.find(({ key }) => key === requestedState)?.key ?? "all";
  return {
    page: Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage - 1 : 0,
    stateFilter,
    filter: params.get("filter") ?? "",
    donePage: Number.isInteger(requestedDonePage) && requestedDonePage > 0 ? requestedDonePage - 1 : 0,
  };
}

/**
 * Serialize only the queue view parameters; unrelated URL parameters are left to the caller.
 *
 * @param {QueueView} view
 * @returns {string}
 */
export function queueViewSearch(view) {
  const params = new URLSearchParams();
  if (view.page > 0) params.set("page", String(view.page + 1));
  if (view.stateFilter !== "all") params.set("state", view.stateFilter);
  if (view.filter) params.set("filter", view.filter);
  if (view.donePage > 0) params.set("donePage", String(view.donePage + 1));
  return params.toString();
}
