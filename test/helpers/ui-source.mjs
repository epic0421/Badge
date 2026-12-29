import fs from "node:fs";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";

const UI_MODULES = [
  "render.js",
  "state-filters.js",
  "empty-state.js",
  "dom.js",
  "status-indicators.js",
  "row-rendering.js",
  "queue-rendering.js",
  "completed-downloads.js",
  "pagination.js",
];

/** Read the renderer and its focused modules for source-level regression checks. */
export function readRendererSource() {
  return UI_MODULES.map((name) => fs.readFileSync(path.join(PUBLIC_DIR, "js", "ui", name), "utf8")).join("\n");
}
