// @ts-check

import { formatBytes } from "../../shared/boot-state.js";
import { titleCase } from "../../shared/filename.js";
import { medalPageUrl } from "../../shared/medal-links.js";
import { isValidSize } from "../../shared/queue-limit.js";
import { PAGE_SIZE, pageSlots } from "../../shared/pagination.js";
import { badgeText, STATE_FILTERS, SIZE_STATUS_TEXT, clipState, stateCounts } from "../../shared/queue-state.js";

/** @type {Record<string, string>} */
const ESCAPED = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** @param {unknown} value */
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ESCAPED[char]);
}

/** @param {unknown} value */
function text(value) {
  return typeof value === "string" ? value : "";
}

/** @param {unknown} value */
function dateText(value) {
  if (value == null || value === "") return "";
  const date = new Date(/** @type {string | number} */ (value));
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" }).format(date);
}

/** @param {unknown} value */
function thumbnail(value) {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

/**
 * Render one initial row using the same broad structure as the browser renderer. All untrusted
 * values are escaped; the browser replaces these rows when it adopts the live state.
 *
 * @param {Record<string, any>} card
 * @param {"queue" | "done"} mode
 * @param {Map<number, unknown>} activeTasks
 */
function bootRow(card, mode, activeTasks) {
  const title = text(card.title) || text(card.link) || "Untitled clip";
  const url = text(card.url);
  const state = clipState(card, activeTasks);
  const bytes = isValidSize(card.sizeBytes ?? card.size) ? (card.sizeBytes ?? card.size) : 0;
  const settled = card.sizeProbed === true || card.probed === true || bytes > 0;
  const size = bytes > 0 ? formatBytes(bytes) : settled ? "" : SIZE_STATUS_TEXT;
  const sub = mode === "done"
    ? text(card.savedAs)
    : [card.game ? titleCase(text(card.game)) : "", text(card.username), dateText(card.date)].filter(Boolean).join(" · ");
  const pageUrl = medalPageUrl(card.link);
  const titleMarkup = pageUrl
    ? `<a href="${escapeHtml(pageUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(title)}</a>`
    : escapeHtml(title);
  const image = thumbnail(card.thumbnail);
  const thumb = image
    ? `<img src="${escapeHtml(image)}" alt="" width="76" height="43" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
    : '<svg class="icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m8 5 12 7-12 7z"/></svg>';
  const checkbox = mode === "queue"
    ? `<input type="checkbox" class="check" ${card.selected !== false ? "checked" : ""} aria-label="Include ${escapeHtml(title)}">`
    : "";
  const actions = [];
  if (mode === "done") actions.push('<button type="button" class="btn-plain row-again">Download again</button>');
  if (mode === "queue" && !url && card.linkFailed === true) actions.push('<button type="button" class="btn-plain row-again">Ask again</button>');
  if (mode === "queue" && card.failed === true) actions.push('<button type="button" class="btn-plain row-again">Try again</button>');
  const actionTitle = text(card.title) || "this clip";
  const removeLabel = mode === "done" ? `Remove ${actionTitle} from the done list` : `Remove ${actionTitle} from the queue`;
  // This is the same SVG that makeIconButton creates; a text × would flash before the first render.
  const removeIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';
  actions.push(`<button type="button" class="btn-plain row-action" aria-label="${escapeHtml(removeLabel)}">${removeIcon}</button>`);
  const reason = card.failed === true && text(card.failedMessage)
    ? `<span class="row-reason" title="${escapeHtml(card.failedMessage)}">${escapeHtml(card.failedMessage)}</span>`
    : '<span class="row-reason" hidden></span>';
  const selected = mode === "queue" && card.selected !== false ? " selected" : "";
  const label = badgeText(card, state, activeTasks);
  const sizeClass = size === SIZE_STATUS_TEXT ? "row-size size-status" : "row-size";

  return `<div class="row${selected}" data-state="${state}">`
    + `<span class="cell cell-select">${checkbox}</span>`
    + `<span class="cell cell-thumb"><span class="thumb-box">${thumb}</span></span>`
    + `<span class="cell cell-text"><span class="row-title">${titleMarkup}</span>`
    + `<span class="row-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</span>`
    + `<span class="row-inline"><span class="badge badge-${state}">${escapeHtml(label)}</span><span class="${sizeClass}">${escapeHtml(size)}</span></span>`
    + reason
    + `</span><span class="cell cell-size"><span class="${sizeClass}">${escapeHtml(size)}</span></span>`
    + `<span class="cell cell-state"><span class="badge badge-${state}">${escapeHtml(label)}</span></span>`
    + `<span class="cell cell-action"><span class="row-actions">${actions.join("")}</span></span>`
    + '<div class="row-progress" hidden><span class="progress-fill"></span></div></div>';
}

/**
 * Render the first page of a stored list for the initial HTML.
 *
 * @param {Record<string, any>[] | null | undefined} cards
 * @param {"queue" | "done"} mode
 * @param {Map<number, unknown>} [activeTasks]
 * @param {number} [page]
 * @returns {string}
 */
export function renderBootRows(cards, mode, activeTasks = new Map(), page = 0) {
  const list = Array.isArray(cards) ? cards : [];
  const ordered = mode === "done" ? [...list].reverse() : list;
  const fetching = mode === "queue" ? ordered.filter((card) => clipState(card, activeTasks) === "downloading") : [];
  const rest = mode === "queue" ? ordered.filter((card) => clipState(card, activeTasks) !== "downloading") : ordered;
  const start = page * PAGE_SIZE;
  return fetching.concat(rest).slice(start, start + PAGE_SIZE).map((card) => bootRow(card, mode, activeTasks)).join("");
}

/**
 * Render the first page's pager contents for the initial HTML.
 *
 * @param {number} total
 * @param {number} [current]
 */
export function renderBootPager(total, current = 0) {
  if (total <= PAGE_SIZE) return { show: false, info: "", pages: "", prevDisabled: true, nextDisabled: true };
  const pageCount = Math.ceil(total / PAGE_SIZE);
  current = Math.min(Math.max(current, 0), pageCount - 1);
  const from = current * PAGE_SIZE;
  const shown = Math.min(PAGE_SIZE, total - from);
  const info = `Page ${current + 1} of ${pageCount.toLocaleString("en-US")} · showing ${from + 1}–${from + shown} of ${total.toLocaleString("en-US")}`;
  const pages = pageSlots(current, pageCount).map((index) => {
    if (index === null) return '<span class="pager-gap" aria-hidden="true">…</span>';
    const currentAttribute = index === current ? ' aria-current="page"' : "";
    return `<button type="button" class="btn-plain pager-page" aria-label="Go to page ${index + 1}"${currentAttribute}>${index + 1}</button>`;
  }).join("");
  return { show: true, info, pages, prevDisabled: current === 0, nextDisabled: current >= pageCount - 1 };
}

/**
 * Render state filters with their initial counts for the first HTML.
 *
 * @param {Record<string, any>[]} cards
 * @param {Map<number, unknown>} [activeTasks]
 * @param {string} [selected]
 * @returns {string}
 */
export function renderBootStateFilters(cards, activeTasks = new Map(), selected = "all") {
  const counts = stateCounts(cards, activeTasks);
  return STATE_FILTERS.map(({ key, label }) =>
    `<button type="button" class="btn-plain state-filter state-filter-${key}" data-state-filter="${key}" aria-pressed="${key === selected}">${label}<span class="state-filter-count">${counts[key]}</span></button>`,
  ).join("");
}
