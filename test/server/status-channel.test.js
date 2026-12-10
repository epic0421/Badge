import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createStatusChannel, MAX_STATUS_CLIENTS } from "../../src/jobs/status.js";

// The rule these pin down is a reach problem: a save started in one tab has to reach the tabs that
// were already open, and the only thing that can tell them is the server. So the channel has to say
// the current state the moment a page connects (a tab that arrives mid-batch mustn't have to wait
// for the next change), say it again on every change, and quietly stop writing to sockets that have
// gone away.
//
// What it deliberately does *not* do is describe the batch, and in particular it never carries the
// job's id. A bare `GET /download` already attaches to whichever save is running, so the page has no
// use for it — and the id is what `DELETE` requires, so publishing it would hand anyone who can
// reach the port the means to stop a save (see docs/security.md). These tests assert the shape so
// the channel can't quietly grow a second copy of the job protocol, or leak the one thing that
// makes a job stoppable.

/** A response stand-in: records what was written, and can be hung up on. */
function fakeResponse() {
  const written = [];
  const response = new EventEmitter();
  response.writableEnded = false;
  response.write = (chunk) => {
    written.push(chunk);
    return true;
  };
  response.end = () => {
    response.writableEnded = true;
  };
  return { response, written, hangUp: () => response.emit("close") };
}

/** The `data:` payloads a client has been sent, oldest first. */
const frames = ({ written }) =>
  written
    .filter((chunk) => chunk.startsWith("data:"))
    .map((chunk) => JSON.parse(chunk.replace(/^data: /, "").trim()));

const channelWith = (hasRunning) => createStatusChannel({ hasRunning });

test("a client is told a save is running the moment it connects", () => {
  const channel = channelWith(() => true);
  const client = fakeResponse();

  channel.subscribe(client.response);

  assert.deepEqual(frames(client), [{ running: true }], "the opening frame is the current state, not silence");
  assert.equal(channel.clientCount(), 1);
});

test("a client connecting while nothing runs is told so", () => {
  const channel = channelWith(() => false);
  const client = fakeResponse();

  channel.subscribe(client.response);

  assert.deepEqual(frames(client), [{ running: false }]);
});

test("the doorbell never carries a job id", () => {
  // The id is what `DELETE /download?job=` requires, so putting it here would let anyone who can
  // reach the port stop a save they have no business stopping.
  const channel = channelWith(() => true);
  const client = fakeResponse();
  channel.subscribe(client.response);
  channel.notify();

  for (const frame of frames(client)) assert.deepEqual(Object.keys(frame), ["running"]);
});

test("every client hears a save open, and hears it close", () => {
  let job = null;
  const channel = channelWith(() => !!job);
  const a = fakeResponse();
  const b = fakeResponse();
  channel.subscribe(a.response);
  channel.subscribe(b.response);

  job = { id: "b".repeat(24) };
  channel.notify();
  job = null;
  channel.notify();

  const expected = [{ running: false }, { running: true }, { running: false }];
  assert.deepEqual(frames(a), expected);
  assert.deepEqual(frames(b), expected, "every page is watching, not just the one that asked");
});

test("a client that hung up is dropped and never written to again", () => {
  let job = null;
  const channel = channelWith(() => !!job);
  const staying = fakeResponse();
  const leaving = fakeResponse();
  channel.subscribe(staying.response);
  channel.subscribe(leaving.response);

  leaving.hangUp();
  assert.equal(channel.clientCount(), 1, "a closed socket must not stay in the set");

  job = {};
  channel.notify();

  assert.equal(frames(leaving).length, 1, "only the opening frame, sent before it went away");
  assert.equal(frames(staying).length, 2);
});

test("a response that has already ended is skipped rather than written to", () => {
  const channel = channelWith(() => true);
  const client = fakeResponse();
  channel.subscribe(client.response);

  client.response.end();
  channel.notify();

  assert.equal(frames(client).length, 1, "the notify after the response ended wrote nothing");
});

test("notifying with nobody listening is free", () => {
  let notified = 0;
  const channel = createStatusChannel({
    hasRunning: () => {
      notified += 1;
      return false;
    },
  });

  channel.notify();
  assert.equal(notified, 0, "the running job isn't even looked up with no clients");
});

test("the client limit is a number the route can compare against", () => {
  assert.equal(typeof MAX_STATUS_CLIENTS, "number");
  assert.ok(MAX_STATUS_CLIENTS > 0);
});
