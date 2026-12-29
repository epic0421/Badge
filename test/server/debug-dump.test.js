import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PUBLIC_DIR } from "../../src/config.js";
import { saveFailedPage } from "../../src/medal/debug-dump.js";

test("failed page dumps use owner-only permissions, including existing files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "badge-debug-dump-"));
  const directory = path.join(root, "nested");
  try {
    const file = saveFailedPage("<html>secret</html>", directory);
    assert.equal(file, path.join(directory, "last-failed-page.html"));
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // writeFileSync's mode does not repair permissions on an existing file.
    fs.chmodSync(file, 0o644);
    saveFailedPage("<html>new secret</html>", directory);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "<html>new secret</html>");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a dump symlink is refused without touching its target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "badge-debug-symlink-"));
  const directory = path.join(root, "nested");
  const target = path.join(root, "target.txt");
  fs.mkdirSync(directory);
  fs.writeFileSync(target, "safe");
  fs.symlinkSync(target, path.join(directory, "last-failed-page.html"));
  try {
    const result = saveFailedPage("secret", directory);
    assert.match(result, /couldn't be saved/);
    assert.equal(fs.readFileSync(target, "utf8"), "safe");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed page dumps cannot be written inside the app tree", () => {
  const directory = path.join(path.dirname(PUBLIC_DIR), `__test-debug-${process.pid}`);
  try {
    const result = saveFailedPage("secret", directory);
    assert.match(result, /outside the app tree/);
    assert.equal(fs.existsSync(directory), false, "an unsafe dump must not create anything");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a hard-linked dump cannot truncate the other link's target", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "badge-debug-hardlink-"));
  const directory = path.join(root, "nested");
  const target = path.join(root, "target.txt");
  fs.mkdirSync(directory);
  fs.writeFileSync(target, "safe");
  fs.linkSync(target, path.join(directory, "last-failed-page.html"));
  try {
    saveFailedPage("secret", directory);
    assert.equal(fs.readFileSync(target, "utf8"), "safe");
    assert.equal(fs.readFileSync(path.join(directory, "last-failed-page.html"), "utf8"), "secret");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
