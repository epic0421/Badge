import { test } from "node:test";
import assert from "node:assert/strict";

import { createEmptyStateRenderer } from "../../public/js/ui/empty-state.js";

function fakeElement() {
  const classes = new Set();
  return {
    hidden: false,
    textContent: "",
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    replaceChildren() {
      this.textContent = "";
    },
    append(...values) {
      this.textContent += values.join("");
    },
  };
}

test("empty-state rendering distinguishes filtered and ordinary empty queues", () => {
  const elements = {
    emptyState: fakeElement(),
    emptyTitle: fakeElement(),
    emptyHint: fakeElement(),
    emptyExamples: fakeElement(),
  };
  const render = createEmptyStateRenderer({ elements, finishedIsVisible: () => false });

  render(0, 2);
  assert.equal(elements.emptyState.hidden, false);
  assert.equal(elements.emptyTitle.textContent, "No clips match");
  assert.equal(elements.emptyHint.textContent, "Clear the filter to see all 2 clips.");
  assert.equal(elements.emptyExamples.hidden, true);
  assert.equal(elements.emptyState.classList.contains("filtered"), true);

  render(2, 2);
  assert.equal(elements.emptyState.hidden, true);
  assert.equal(elements.emptyTitle.textContent, "Your queue is empty");
  assert.equal(elements.emptyExamples.hidden, false);
  assert.equal(elements.emptyState.classList.contains("filtered"), false);
});
