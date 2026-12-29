// @ts-check

import fs from "node:fs";
import path from "node:path";
import { DEBUG_DIR, PUBLIC_DIR } from "../config.js";

const APP_ROOT = path.dirname(PUBLIC_DIR);

/** @param {string} root @param {string} target */
function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Write without following a pre-existing symlink, and keep the descriptor owner-only. */
/** @param {string} file @param {string} html */
function writeOwnerOnly(file, html) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
  const descriptor = fs.openSync(file, flags, 0o600);
  try {
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, html, { encoding: "utf8" });
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Write a failed Medal page outside the application tree with owner-only permissions.
 *
 * The real path is checked after resolving symlinks so a debug directory cannot redirect a dump into
 * a statically served directory. The output descriptor is opened without following symlinks and is
 * chmodded, so an existing dump cannot redirect the write or retain broad permissions.
 *
 * @param {string} html
 * @param {string} [directory=DEBUG_DIR]
 * @returns {string} the path written, or a description of why it wasn't
 */
export function saveFailedPage(html, directory = DEBUG_DIR) {
  const requested = path.resolve(directory);
  if (isInside(APP_ROOT, requested)) {
    return "couldn't be saved (DEBUG_DIR must be outside the app tree)";
  }

  try {
    fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
    const realDirectory = fs.realpathSync(requested);
    const realRoot = fs.realpathSync(APP_ROOT);
    if (isInside(realRoot, realDirectory)) {
      return "couldn't be saved (DEBUG_DIR must be outside the app tree)";
    }

    const file = path.join(realDirectory, "last-failed-page.html");
    writeOwnerOnly(file, html);
    return file;
  } catch (error) {
    return `couldn't be saved (${error instanceof Error ? error.message : String(error)})`;
  }
}
