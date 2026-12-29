// @ts-check

import { CHIPS } from "./queue-state.js";

/**
 * @typedef {{ page: number, chip: "all" | "queued" | "downloading" | "failed" | "waiting" | "done", filter: string }} QueueView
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
  const requestedChip = params.get("chip") ?? "all";
  const chip = CHIPS.find(({ key }) => key === requestedChip)?.key ?? "all";
  return {
    page: Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage - 1 : 0,
    chip,
    filter: params.get("filter") ?? "",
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
  if (view.chip !== "all") params.set("chip", view.chip);
  if (view.filter) params.set("filter", view.filter);
  return params.toString();
}
