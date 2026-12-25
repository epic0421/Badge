// @ts-check

import fs from "node:fs";
import { DATA_DIR, OUTPUT_DIR } from "./config.js";

/**
 * One sentence per folder that isn't ready, empty when both are.
 *
 * The folders come from the configuration, which is read once when `config.js` is imported — so this
 * is a thin wrapper over `folderWarnings`, which takes the paths outright. That split is what lets
 * the checks be tested against a file where a folder should be, rather than only against whatever the
 * environment happened to hold when the module first loaded.
 */
export function preflightWarnings() {
  return folderWarnings([
    ["download folder", OUTPUT_DIR],
    ["state folder", DATA_DIR],
  ]);
}

/**
 * The same answer for a caller-supplied list of `[label, path]` pairs.
 *
 * @param {Array<[string, string]>} folders
 * @returns {string[]}
 */
export function folderWarnings(folders) {
  const warnings = [];
  for (const [label, dir] of folders) {
    const problem = inspectDir(dir);
    if (problem) warnings.push(`${label} ${dir} ${problem}`);
  }
  return warnings;
}

/**
 * What's wrong with `dir`, or null when it's a folder this process can write into.
 *
 * `access` with `W_OK` is the check, not a write test: creating and deleting a probe file in the
 * user's clip folder to find out whether it's writable is a side effect nobody asked for, and `access`
 * answers the same question.
 *
 * @param {string} dir
 * @returns {string|null}
 */
function inspectDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (/** @type {any} */ error) {
    if (error?.code !== "EEXIST") return `could not be created (${error?.code || error?.message || error})`;
  }

  try {
    if (!fs.statSync(dir).isDirectory()) return "is a file, not a folder — remove it or point OUTPUT_DIR somewhere else";
  } catch (/** @type {any} */ error) {
    return `could not be read (${error?.code || error?.message || error})`;
  }

  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    return `is not writable by this process (uid ${process.getuid?.() ?? "?"}) — give the folder to that user, or set PUID/PGID to yours and rebuild`;
  }
  return null;
}
