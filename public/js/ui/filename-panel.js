// The "Advanced" panel: drag tiles to reorder a saved file's name, click one to include/exclude it,
// and pick a date format.

import {
  PARTS,
  DATE_FORMATS,
  DEFAULT_ORDER,
  DEFAULT_DATE_FORMAT,
  getOrder,
  isEnabled,
  enabledCount,
  getDateFormat,
  movePart,
  isBeforeMidpoint,
  togglePart,
  setDateFormat,
  resetParts,
  makeFilename,
} from "../lib/filename.js";

const panel = document.getElementById("filename-panel");
const toggleButton = document.getElementById("filename-toggle");
const OPEN_KEY = "medal.advancedOpen";
const list = document.getElementById("filename-list");
const preview = document.getElementById("filename-preview");
const resetButton = document.getElementById("filename-reset");
const formatSelect = document.getElementById("filename-date-format");

// Locked while a bulk save runs, so names can't change mid-download.
let locked = false;

// The preview uses the time the page loaded, so it looks like a real clip but stays put.
// The inline boot script in index.html seeds this exact instant so its pre-paint preview
// matches ours byte-for-byte (otherwise the time can tick over and the text flickers).
const PAGE_LOAD_DATE = window.__medalPageLoad || new Date().toISOString();
const sampleClip = () => ({
  game: "Minecraft",
  username: "username",
  title: "Best clip title ever",
  date: PAGE_LOAD_DATE,
});

function renderList() {
  list.replaceChildren(...getOrder().map((part) => {
    const on = isEnabled(part);

    const tile = document.createElement("div");
    tile.className = "part" + (on ? "" : " off");
    tile.draggable = !locked;
    tile.tabIndex = locked ? -1 : 0;
    tile.dataset.part = part;
    tile.setAttribute("role", "switch");
    tile.setAttribute("aria-checked", String(on));
    tile.setAttribute("aria-label", `${PARTS[part].label} ${on ? "included" : "excluded"}`);

    const grip = document.createElement("span");
    grip.className = "part-grip";
    grip.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = "part-label";
    label.textContent = PARTS[part].label;

    tile.append(grip, label);
    addHandlers(tile, part);
    return tile;
  }));
}

function renderFormat() {
  formatSelect.value = getDateFormat();
  // The date format only matters while the date part is in the name, so freeze the dropdown
  // when the date is excluded — otherwise it looks live but changing it does nothing.
  formatSelect.disabled = locked || !isEnabled("date");
}

function renderPreview() {
  preview.textContent = `${makeFilename(sampleClip())}.mp4`;
  const isDefault =
    JSON.stringify(getOrder()) === JSON.stringify(DEFAULT_ORDER) &&
    enabledCount() === Object.keys(PARTS).length &&
    getDateFormat() === DEFAULT_DATE_FORMAT;
  resetButton.disabled = locked || isDefault;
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
    if (!togglePart(part)) {
      tile.classList.remove("nope");
      void tile.offsetWidth; // restart the shake
      tile.classList.add("nope");
      return;
    }
    commit();
  });

  tile.addEventListener("keydown", (event) => {
    if (locked) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      tile.click();
      return;
    }
    const order = getOrder();
    const index = order.indexOf(part);
    let to = -1;
    if (event.key === "ArrowLeft") to = index - 1;
    else if (event.key === "ArrowRight") to = index + 1;
    else return;

    event.preventDefault();
    if (to < 0 || to >= order.length) return;
    movePart(part, order[to], to < index);
    commit();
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
    movePart(dragging, part, isBeforeMidpoint(event, tile));
    commit();
  });
}

function clearDropMarkers() {
  for (const el of list.children) el.classList.remove("drop-before", "drop-after");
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
  setDateFormat(formatSelect.value);
  commit();
};
resetButton.onclick = () => {
  resetParts();
  commit();
};

// Called by main.js to freeze/unfreeze the whole panel while a bulk save runs, so
// filenames can't change mid-download (which would mix formats within one batch).
export function setFilenameLock(value) {
  if (locked === value) return;
  locked = value;
  panel.classList.toggle("locked", locked);
  renderList();
  renderFormat();
  renderPreview();
}

renderList();
renderFormat();
renderPreview();
