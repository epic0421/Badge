import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { startServer } from "../helpers/server.mjs";

const clip = {
  link: "https://medal.tv/clips/1aaaaaaaaaaaaa0",
  url: "https://cdn.medal.tv/mediac/1aaaaaaaaaaaaa0.mp4?auth=exp=9999999999~hmac=abc",
  title: "Isolation test",
  game: "FakeGame",
  username: "exampleuser",
  date: "2026-01-01T00:00:00.000Z",
  thumbnail: "",
  size: 16,
  probed: true,
};

test("the browser test server writes downloads only to its temporary output directory", async () => {
  const server = await startServer({ clips: 1 });
  try {
    const queued = await fetch(`${server.origin}/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "add", clips: [clip] }),
    });
    assert.equal(queued.status, 200);

    const started = await fetch(`${server.origin}/download`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([clip.link]),
    });
    assert.equal(started.status, 202);
    const { job } = await started.json();

    let status;
    for (let i = 0; i < 300; i += 1) {
      status = await (await fetch(`${server.origin}/download?job=${job}`)).json();
      if (!status.running) break;
      await sleep(50);
    }
    assert.ok(status, "the download job returned a snapshot");
    assert.equal(status.running, false);
    assert.equal(status.done, 1);
    assert.equal(status.failed, 0);

    const files = fs.readdirSync(server.outputDir, { recursive: true });
    assert.ok(files.some((file) => file.endsWith(".mp4")), "the downloaded MP4 must be under the test output directory");
  } finally {
    server.stop();
  }
});
