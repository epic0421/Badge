import { test } from "node:test";
import assert from "node:assert/strict";

import { JOB_ID, resolveJobParam } from "../../src/http/helpers.js";

function response() {
  return {
    status: 0,
    body: "",
    writeHead(status) {
      this.status = status;
      return this;
    },
    end(body = "") {
      this.body = body;
    },
  };
}

const job = { id: "a".repeat(24) };
const options = {
  find: (id) => (id === job.id ? job : null),
  running: () => job,
  pattern: JOB_ID,
  noun: "fetch",
};

test("an absent job parameter still selects the running job", () => {
  const res = response();
  assert.equal(resolveJobParam(new URL("http://localhost/add"), res, options), job);
  assert.equal(res.status, 0);
});

test("an explicitly empty or malformed job parameter is refused", () => {
  for (const path of ["/add?job=", "/add?job=not-an-id"]) {
    const res = response();
    assert.equal(resolveJobParam(new URL(`http://localhost${path}`), res, options), null);
    assert.equal(res.status, 400, path);
    assert.match(res.body, /doesn't look like a fetch id/);
  }
});

test("a required job parameter cannot be omitted or empty", () => {
  for (const path of ["/add", "/add?job="]) {
    const res = response();
    assert.equal(resolveJobParam(new URL(`http://localhost${path}`), res, { ...options, requireId: true }), null);
    assert.equal(res.status, 400, path);
    assert.match(res.body, /Expected \?job=<fetch id>/);
  }
});
