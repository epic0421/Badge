import assert from "node:assert/strict";
import test from "node:test";

import { createProbeGate } from "../../public/js/lib/probe-gate.js";

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

test("settles immediately when nothing is open", async () => {
  const gate = createProbeGate();
  assert.equal(gate.pending(), 0);
  await gate.settled();
});

test("stays unsettled until every open probe closes", async () => {
  const gate = createProbeGate();
  gate.open();
  gate.open();

  let settled = false;
  const waiting = gate.settled().then(() => {
    settled = true;
  });

  gate.close();
  await nextTick();
  assert.equal(settled, false, "one probe is still open");
  assert.equal(gate.pending(), 1);

  gate.close();
  await waiting;
  assert.equal(gate.pending(), 0);
});

test("closing with nothing open doesn't go negative", async () => {
  const gate = createProbeGate();
  gate.close();
  gate.close();
  assert.equal(gate.pending(), 0);
  await gate.settled();
});

test("a probe opened after settling is waited on again", async () => {
  const gate = createProbeGate();
  gate.open();
  gate.close();
  await gate.settled();

  gate.open();
  let settled = false;
  const waiting = gate.settled().then(() => {
    settled = true;
  });

  await nextTick();
  assert.equal(settled, false, "the new probe has not answered");

  gate.close();
  await waiting;
});

test("every waiter in an open run resolves together", async () => {
  const gate = createProbeGate();
  gate.open();
  const first = gate.settled();
  gate.open();
  const second = gate.settled();

  gate.close();
  await nextTick();
  let firstDone = false;
  void first.then(() => {
    firstDone = true;
  });
  await nextTick();
  assert.equal(firstDone, false, "still waiting on the second probe");

  gate.close();
  await Promise.all([first, second]);
});
