// @ts-check

import {
  DATE_FORMATS,
  DEFAULT_ORDER,
  DEFAULT_SETTINGS,
  PARTS,
  buildFilename,
  withDateFormat,
  withMovedPart,
  withToggledPart,
} from "../../../shared/filename.js";
import { resolveTimeZone, UTC } from "../../../shared/timezone.js";
import { sampleClip } from "../../../shared/boot-state.js";

const list = /** @type {HTMLDivElement} */ (document.getElementById("filename-list"));
const preview = /** @type {HTMLParagraphElement} */ (document.getElementById("filename-preview"));
const resetButton = /** @type {HTMLButtonElement} */ (document.getElementById("filename-reset"));
const formatSelect = /** @type {HTMLSelectElement} */ (document.getElementById("filename-date-format"));
const savedNote = /** @type {HTMLSpanElement} */ (document.getElementById("drawer-saved"));

/** One of the five name parts, as `PARTS` spells it. */
/** @typedef {keyof typeof PARTS} PartName */

/** The settings sync this section draws and edits (see ../app/filename-settings.js). */
/** @typedef {ReturnType<typeof import("../app/filename-settings.js").createFilenameSettingsSync>} FilenameSync */

/**
 * The settings, as the server holds them. Owned by ../app/filename-settings.js; this module only
 * draws them and asks for changes. Wired in by `initFilenamePanel`, because the sync needs the page's
 * status line and tab bridge, which this module has no business reaching for.
 */
/** @type {FilenameSync | null} */
let settings = null;

let locked = false;


/**
 * The instant the page was served, as a `Date`, or `null` when the page doesn't say.
 *
 * The server stamps it into a `<meta>` on the way out (see src/http/boot-state.js) and names the
 * "Files are named like …" sentence with it in the same breath. Reading it back here — rather than
 * calling `new Date()` again — is what keeps the sentence the server painted and the one this module
 * replaces it with naming the same second. Two clocks read seconds apart make the seconds digit tick
 * on a slow load, and a line of pure text has no other way to flicker.
 *
 * Read once and cached: it is a constant for the life of the tab, and the preview is redrawn on every
 * keystroke in the drawer, so it must not drift between two keystrokes either.
 */
/** @type {Date | null | undefined} */
let loadInstant;
function loadInstantDate() {
  if (loadInstant === undefined) {
    const meta = document.querySelector('meta[name="badge:load-instant"]');
    const content = meta?.getAttribute("content");
    const parsed = content ? new Date(content) : null;
    loadInstant = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  }
  return loadInstant;
}

/** The sample clip, named at the page's load instant (or now, if the page didn't stamp one). */
function previewClip() {
  return sampleClip(loadInstantDate() ?? new Date());
}

/** An arrow for the move buttons. Icons are decoration, so they're hidden from assistive tech. */
/** @param {"up" | "down"} direction */
function arrow(direction) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", direction === "up" ? "m6 14 6-6 6 6" : "m6 10 6 6 6-6");
  svg.append(path);
  return svg;
}

function renderList() {
  if (!settings) return;
  const sync = settings;
  const { order, enabled } = /** @type {{ order: readonly PartName[], enabled: readonly string[] }} */ (sync.get());
  const on = new Set(enabled);

  list.replaceChildren(
    ...order.map((part, position) => {
      const included = on.has(part);

      const row = document.createElement("div");
      row.className = "part-row" + (included ? "" : " off");
      row.dataset.part = part;

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "check";
      checkbox.checked = included;
      checkbox.disabled = locked;
      checkbox.id = `filename-part-${part}`;
      checkbox.setAttribute("aria-label", `Include the ${PARTS[part].label.toLowerCase()} in the file name`);
      checkbox.onchange = () => {
        const next = withToggledPart(sync.get(), part);
        if (!next) {
          checkbox.checked = true;
          return;
        }
        sync.change(next);
        document.getElementById(`filename-part-${part}`)?.focus();
      };

      const label = document.createElement("label");
      label.className = "part-name";
      label.htmlFor = checkbox.id;
      label.textContent = PARTS[part].label;

      row.append(checkbox, label, moveButton("up", part, position === 0), moveButton("down", part, position === order.length - 1));
      return row;
    }),
  );
}

/**
 * @param {"up" | "down"} direction
 * @param {PartName} part
 * @param {boolean} disabled
 */
function moveButton(direction, part, disabled) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn-plain part-move";
  button.dataset.part = part;
  button.dataset.direction = direction;
  button.disabled = locked || disabled;
  button.append(arrow(direction));
  button.setAttribute("aria-label", `Move ${PARTS[part].label} ${direction}`);
  button.onclick = () => {
    if (!settings) return;
    const { order } = settings.get();
    const index = order.indexOf(part);
    const to = direction === "up" ? index - 1 : index + 1;
    if (to < 0 || to >= order.length) return;
    settings.change(withMovedPart(settings.get(), part, order[to], direction === "up"));
    const again = /** @type {HTMLButtonElement | null} */ (
      list.querySelector(`.part-move[data-part="${part}"][data-direction="${direction}"]`)
    );
    const target = again && !again.disabled
      ? again
      : /** @type {HTMLElement | null} */ (list.querySelector(`.part-move[data-part="${part}"]:not([disabled])`));
    target?.focus();
  };
  return button;
}

function renderFormat() {
  if (!settings) return;
  const { dateFormat, enabled } = settings.get();
  formatSelect.value = dateFormat;
  formatSelect.disabled = locked || !enabled.includes("date");
}

function serverTimeZone() {
  const zone = document.querySelector('meta[name="badge:timezone"]')?.getAttribute("content");
  return resolveTimeZone(zone, UTC);
}

function renderPreview() {
  if (!settings) return;
  const current = settings.get();
  preview.textContent = `${buildFilename(previewClip(), current, serverTimeZone())}.mp4`;

  const isDefault =
    settings.isLoaded() &&
    current.order.join() === DEFAULT_ORDER.join() &&
    current.enabled.length === DEFAULT_ORDER.length &&
    current.dateFormat === DEFAULT_SETTINGS.dateFormat;
  resetButton.disabled = locked || !settings.isLoaded() || isDefault;
}

function commit() {
  renderList();
  renderFormat();
  renderPreview();
}

formatSelect.replaceChildren(
  ...Object.entries(DATE_FORMATS).map(([key, format]) => {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = format.label;
    return option;
  }),
);

formatSelect.onchange = () => {
  if (!settings) return;
  const next = withDateFormat(settings.get(), formatSelect.value);
  if (next) settings.change(next);
};
resetButton.onclick = () => {
  if (!settings) return;
  void settings.set({ ...DEFAULT_SETTINGS, order: [...DEFAULT_ORDER], enabled: [...DEFAULT_ORDER] });
};

/** @type {ReturnType<typeof setTimeout> | null} */
let savedTimer = null;
/**
 * Flashes "Saved" beside the drawer's title.
 *
 * A failure is reported by the sync, which is the right place — but while the drawer is open the
 * status line is behind a backdrop, so the confirmation belongs here too. It's a flash rather than a
 * standing line because a note that never goes away stops being a confirmation.
 */
export function markFilenameSaved() {
  savedNote.textContent = "Saved";
  savedNote.classList.add("show");
  if (savedTimer !== null) clearTimeout(savedTimer);
  savedTimer = setTimeout(() => savedNote.classList.remove("show"), 1600);
}

/**
 * The template as a name, for the line under the action bar.
 *
 * Built by the same call the preview uses, so the sentence on the page and the name in the drawer can
 * never disagree — which matters because the sentence is the only place the template is visible once
 * the drawer is closed, and it's the thing a user compares a downloaded file against.
 */
export function templateExample() {
  if (!settings) return "";
  return buildFilename(previewClip(), settings.get(), serverTimeZone());
}

/**
 * Hands the section the settings sync, and paints it for the first time.
 *
 * Called by main.js once the sync exists, and again by it whenever the server's copy changes (boot, a
 * sibling tab, a write the server refused) — the sync calls `onChanged`, which lands here.
 */
/** @param {FilenameSync} sync */
export function initFilenamePanel(sync) {
  settings = sync;
  commit();
}

/**
 * Called by main.js to freeze/unfreeze the whole section while a bulk save runs, so
 * filenames can't change mid-download (which would mix formats within one batch).
 */
/** @param {boolean} value */
export function setFilenameLock(value) {
  if (locked === value) return;
  locked = value;
  list?.classList.toggle("locked", locked);
  if (!settings) return;
  renderList();
  renderFormat();
  renderPreview();
}
