// @ts-check

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Write a small state file without ever following a pre-existing symlink. The temporary file is
 * created exclusively with owner-only permissions, then renamed over the destination. A symlink or
 * hard-link planted at the temporary name therefore cannot redirect the write.
 *
 * @param {string} file
 * @param {string} body
 */
export function writeAtomicOwnerOnly(file, body) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let descriptor;
  let created = false;
  try {
    descriptor = fs.openSync(temporary, flags, 0o600);
    created = true;
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, body, { encoding: "utf8" });
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
      }
    }
    if (created) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
      }
    }
    throw error;
  }
}
