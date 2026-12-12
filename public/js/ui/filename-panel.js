// The "Advanced" panel: drag tiles to reorder a saved file's name, click one to include/exclude it,
// and pick a date format.
//
// The panel renders and edits the settings the *server* holds (see ../../../src/settings/
// filename-settings.js and ../app/filename-settings.js). It holds no settings of its own: every tile,
// the dropdown and the preview are drawn from `settings.get()`, and every edit goes through
// `settings.change()` — which is what makes a failed write able to put the panel back.
//
// The name itself is built by shared/filename.js, the same module the batch uses, so the preview is
// the name rather than an approximation of it.

import {
  DATE_FORMATS,
  DEFAULT_ORDER,
  DEFAULT_SETTINGS,
  PARTS,
  buildFilename,
  withDateFormat,
  withMovedPart,
  withToggledPart,
} from "@shared/filename.js";
import { localTimeZone } from "@shared/timezone.js";

const panel = document.getElementById("filename-panel");
const toggleButton = document.getElementById("filename-toggle");
const OPEN_KEY = "medal.advancedOpen";
const list = document.getElementById("filename-list");
const preview = document.getElementById("filename-preview");
const resetButton = document.getElementById("filename-reset");
const formatSelect = document.getElementById("filename-date-format");

/**
 * The settings, as the server holds them. Owned by ../app/filename-settings.js; this module only
 * draws them and asks for changes. Wired in by `initFilenamePanel`, because the sync needs the page's
 * status line and tab bridge, which this module has no business reaching for.
 */
let settings = null;

// Locked while a bulk save runs, so names can't change mid-download.
let locked = false;

/**
 * The preview is built from a clip that never changes, so it looks like a real clip but stays put
 * rather than ticking. Its date is fixed too: a preview that moved with the clock would look like a
 * name the server might produce without being one it would.
 */
const SAMPLE_CLIP = {
  game: "Minecraft",
  username: "username",
  title: "Best clip title ever",
  date: "2026-01-17T14:05:33",
};

function renderList() {
  const { order, enabled } = settings.get();
  const on = new Set(enabled);

  list.replaceChildren(
    ...order.map((part) => {
      const included = on.has(part);

      const tile = document.createElement("div");
      tile.className = "part" + (included ? "" : " off");
      tile.draggable = !locked;
      tile.tabIndex = locked ? -1 : 0;
      tile.dataset.part = part;
      tile.setAttribute("role", "switch");
      tile.setAttribute("aria-checked", String(included));
      tile.setAttribute("aria-label", `${PARTS[part].label} ${included ? "included" : "excluded"}`);

      const grip = document.createElement("span");
      grip.className = "part-grip";
      grip.setAttribute("aria-hidden", "true");

      const label = document.createElement("span");
      label.className = "part-label";
      label.textContent = PARTS[part].label;

      tile.append(grip, label);
      addHandlers(tile, part);
      return tile;
    }),
  );
}

function renderFormat() {
  const { dateFormat, enabled } = settings.get();
  formatSelect.value = dateFormat;
  // The date format only matters while the date part is in the name, so freeze the dropdown
  // when the date is excluded — otherwise it looks live but changing it does nothing.
  formatSelect.disabled = locked || !enabled.includes("date");
}

function renderPreview() {
  const current = settings.get();
  // The zone the server will name files in — ours, since the batch carries it in `x-badge-tz`. Same
  // module and same zone as the writer, which is the whole reason the preview can be trusted.
  preview.textContent = `${buildFilename(SAMPLE_CLIP, current, localTimeZone())}.mp4`;

  // Reset is dead weight when the panel is already showing the defaults — and before the first read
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

// Click toggles include/exclude; a real drag reorders instead (a drag never fires a click).
function addHandlers(tile, part) {
  tile.addEventListener("click", () => {
    if (locked) return;
    const next = withToggledPart(settings.get(), part);
    if (!next) {
      tile.classList.remove("nope");
      void tile.offsetWidth; // restart the shake
      tile.classList.add("nope");
      return;
    }
    settings.change(next);
  });

  tile.addEventListener("keydown", (event) => {
    if (locked) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      tile.click();
      return;
    }
    const { order } = settings.get();
    const index = order.indexOf(part);
    let to = -1;
    if (event.key === "ArrowLeft") to = index - 1;
    else if (event.key === "ArrowRight") to = index + 1;
    else return;

    event.preventDefault();
    if (to < 0 || to >= order.length) return;
    settings.change(withMovedPart(settings.get(), part, order[to], to < index));
    list.querySelector(`[data-part="${part}"]`)?.focus();
  });

  tile.addEventListener("dragstart", () => {
    if (locked) return;
    dragging = part;
    tile.classList.add("dragging");
  });
  tile.addEventListener("dragend", () => {
    dragging = null;
    tile.classList.remove("dragging");
    clearDropMarkers();
  });
  tile.addEventListener("dragover", (event) => {
    if (locked) return;
    event.preventDefault();
    if (!dragging || dragging === part) return;
    const before = isBeforeMidpoint(event, tile);
    clearDropMarkers();
    tile.classList.add(before ? "drop-before" : "drop-after");
  });
  tile.addEventListener("dragleave", () => tile.classList.remove("drop-before", "drop-after"));
  tile.addEventListener("drop", (event) => {
    event.preventDefault();
    if (locked || !dragging || dragging === part) return;
    settings.change(withMovedPart(settings.get(), dragging, part, isBeforeMidpoint(event, tile)));
  });
}

function clearDropMarkers() {
  for (const el of list.children) el.classList.remove("drop-before", "drop-after");
}

// Tiles sit in a row, so "before" means dropping on the left half of the target. Measured from the
// tile's own box rather than `offsetX`, which is relative to whatever the cursor is over — the grip
// or the label inside the tile — so half the tile reported the wrong side.
function isBeforeMidpoint(event, tile) {
  return event.clientX - tile.getBoundingClientRect().left < tile.offsetWidth / 2;
}

let dragging = null;

// Fill the date-format dropdown once from the available formats.
formatSelect.replaceChildren(
  ...Object.entries(DATE_FORMATS).map(([key, format]) => {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = format.label;
    return option;
  }),
);

// The panel's open/closed state is restored in `<head>`, before this markup exists, so the button can
// be born `aria-expanded="false"` over a panel that's already expanded. The class is the fact and the
// attribute is a report of it, so the report is corrected as soon as the button can be reached.
function syncToggleAria() {
  toggleButton.setAttribute("aria-expanded", String(document.documentElement.classList.contains("advanced-open")));
}
syncToggleAria();

toggleButton.onclick = () => {
  const open = !document.documentElement.classList.contains("advanced-open");
  document.documentElement.classList.toggle("advanced-open", open);
  toggleButton.setAttribute("aria-expanded", String(open));
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // Best-effort; the in-memory state still applies this session.
  }
};
formatSelect.onchange = () => {
  const next = withDateFormat(settings.get(), formatSelect.value);
  if (next) settings.change(next);
};
resetButton.onclick = () => {
  // Straight away rather than on the debounce: a reset that waited would leave a window in which a
  // reload — or a second tab — still found the old template, and a panel that had just been reset
  // refilling itself reads as the button having failed.
  void settings.set({ ...DEFAULT_SETTINGS, order: [...DEFAULT_ORDER], enabled: [...DEFAULT_ORDER] });
};

/**
 * Hands the panel the settings sync, and paints it for the first time.
 *
 * Called by main.js once the sync exists, and again by it whenever the server's copy changes (boot, a
 * sibling tab, a write the server refused) — the sync calls `onChanged`, which lands here.
 */
export function initFilenamePanel(sync) {
  settings = sync;
  commit();
}

/**
 * Called by main.js to freeze/unfreeze the whole panel while a bulk save runs, so
 * filenames can't change mid-download (which would mix formats within one batch).
 */
export function setFilenameLock(value) {
  if (locked === value) return;
  locked = value;
  panel.classList.toggle("locked", locked);
  // Before the sync arrives there's nothing to draw, and the markup is already the defaults.
  if (!settings) return;
  renderList();
  renderFormat();
  renderPreview();
}
