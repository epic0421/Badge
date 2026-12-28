import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../.github/scripts/prune-versions.sh", import.meta.url));
const versions = `2026-01-03T00:00:00Z id3 latest,abc1234
2026-01-03T00:00:01Z id3b abc1234-amd64
2026-01-03T00:00:02Z id3c abc1234-arm64
2026-01-02T00:00:00Z id2 latest,abc1233
2026-01-02T00:00:01Z id2b abc1233-amd64
2026-01-02T00:00:02Z id2c abc1233-arm64
2026-01-01T00:00:00Z id1 latest,abc1232
2026-01-01T00:00:01Z id1b abc1232-amd64
2026-01-01T00:00:02Z id1c abc1232-arm64
2025-01-01T00:00:00Z release v1.0.0
`;

function runPrune(keep, dryRun = false, versionList = versions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-prune-test-"));
  try {
    const gh = path.join(dir, "gh");
    fs.writeFileSync(gh, `#!/usr/bin/env bash
if [[ "$*" == *"-X DELETE"* ]]; then
  printf '%s\\n' "$*" >> "$GH_STUB_DIR/deletes"
else
  cat "$GH_STUB_DIR/versions"
fi
`);
    fs.chmodSync(gh, 0o755);
    fs.writeFileSync(path.join(dir, "versions"), versionList);
    const result = spawnSync("bash", [script], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        GH_STUB_DIR: dir,
        OWNER: "test",
        PKG: "badge",
        KEEP: keep,
        GAP: "60",
        DRY_RUN: dryRun ? "1" : "0",
      },
      encoding: "utf8",
    });
    const deleteLog = path.join(dir, "deletes");
    return {
      result,
      deleted: fs.existsSync(deleteLog) ? fs.readFileSync(deleteLog, "utf8") : "",
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("prune rejects an invalid KEEP before calling gh", () => {
  for (const keep of ["0", "abc", ""]) {
    const { result, deleted } = runPrune(keep);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /KEEP must be an integer of at least 1/);
    assert.equal(deleted, "", "an invalid value must not delete anything");
  }
});

test("dry run previews pruning without calling the delete endpoint", () => {
  const { result, deleted } = runPrune("1", true);
  assert.equal(result.status, 0);
  assert.equal(deleted, "");
  assert.match(result.stdout, /would delete id1/);
  assert.doesNotMatch(result.stdout, /would delete release/);
  assert.match(result.stdout, /dry run: 6 versions would be deleted/);
});

test("a real run keeps the newest rolling push and every release", () => {
  const { result, deleted } = runPrune("1");
  assert.equal(result.status, 0);
  const ids = deleted.trim().split("\n").filter(Boolean).map((line) => line.split("/").at(-1)).sort();
  assert.deepEqual(ids, ["id1", "id1b", "id1c", "id2", "id2b", "id2c"].sort());
  assert.ok(!deleted.includes("release"), "a release push is retained");
});

test("an empty package version list is a successful no-op", () => {
  const { result, deleted } = runPrune("1", false, "");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(deleted, "");
  assert.match(result.stdout, /versions: 0, rolling pushes: 0/);
  assert.match(result.stdout, /deleted 0 versions/);
});
