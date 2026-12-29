import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CARD_BYTES,
  MAX_FAILURE_CHARS,
  MAX_TITLE_CHARS,
  MAX_URL_CHARS,
  sanitizeCard,
} from "../../src/queue/cards.js";
import { MAX_CARDS } from "../../src/queue/store.js";

// The cap on cards and the cap on bytes are read by the same two routes, and they used to be two
// numbers picked separately. A card from a real profile measured 761 bytes, so a full 5 000-card
// queue was 3.81 MB — within 5% of the flat 4 MB the routes allowed. One more field's worth of
// title text and the server was refusing a queue it had just promised it could hold, and the
// page threw the answer away. These tests keep the pair honest.

/** A card as a page would send it, with `title` as the only variable part. */
const cardWith = (title) =>
  sanitizeCard({
    title,
    game: "Counter-Strike 2",
    username: "someplayer",
    thumbnail: "https://medalsvideoscdn.com/upload-video/og/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d.jpg",
    link: "https://medal.tv/games/fps/clips/AbCdEfGhIjKlMnOp",
    url: "https://cdn.medal.tv/mediac/1234567890/AbCdEfGhIjKlMnOp.mp4?auth_key=1735689600-0-0-0123456789abcdef0123456789abcdef-0-0-0",
    date: "2024-05-01T14:05:33.000Z",
    size: 12_345_678,
    selected: true,
    probed: true,
    linkFailed: false,
    // The widest real state a card can be in: saved *and* carrying a failure mark from an earlier
    // batch, since a clip that failed then succeeded keeps both histories on one tile.
    savedAs: "x".repeat(255),
    savedAt: "2024-05-01T14:05:33.000Z",
    failed: true,
    failedAt: "2024-05-01T14:05:33.000Z",
    failedMessage: "y".repeat(MAX_FAILURE_CHARS),
  });

const wireBytes = (card) => Buffer.byteLength(JSON.stringify(card));

test("a card at every field cap fits the per-card budget", () => {
  // CJK rather than ASCII on purpose: three bytes a character is the widest real encoding, and a
  // 500-character CJK title is the largest field a genuine clip can carry.
  const widest = cardWith("\u4e2d".repeat(MAX_TITLE_CHARS));
  assert.ok(wireBytes(widest) <= MAX_CARD_BYTES, `${wireBytes(widest)} bytes exceeds the ${MAX_CARD_BYTES} budget`);
});

test("JSON escaping cannot push a sanitized card over the wire budget", () => {
  const escaped = cardWith("\u0001".repeat(MAX_TITLE_CHARS));
  assert.ok(escaped, "ordinary essential fields should survive optional metadata trimming");
  assert.ok(wireBytes(escaped) <= MAX_CARD_BYTES, `${wireBytes(escaped)} bytes exceeds the budget`);
  assert.ok(MAX_CARDS * wireBytes(escaped) <= MAX_CARDS * MAX_CARD_BYTES);
});

test("the per-card budget is not so loose that it swallows the field caps", () => {
  // A budget far above what the fields can produce would let a scripted client grow a queue
  // past the point the routes were sized for. Two field caps' worth of slack is the most that's
  // still honest about what a card is.
  const fieldTotal = (MAX_TITLE_CHARS * 2 + MAX_URL_CHARS * 3 + 200) * 3;
  assert.ok(MAX_CARD_BYTES < fieldTotal, `${MAX_CARD_BYTES} is looser than the fields allow (${fieldTotal})`);
});

test("a full queue of the widest cards fits the body the routes allow", () => {
  // The assertion that used to be false. This is the exact arithmetic the routes do.
  const widest = cardWith("\u4e2d".repeat(MAX_TITLE_CHARS));
  assert.ok(MAX_CARDS * wireBytes(widest) <= MAX_CARDS * MAX_CARD_BYTES);
});

test("a date longer than a date is dropped rather than stored", () => {
  // The one field whose length nothing else bounded: without a cap here, `MAX_CARD_BYTES` would be a
  // number the routes trusted but nothing enforced.
  const bloated = sanitizeCard({ link: "https://medal.tv/c/1", date: "2".repeat(100_000) });
  assert.equal(bloated.date, null);
  assert.ok(Buffer.byteLength(JSON.stringify(bloated)) < MAX_CARD_BYTES);
});

test("an unsuitable video url is cleared instead of stored as usable", () => {
  const offHost = sanitizeCard({ link: "https://medal.tv/clips/abc", url: "https://evil.example/a.mp4" });
  assert.equal(offHost.url, "");

  const standIn = sanitizeCard({
    link: "https://medal.tv/clips/abc",
    url: "https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4",
  });
  assert.equal(standIn.url, "");
});

test("an off-host page link is rejected", () => {
  const card = sanitizeCard({
    link: "https://evil.example/clips/abc",
    url: "https://cdn.medal.tv/a.mp4",
  });
  assert.equal(card, null);
});

test("a normal date still round-trips", () => {
  assert.equal(sanitizeCard({ link: "https://medal.tv/c/1", date: "2024-05-01T14:05:33.000Z" }).date, "2024-05-01T14:05:33.000Z");
  assert.equal(sanitizeCard({ link: "https://medal.tv/c/1", date: 1_714_572_333 }).date, 1_714_572_333);
});
