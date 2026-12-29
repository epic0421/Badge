import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const APP_DIR = new URL("../../", import.meta.url).pathname;

test("a folder failure after cancellation preserves the cancelled outcome", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-cancel-output-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-cancel-output-data-"));
  const script = `
    import fs from "node:fs";
    import assert from "node:assert/strict";
    const outDir = process.env.OUTPUT_DIR;
    const { queueStore } = await import("./src/queue/store.js");
    const { startJob, cancelJob, snapshotPayload } = await import("./src/jobs/download-jobs.js");
    const originalMkdir = fs.promises.mkdir;
    let rejectBatch;
    let markMkdir;
    const mkdirCalled = new Promise((resolve) => {
      markMkdir = resolve;
    });
    fs.promises.mkdir = async (target, options) => {
      if (target === outDir) return originalMkdir(target, options);
      markMkdir();
      return new Promise((resolve, reject) => {
        rejectBatch = () => reject(Object.assign(new Error("folder creation failed"), { code: "EACCES" }));
      });
    };
    const clip = {
      link: "https://medal.tv/clips/abc",
      url: "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=1~hmac=abc",
      title: "clip",
      size: 0,
    };
    queueStore.addClips([clip]);
    const [batchCard] = queueStore.downloadCards([clip.link]).cards;
    const started = startJob([batchCard], null);
    assert.equal(started.ok, true);
    const { job } = started;
    await mkdirCalled;
    assert.equal(typeof rejectBatch, "function", "the batch output mkdir should be pending");
    assert.equal(cancelJob(job), true);
    rejectBatch();
    await job.settled;
    const snapshot = snapshotPayload(job);
    assert.equal(snapshot.cancelled, true);
    assert.equal(snapshot.running, false);
    assert.equal(snapshot.failed, 0, "cancelled work is not relabelled as failed clips");
    assert.match(snapshot.error, /Could not create the output folder/);
    assert.equal(queueStore.get()[0].failed, false, "the accepted cancellation leaves the card retryable");
  `;
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: APP_DIR,
      env: { ...process.env, OUTPUT_DIR: outDir, DATA_DIR: dataDir, NODE_OPTIONS: "" },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message || "child process failed");
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
