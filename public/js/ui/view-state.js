// @ts-check

import { CHIPS } from "@shared/queue-state.js";

export const QUEUE_VIEW_KEY = "medal.queueView";

/**
 * @typedef {{ page: number, chip: "all" | "queued" | "downloading" | "failed" | "waiting" | "done", filter: string }} QueueView
 */

/** @param {{ getItem: (key: string) => string | null }} storage @returns {QueueView} */
export function readQueueView(storage) {
  try {
    const value = JSON.parse(storage.getItem(QUEUE_VIEW_KEY) || "null");
    if (!value || typeof value !== "object") return { page: 0, chip: "all", filter: "" };
    return {
      page: Number.isInteger(value.page) && value.page >= 0 ? value.page : 0,
      chip: CHIPS.some(({ key }) => key === value.chip) ? value.chip : "all",
      filter: typeof value.filter === "string" ? value.filter : "",
    };
  } catch {
    return { page: 0, chip: "all", filter: "" };
  }
}

/** @param {{ setItem: (key: string, value: string) => void }} storage @param {QueueView} view */
export function writeQueueView(storage, view) {
  try {
    storage.setItem(QUEUE_VIEW_KEY, JSON.stringify(view));
  } catch {
    // Storage can be unavailable in private browsing; the current page still works.
  }
}
