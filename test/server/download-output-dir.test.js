import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

// What happens when a batch can't make its dated output folder.
//
// It used to fall back to writing into OUTPUT_DIR itself. That fallback could never rescue
// anything — the same permissions that block the `mkdir` block the flat write too — but it did
// manage to hide the failure, and `fs.rename` overwrites without complaint, so a batch that landed
// there quietly replaced the previous batch's identically-named clips. A batch that can't file
// itself now fails loudly instead, and names the reason.
//
// OUTPUT_DIR is pointed *through* a regular file, so no subfolder can be made inside it and `mkdir`
// fails with ENOTDIR for any user. A read-only folder would exercise the same path, but root
// ignores permissions, so that version would pass or fail depending on who ran the suite.

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-baddir-"));
const BLOCKER = path.join(ROOT, "not-a-folder");
fs.writeFileSync(BLOCKER, "a file where a folder needs to be");
process.env.OUTPUT_DIR = path.join(BLOCKER, "downloads");

const { handleDownload } = await import("../../src/routes/download.js");

const clipUrl = "https://cdn.medal.tv/mediac/aaa.mp4?auth=exp=1~hmac=abc";
const clip = (over = {}) => ({ url: clipUrl, name: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });

async function startServer() {
  const server = http.createServer((request, response) => {
    handleDownload(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500).end(String(error));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    post: (payload) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/download" }, (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ statusCode: response.statusCode, text }));
        });
        req.on("error", reject);
        req.setHeader("content-type", "application/json");
        req.end(JSON.stringify(payload));
      }),
  };
}

const events = (text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

test("a batch whose output folder can't be made fails the batch and says why", async () => {
  const server = await startServer();
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  try {
    const result = await server.post([clip({ name: "one" }), clip({ name: "two" })]);
    assert.equal(result.statusCode, 200, "the stream opens normally; the failure is reported inside it");

    const lines = events(result.text);
    const summary = lines.at(-1);
    assert.equal(summary.status, "batch");
    assert.equal(summary.ok, 0);
    assert.equal(summary.failed, 2, "no clip was saved, so none of them succeeded");
    assert.equal(summary.cancelled, false);
    assert.match(String(summary.error), /Could not create the output folder/, "the summary must name the reason");
    assert.ok(
      lines.every((line) => line.status === "snapshot" || line.status === "batch"),
      "a batch that never ran must not pretend to have started a clip",
    );
  } finally {
    globalThis.fetch = original;
    await server.close();
  }
});
