// @ts-check
import { buildFilename } from "./filename.js";
import { isValidSize } from "./queue-limit.js";

/** @typedef {import("./filename.js").FilenameSettings} FilenameSettings */

/**
 * @typedef {object} BootCard
 * @property {number} [sizeBytes]
 * @property {number} [size]
 * @property {boolean} [sizeProbed]
 * @property {boolean} [probed]
 * @property {boolean} [failed]
 * @property {boolean} [selected]
 */

/**
 * Return a sample clip, optionally at a specific instant.
 *
 * @param {Date} [date]
 */
export function sampleClip(date = new Date()) {
  return {
    game: "Minecraft",
    username: "username",
    title: "Best clip title ever",
    date: date.toISOString(),
  };
}

/** Minimum links-box rows. */
export const MIN_LINK_ROWS = 5;
/** Maximum initial links-box height; larger drafts scroll instead of creating a huge textarea. */
export const MAX_LINK_ROWS = 100;

/** Add-job phases in which cards can still be written. */
export const ADD_WRITING_PHASES = Object.freeze(["reading", "resolving"]);

/**
 * Whether an add job can still add clips.
 *
 * @param {string | undefined} phase
 * @returns {boolean}
 */
export function isWritingPhase(phase) {
  return phase === undefined || ADD_WRITING_PHASES.includes(phase);
}

/**
 * Number of links-box rows needed for text, capped so a huge draft cannot create an unbounded box.
 *
 * @param {string | null | undefined} text
 * @returns {number}
 */
export function linkRows(text) {
  const lines = String(text ?? "").split("\n").length;
  return Math.min(MAX_LINK_ROWS, Math.max(MIN_LINK_ROWS, lines));
}

/**
 * Filename example for the sample clip, or an empty string.
 *
 * @param {FilenameSettings | null | undefined} settings
 * @param {string} [timeZone]
 * @param {Date} [date]
 * @returns {string}
 */
export function templateExample(settings, timeZone, date) {
  if (!settings) return "";
  const name = buildFilename(sampleClip(date), settings, timeZone);
  return name === "clip" ? "" : name;
}

/**
 * Return a card's validated byte count, or 0 for an invalid value.
 *
 * @param {BootCard | null | undefined} clip
 * @returns {number}
 */
function sizeOf(clip) {
  const bytes = clip?.sizeBytes ?? clip?.size ?? 0;
  return isValidSize(bytes) ? bytes : 0;
}

/** Sum sizes without allowing precision loss or Infinity to become a misleading total. */
/** @param {BootCard[]} clips @returns {number | null} */
function sumSizes(clips) {
  let total = 0;
  for (const clip of clips) {
    total += sizeOf(clip);
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

/**
 * Whether a card's size is still unknown.
 *
 * @param {BootCard | null | undefined} clip
 * @returns {boolean}
 */
function stillCounting(clip) {
  const bytes = sizeOf(clip);
  return !(clip?.sizeProbed === true || clip?.probed === true || bytes > 0);
}

/**
 * Build the queue summary line.
 *
 * @param {BootCard[] | null | undefined} cards
 * @param {number} [doneCount]
 * @returns {string}
 */
export function summaryLine(cards, doneCount = 0) {
  const list = Array.isArray(cards) ? cards : [];
  const queued = list.length;
  const failed = list.filter((clip) => clip?.failed === true).length;
  const parts = [`${queued.toLocaleString("en-US")} clip${queued === 1 ? "" : "s"}`];

  const counting = list.some(stillCounting);
  const totalSize = sumSizes(list);
  if (!counting && totalSize !== null && totalSize > 0) parts.push(`about ${formatBytes(totalSize)}`);
  if (failed > 0) parts.push(`${failed} failed`);

  return queued ? parts.join(" · ") : doneCount ? "Nothing queued" : "";
}

/**
 * Build the Download button label.
 *
 * @param {BootCard[] | null | undefined} cards
 * @returns {string}
 */
export function downloadLabel(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const chosen = list.filter((clip) => clip?.selected !== false);
  if (chosen.length === 0) return "Download";

  const chosenSize = sumSizes(chosen);
  const chosenCounting = chosen.some(stillCounting);
  const sizeClause = chosen.length && !chosenCounting && chosenSize !== null && chosenSize > 0 ? ` · ${formatBytes(chosenSize)}` : "";
  return (chosen.length === 1 ? "Download 1 clip" : `Download ${chosen.length} clips`) + sizeClause;
}

/**
 * Format a byte count using binary units.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

export const FINISHED_DIRECTORY_MESSAGE = "They're in this server's downloads folder, in a folder stamped with the time the batch ran.";

/**
 * The completed card's summary, shared by the server's first paint and the live renderer.
 *
 * @param {BootCard[] | null | undefined} done
 * @param {number} [failed]
 * @returns {string}
 */
export function finishedSummary(done, failed = 0) {
  const list = Array.isArray(done) ? done : [];
  const saved = list.length;
  const size = sumSizes(list);
  const parts = [`${saved.toLocaleString("en-US")} clip${saved === 1 ? "" : "s"} saved`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (size !== null && size > 0) parts.push(`${formatBytes(size)} in total`);
  return parts.join(" · ");
}

/**
 * Label a download's progress, including the current file when one is active.
 *
 * @param {number} finished
 * @param {number} total
 * @param {{ file?: string, name?: string, bytes?: number, total?: number }[]} active
 * @returns {string}
 */
export function progressLabel(finished, total, active) {
  if (!active.length) return `Downloaded ${finished}/${total}`;
  const task = active[0];
  const name = task.file || task.name || "the next clip";
  const bytes = task.total ? ` · ${formatBytes(task.bytes || 0)} of ${formatBytes(task.total)}` : "";
  return `Downloading ${finished}/${total} — ${name}${bytes}`;
}
