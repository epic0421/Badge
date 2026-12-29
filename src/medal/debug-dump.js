// @ts-check

import fs from "node:fs";
import path from "node:path";
import { DEBUG_DIR, PUBLIC_DIR } from "../config.js";
import { writeAtomicOwnerOnly } from "../utils/owner-only-file.js";

const APP_ROOT = path.dirname(PUBLIC_DIR);

/** @param {string} root @param {string} target */
function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Write a failed Medal page outside the application tree with owner-only permissions.
 *
 * The real path is checked after resolving symlinks so a debug directory cannot redirect a dump into
 * a statically served directory. The output is written to a new owner-only temporary file and renamed
 * into place; a pre-existing symlink is refused, and renaming avoids truncating hard-linked targets.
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
    try {
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error("refusing to replace a symlink");
    } catch (/** @type {any} */ error) {
      if (error?.code !== "ENOENT") throw error;
    }
    // Renaming a new inode over an existing dump also makes hard links harmless: the other link
    // keeps its old contents instead of being truncated through the dump's directory entry.
    writeAtomicOwnerOnly(file, html);
    return file;
  } catch (error) {
    return `couldn't be saved (${error instanceof Error ? error.message : String(error)})`;
  }
}
