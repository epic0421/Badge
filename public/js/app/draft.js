// @ts-check

import { KEEPALIVE_BODY_BUDGET_BYTES, requestJson } from "../lib/http.js";

/** How long a pause in typing has to be before the text is worth a request. */
const DEBOUNCE_MS = 400;
/**
 * How long after a keystroke this tab still refuses to overwrite the box with the server's text.
 *
 * Long enough to cover the gap between a keystroke and the write it triggers landing — a tab's own
 * write is what announces the change to its siblings, so a sibling that adopts instantly would be
 * reading back a value the server hadn't taken yet and painting it over the user's next character.
 * Short enough that a tab left open while someone else works does eventually catch up.
 */
const TYPING_GRACE_MS = 5_000;
/**
 * The draft's ceiling, in bytes, mirrored from the server's `MAX_DRAFT_BYTES`.
 *
 * Checked here as well as there so a five-megabyte paste doesn't cost an upload to be told no. The
 * server's copy is the authority — this one only exists so the sentence can be said without a round
 * trip, and the two are pinned equal by test/browser/draft.test.js.
 */
export const MAX_DRAFT_BYTES = 1_000_000;

/** UTF-8 length, which is what the cap is in: a CJK paste is three bytes a character on the wire. */
export const utf8Bytes = (/** @type {string} */ text) => new TextEncoder().encode(text).length;

/**
 * The page's half of the draft: when to write, and when to refuse to read.
 *
 * Collaborators come in as arguments so this can be driven from a test with no page:
 *   `box`       — the textarea. Only `value` is touched, never focus or selection.
 *   `announce`  — tell sibling tabs the draft changed (the tab bridge's `announceDraft`)
 *   `onChanged` — called after the box's text has been replaced from the server, so the page can
 *                 re-sync the controls whose state depends on the box being empty
 *   `setStatus` — put a sentence in the status line when the server refuses the text
 */
/**
 * @param {{
 *   box?: HTMLTextAreaElement | null,
 *   announce?: () => void,
 *   onChanged?: () => void,
 *   setStatus?: (message: string) => void,
 *   fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
 *   requestTimeoutMs?: number
 * }} [deps]
 */
export function createDraftSync({ box, announce = () => {}, onChanged = () => {}, setStatus = () => {}, fetchImpl = (url, init) => fetch(url, init), requestTimeoutMs = 0 } = {}) {
  /** The pending debounced write, or null. */
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /**
   * When this tab last saw the user type, from its own clock.
   *
   * `Date.now()` rather than a monotonic reading because the only thing it's compared against is
   * another `Date.now()` taken in this same tab.
   */
  /** @type {number | null} */
  let lastTypedAt = null;
  /**
   * The text this tab last wrote or read from the server.
   *
   * Held so a write can be skipped when nothing has changed — which happens every time a tab is
   * reloaded, since the box comes back from the server already holding exactly what the server has.
   */
  let known = "";
  /** Number of writes on the wire, so overlapping writes cannot make the flag go false early. */
  let inFlight = 0;
  /** Invalidates responses from writes superseded by a newer edit. */
  let writeGeneration = 0;
  /** Serializes PUTs so the server applies edits in the order the user made them. */
  /** @type {Promise<void>} */
  let writeTail = Promise.resolve();

  /**
   * True when the server's text must not be painted into the box.
   *
   * Three cases, and they're different: the user is *in* the box right now (a caret sitting in it, or a
   * selection they're about to replace), the user has typed recently enough that this tab's own write
   * may not have landed yet, and a write is still on the wire. The first is about not yanking the
   * caret; the other two are about not losing a character or an immediate clear to a round trip.
   */
  function isEditing() {
    if (box && document.activeElement === box) return true;
    if (timer !== null || inFlight > 0) return true;
    return lastTypedAt !== null && Date.now() - lastTypedAt < TYPING_GRACE_MS;
  }

  /**
   * Puts `text` in the box if — and only if — the user isn't in the middle of using it.
   *
   * Returns whether the box was changed. This is the whole of the last-write-wins policy as the page
   * sees it: the server's answer always wins *unless* someone is typing here, in which case this tab's
   * next write wins instead, and the other tab finds out when it next looks.
   */
  /** @param {string} text @returns {boolean} */
  function applyDraft(text) {
    if (!box) return false;
    if (isEditing()) return false;
    if (box.value === text) {
      known = text;
      return false;
    }
    box.value = text;
    known = text;
    onChanged();
    return true;
  }

  /** Reads the server's draft and paints it, unless the user is editing. */
  async function adopt() {
    const generation = writeGeneration;
    const answer = await requestJson(fetchImpl, "/draft", undefined, { timeoutMs: requestTimeoutMs });
    // A read that began before a local edit is stale even if the write has already finished.
    if (generation !== writeGeneration || timer !== null || inFlight > 0) return null;
    if (!answer || answer.notFound || typeof answer.value?.text !== "string") return null;
    return applyDraft(answer.value.text) ? answer.value.text : box?.value ?? answer.value.text;
  }

  /**
   * Sends `text` to the server now.
   *
   * Returns whether the server took it, so a caller that has to know (a clear, a boot) can say so. A
   * text over the cap is refused here rather than uploaded to be refused there — the byte count is the
   * same number the server would quote, and the sentence is the same one.
   */
  /** @param {string} text @param {number} [generation] @param {{ keepalive?: boolean }} [options] @returns {Promise<boolean>} */
  async function send(text, generation = ++writeGeneration, { keepalive = false } = {}) {
    const bytes = utf8Bytes(text);
    if (bytes > MAX_DRAFT_BYTES) {
      setStatus(
        `That's too much text to remember (${bytes.toLocaleString("en-US")} bytes, over a limit of ${MAX_DRAFT_BYTES.toLocaleString("en-US")}). Fetch it in smaller batches.`,
      );
      return false;
    }

    inFlight += 1;
    const run = async () => {
      let answer;
      try {
        answer = await requestJson(fetchImpl, "/draft", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          keepalive,
        });
      } finally {
        inFlight -= 1;
      }
      if (generation !== writeGeneration) return false;

      if (!answer) {
        setStatus("Can't reach the server — your links box won't come back after a reload.");
        return false;
      }
      if (answer.notFound) return false;
      if (answer.status >= 400) {
        setStatus(answer.message || "The server wouldn't remember that much text.");
        return false;
      }
      known = text;
      announce();
      return true;
    };
    const result = writeTail.then(run, run);
    writeTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /**
   * Called for every keystroke. Remembers that the user is here, and schedules the write.
   *
   * The typing mark is set *before* the debounce, not when the write fires: what the grace period
   * protects is the window between the keystroke and the server having the text, and a mark set at the
   * end of the debounce would leave the whole of the debounce unprotected.
   */
  function typed() {
    lastTypedAt = Date.now();
    const generation = ++writeGeneration;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!box || box.value === known) return;
      void send(box.value, generation);
    }, DEBOUNCE_MS);
  }

  /**
   * Writes `text` immediately, for a change the user made with a button rather than a keystroke.
   *
   * "Clear text" is the case that matters: a clear that waited on a debounce would leave a window in
   * which a reload refilled the box, and a box the user has just emptied refilling itself reads as the
   * button having failed.
   */
  /** @param {string} text @returns {Promise<boolean>} */
  async function setText(text) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (box) box.value = text;
    return send(text, ++writeGeneration);
  }

  /**
   * The last write this page makes before it's gone.
   *
   * A request started from `pagehide` is only finished by the browser if it's small — the keepalive
   * budget is 64 KiB per origin, and the browser *fails* (not downgrades) a request over it. A draft
   * can be near the cap, so over the budget the flag is left off: a dropped write loses the last few
   * seconds of typing, which beats a request the browser refuses outright.
   */
  async function flushOnLeave() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const text = box?.value ?? "";
    if (text === known && inFlight === 0) return;
    if (utf8Bytes(text) > MAX_DRAFT_BYTES) return;
    await send(text, ++writeGeneration, { keepalive: utf8Bytes(text) <= KEEPALIVE_BODY_BUDGET_BYTES });
  }

  return { adopt, typed, setText, flushOnLeave, applyDraft, isEditing };
}
