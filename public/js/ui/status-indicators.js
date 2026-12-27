// @ts-check

import { MAX_CARDS } from "@shared/queue-limit.js";

/**
 * Turns a server failure message into one plain sentence.
 *
 * The patterns match what the CDN or the fetch actually throws (see the `throw new Error` sites in
 * src/cdn/stream.js and src/jobs/download-jobs.js); anything unrecognised passes through untouched,
 * because the raw message is usually the thing worth reading.
 */
const FAILURE_COPY = [
  { test: /404|not found|expired|signature|no longer on/i, text: "Link expired. Retry later." },
  { test: /403|401|unauthor|forbidden|login|auth/i, text: "Needs a Medal login." },
  { test: /stall|timeout|timed out|network|socket|ECONN|fetch failed|aborted/i, text: "Network timeout. Retry." },
  { test: /no video link|couldn.t find a video/i, text: "Medal wouldn't give a video link. Retry later." },
  { test: /removed|deleted|private/i, text: "Clip removed by its owner. Retrying will not help." },
  { test: /output folder|EACCES|EPERM|ENOENT|mkdir/i, text: "The downloads folder couldn't be written to." },
  { test: /bytes for this clip|byte range|honouring Range|ignored the Range/i, text: "The download stopped part way through. Retry." },
];

/** @param {unknown} message */
export function failureSentence(message) {
  const text = String(message ?? "").trim();
  if (!text) return "";
  for (const { test, text: copy } of FAILURE_COPY) if (test.test(text)) return copy;
  return text;
}

/**
 * Owns the status line, problem banner, and progress indicator.
 *
 * @param {{
 *   statusText: HTMLParagraphElement,
 *   errorBanner: HTMLDivElement,
 *   errorBannerText: HTMLParagraphElement,
 *   errorBannerDismiss: HTMLButtonElement,
 *   progressBar: HTMLDivElement,
 *   progressCaption: HTMLParagraphElement,
 *   progressFill: HTMLDivElement,
 *   progressPercent: HTMLSpanElement,
 * }} elements
 */
export function createStatusIndicators(elements) {
  /** @param {string | null | undefined} message */
  function setStatus(message) {
    elements.statusText.textContent = message ?? "";
  }

  /**
   * What the line currently says.
   *
   * The line is shared — a job's progress, a one-off result, and a standing hint about the selection
   * all write it — so a writer that wants to *withdraw* its own sentence has to be able to tell whether
   * the line is still its own. Only the exact string counts: anything else is somebody else's message
   * and none of this writer's business.
   */
  const getStatus = () => elements.statusText.textContent ?? "";

  /** @type {Map<string, string>} */
  const problems = new Map();
  let dismissed = false;

  /**
   * @param {string} key
   * @param {string} message
   */
  function reportProblem(key, message) {
    if (problems.get(key) === message) return;
    problems.set(key, message);
    dismissed = false;
    paintProblems();
  }

  /** @param {string} key */
  function resolveProblem(key) {
    if (!problems.delete(key)) return;
    paintProblems();
  }

  function paintProblems() {
    const first = problems.values().next().value;
    if (!first || dismissed) {
      elements.errorBanner.hidden = true;
      elements.errorBannerText.textContent = "";
      return;
    }
    elements.errorBannerText.textContent = first;
    elements.errorBanner.hidden = false;
  }

  elements.errorBannerDismiss.onclick = () => {
    dismissed = true;
    paintProblems();
  };

  /**
   * Shows or hides the line saying the queue hit its ceiling.
   *
   * `dropped` is how many clips the server refused to keep; anything falsy resolves it. It lives in the
   * banner rather than the status line because "you lost clips" must not vanish because a size probe
   * finished. `updateSummary` resolves it on every pass once the grid is back under the cap.
   */
  /** @param {number} dropped */
  function setCapNotice(dropped) {
    if (!dropped) {
      resolveProblem("cap");
      return;
    }
    reportProblem(
      "cap",
      `Your queue is over ${MAX_CARDS.toLocaleString("en-US")} clips — the newest ${dropped.toLocaleString("en-US")} weren't saved. Remove some to make room.`,
    );
  }

  /**
   * Shows the progress bar, and says what it's measuring.
   *
   * `fraction` is 0..1 for a determinate bar, the string "indeterminate" for a bar that slides on its
   * own (a phase with no known total), or null to hide it.
   *
   * `caption` is the sentence the bar belongs to — "Reading @exampleuser… 312 clips so far", "Looking up
   * links 40 of 210". It has its own line because the status line above is a running commentary that a
   * finished size probe or a filter hint overwrites, which would leave a percentage with nothing to
   * explain it. Only whoever holds the bar writes it.
   */
  /**
   * @param {number | "indeterminate" | null} fraction
   * @param {string} [caption]
   */
  function setProgress(fraction, caption = "") {
    if (fraction === null) {
      elements.progressBar.hidden = true;
      elements.progressCaption.textContent = "";
      elements.progressFill.classList.remove("progress-fill--indeterminate");
      elements.progressFill.style.width = "0%";
      elements.progressFill.setAttribute("aria-valuenow", "0");
      elements.progressPercent.textContent = "";
      return;
    }

    elements.progressBar.hidden = false;
    elements.progressCaption.textContent = caption ?? "";
    if (fraction === "indeterminate") {
      elements.progressFill.classList.add("progress-fill--indeterminate");
      elements.progressFill.style.width = "";
      elements.progressFill.setAttribute("aria-valuenow", "0");
      elements.progressPercent.textContent = "";
      return;
    }
    const percent = Math.round(Math.min(Math.max(fraction, 0), 1) * 100);
    elements.progressFill.classList.remove("progress-fill--indeterminate");
    elements.progressFill.style.width = `${(Math.min(Math.max(fraction, 0), 1) * 100).toFixed(2)}%`;
    elements.progressFill.setAttribute("aria-valuenow", String(percent));
    elements.progressPercent.textContent = `${percent}%`;
  }

  return { setStatus, getStatus, reportProblem, resolveProblem, setCapNotice, setProgress };
}
