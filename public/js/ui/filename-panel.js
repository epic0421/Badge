// @ts-check
// The drawer's file-name section: which parts a saved file's name is built from, in what order, and
// what the date looks like.
//
// This section renders and edits the settings the *server* holds (see ../../../src/settings/
// filename-settings.js and ../app/filename-settings.js). It holds no settings of its own: every row,
// the dropdown and the preview are drawn from `settings.get()`, and every edit goes through
// `settings.change()` — which is what makes a failed write able to put the section back.
//
// The name itself is built by shared/filename.js, the same module the batch uses, so the preview is
// the name rather than an approximation of it.
//
// The parts are rows with a tick box and two move buttons rather than draggable tiles, because a tile
// you drag is the one control a keyboard and a thumb are both bad at; and the whole thing lives in a
// dialog that's closed until you ask for it, because a template is set once and forgotten.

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
import { localTimeZone } from "../../../shared/timezone.js";
import { sampleClip } from "../../../shared/boot-state.js";
// Relative, not the "@shared/" import-map specifier, for the same reason as ../app/filename-settings.js:
// this module is loaded directly by `node --test`, which has no import map. Both spellings resolve to
// /shared/<name>.js in the browser and to shared/<name>.js on disk.

// `getElementById` answers `HTMLElement | null` and knows nothing about the markup, so each element is
// cast to the tag index.html actually uses for that id — `select` needs `value`, `button` needs
// `disabled`, and neither is on `HTMLElement`. The null is dropped as well, which is the assumption the
// module already made: these five ids are in index.html, the only page that loads this file, and the
// `node --test` that imports it mounts the ones its tests drive.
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

// Locked while a bulk save runs.
let locked = false;

// The clip the preview is built from lives in shared/boot-state.js, so the server can paint the
// "Files are named like …" sentence with the same name this drawer previews. Its date is the moment
// the page was served, not the moment it's asked for — see `loadInstant` below.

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
    // A page served without a boot state ships the meta empty; a malformed value should not poison
    // the preview. Either way the caller falls back to the clock.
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
  // `order` is `readonly string[]` in the shared settings type, because the server stores JSON; the
  // five values in it are the five keys of `PARTS`, and this is where that's pinned.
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
        // Null means "that was the last one on": a name with no parts in it isn't a name, so the box
        // goes back where it was rather than showing a state the server would refuse to store.
        if (!next) {
          checkbox.checked = true;
          return;
        }
        sync.change(next);
        // `change` repaints from the settings it just took, and the repaint throws every row away, so
        // the box that was pressed is gone and focus has fallen back to the body. A mouse user doesn't
        // notice; a keyboard user finds their next Space scrolling the page. Found by id rather than
        // kept on the node, because the node no longer exists.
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
    // The repaint rebuilds the rows, so focus has to be found again by what the button *is* rather
    // than left on the node that was just thrown away. A template-literal selector gets no element
    // type out of `querySelector`, so the tag is named here.
    const again = /** @type {HTMLButtonElement | null} */ (
      list.querySelector(`.part-move[data-part="${part}"][data-direction="${direction}"]`)
    );
    // A part moved to the top has its "up" arrow rebuilt disabled (and to the bottom, its "down"),
    // and `focus()` on a disabled control is a no-op that leaves focus on `<body>` — from there the
    // drawer's focus trap throws the next Tab out of the list entirely. The other arrow on the same
    // row is always usable: a part sitting at one end can always move away from it.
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
  // The date format only matters while the date part is in the name, so freeze the dropdown
  // when the date is excluded — otherwise it looks live but changing it does nothing.
  formatSelect.disabled = locked || !enabled.includes("date");
}

function renderPreview() {
  if (!settings) return;
  const current = settings.get();
  // The zone the server will name files in — ours, since the batch carries it in `x-badge-tz`. Same
  // module and same zone as the writer, which is the whole reason the preview can be trusted.
  preview.textContent = `${buildFilename(previewClip(), current, localTimeZone())}.mp4`;

  // Reset is dead weight when the section is already showing the defaults — and before the first read
  // lands, because "is this mine or the server's?" isn't a question this tab can answer yet.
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

// Fill the date-format dropdown once from the available formats, so the options are the module's
// rather than a second copy of them in the markup.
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
  // Immediate rather than debounced — see `set` in ../app/filename-settings.js.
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
  return buildFilename(previewClip(), settings.get(), localTimeZone());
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
  // Before the sync arrives there's nothing to draw, and the markup is already the defaults.
  if (!settings) return;
  renderList();
  renderFormat();
  renderPreview();
}
