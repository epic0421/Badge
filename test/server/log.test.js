import { test } from "node:test";
import assert from "node:assert/strict";

import { createLogger, isEnabled, logLevel, redactUrl, setLevel } from "../../src/log.js";

/**
 * Captures what the logger writes.
 *
 * The tests are about the *shape* of a line — one readable line with timestamp, level, scope,
 * message, and comma-separated details — because `docker logs` is grepped by a person, and a
 * multi-line or unquoted value breaks that.
 */
function capture() {
  const lines = { out: [], err: [] };
  const originals = { log: console.log, error: console.error };
  console.log = (text) => lines.out.push(text);
  console.error = (text) => lines.err.push(text);
  return {
    lines,
    all: () => [...lines.err, ...lines.out],
    restore: () => {
      console.log = originals.log;
      console.error = originals.error;
    },
  };
}

/** Runs a body with the level forced, then puts the process back the way it was. */
function atLevel(level, body) {
  const previous = logLevel();
  setLevel(level);
  try {
    return body();
  } finally {
    setLevel(previous);
  }
}

test("a record is one readable line with timestamp, level, scope, message, and details", () => {
  const cap = capture();
  try {
    atLevel("info", () => createLogger("http").info("hello", { port: 21475 }));
  } finally {
    cap.restore();
  }

  assert.equal(cap.lines.out.length, 1);
  const [line] = cap.lines.out;
  assert.doesNotMatch(line, /\n/);
  assert.match(
    line,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}  INFO  \[http\] hello — port: 21475$/,
    `unexpected line: ${line}`,
  );
});

test("field labels are human readable", () => {
  const cap = capture();
  try {
    atLevel("info", () => createLogger("app").info("details", {
      pid: 123,
      allowed_hosts: "localhost",
      url: "https://medal.tv/clips/1",
    }));
  } finally {
    cap.restore();
  }
  const [line] = cap.lines.out;
  assert.match(line, / — PID: 123, allowed hosts: localhost, URL: https:\/\/medal.tv\/clips\/1$/);
});

test("errors and warnings go to stderr, info and debug to stdout", () => {
  const cap = capture();
  try {
    atLevel("debug", () => {
      const log = createLogger("app");
      log.error("e");
      log.warn("w");
      log.info("i");
      log.debug("d");
    });
  } finally {
    cap.restore();
  }

  // The timestamp, level, scope, and message occupy the first four whitespace-separated fields.
  const messageOf = (line) => line.split(/\s+/)[3];
  assert.deepEqual(cap.lines.err.map(messageOf), ["e", "w"]);
  assert.deepEqual(cap.lines.out.map(messageOf), ["i", "d"]);
});

test("a level filters out everything quieter than it", () => {
  const cap = capture();
  try {
    atLevel("warn", () => {
      const log = createLogger("app");
      log.error("kept");
      log.warn("kept");
      log.info("dropped");
      log.debug("dropped");
    });
  } finally {
    cap.restore();
  }

  assert.equal(cap.all().length, 2);
  assert.ok(cap.all().every((line) => line.includes("kept")));
});

test("a value with spaces or an equals sign is quoted so the line still splits", () => {
  const cap = capture();
  try {
    atLevel("info", () =>
      createLogger("app").info("msg", { file: "My clip.mp4", reason: "not in ALLOWED_HOSTS" }),
    );
  } finally {
    cap.restore();
  }

  const [line] = cap.lines.out;
  assert.match(line, / — file: "My clip\.mp4", reason: "not in ALLOWED_HOSTS"$/);
});

test("a value JSON can't serialise is logged, not thrown", () => {
  // `formatField`'s job is to make any value safe for a line, and `JSON.stringify` — the catch-all it
  // ends with — throws on a BigInt and on a circular object. A field the caller can't stringify must
  // still produce a line: a log statement is never allowed to be what takes a request down.
  const cap = capture();
  const circular = { name: "loop" };
  circular.self = circular;
  try {
    atLevel("info", () => createLogger("app").info("msg", { big: 10n, loop: circular }));
  } finally {
    cap.restore();
  }

  assert.equal(cap.lines.out.length, 1, "both fields logged on one line, nothing thrown");
  const [line] = cap.lines.out;
  assert.doesNotMatch(line, /\n/);
  assert.match(line, / — big: 10, loop: "\[object Object\]"$/, "a BigInt keeps its digits, a cycle degrades");
});

test("a stack never becomes a second line", () => {
  const cap = capture();
  try {
    atLevel("info", () => createLogger("app").error("failed", { error: new Error("boom") }));
    // The caller that pre-flattens with `error.stack` is the case that used to emit a paragraph.
    atLevel("info", () => createLogger("app").error("failed", { error: new Error("boom").stack }));
  } finally {
    cap.restore();
  }

  assert.equal(cap.lines.err.length, 2);
  for (const line of cap.lines.err) {
    assert.doesNotMatch(line, /\n/);
    assert.match(line, /failed/);
  }
  // At info an Error object is flattened to its message; the stack only appears at debug.
  assert.match(cap.lines.err[0], /error: boom$/);
  assert.doesNotMatch(cap.lines.err[0], /error stack:/);
});

test("debug adds the stack alongside the message", () => {
  const cap = capture();
  try {
    atLevel("debug", () => createLogger("app").error("failed", { error: new Error("boom") }));
  } finally {
    cap.restore();
  }

  assert.equal(cap.lines.err.length, 1);
  assert.match(cap.lines.err[0], /error: boom, error stack: "Error: boom/);
});

test("setLevel rejects an unknown name and keeps the current one", () => {
  const before = logLevel();
  assert.equal(setLevel("nope"), false);
  assert.equal(logLevel(), before);
  assert.equal(setLevel("DEBUG"), true);
  assert.equal(isEnabled("debug"), true);
  setLevel(before);
});

test("a signed CDN url loses its query but keeps the part that identifies the clip", () => {
  assert.equal(
    redactUrl("https://cdn.medal.tv/mediac/1234.mp4?auth=exp%3D1~hmac%3Ddeadbeef"),
    "https://cdn.medal.tv/mediac/1234.mp4?<1 param redacted>",
  );
  assert.equal(redactUrl("https://cdn.medal.tv/a.mp4?x=1&y=2"), "https://cdn.medal.tv/a.mp4?<2 params redacted>");
  // A fragment is never sent to a server, so there's nothing to report and it's dropped rather
  // than counted as a param called "top".
  assert.equal(redactUrl("https://medal.tv/clips/1#top"), "https://medal.tv/clips/1");
  // A url with nothing to hide is returned untouched.
  assert.equal(redactUrl("https://medal.tv/clips/1"), "https://medal.tv/clips/1");
});

test("redactUrl tolerates a missing url", () => {
  // `?url=` absent arrives as null, and a logging helper must not be the thing that throws.
  assert.equal(redactUrl(null), "");
  assert.equal(redactUrl(undefined), "");
  assert.equal(redactUrl(""), "");
});

test("URL fields never log query strings or credentials", () => {
  const cap = capture();
  try {
    atLevel("info", () => createLogger("app").info("msg", {
      link: "https://medal.tv/clips/1?auth=secret",
      url: "https://cdn.medal.tv/a.mp4?auth=secret",
    }));
    const line = cap.all().join("\n");
    assert.doesNotMatch(line, /secret/);
    assert.equal(line.match(/<1 param redacted>/g)?.length, 2);
  } finally {
    cap.restore();
  }
});
