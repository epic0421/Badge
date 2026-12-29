// @ts-check

import { queueStore } from "../queue/store.js";
import { scrapeProfile } from "../medal/profile.js";
import { scrapeClip } from "../medal/clip.js";
import { clipPageUrl } from "../medal/clip-url.js";
import { probeSize } from "../cdn/size.js";
import { isUsableVideoUrl } from "../../shared/medal-links.js";
import { clipIdFrom, clipKey, profileNameFrom } from "../../shared/medal-links.js";
import { linkIsChasable } from "../../shared/link-retry.js";

/** @typedef {import("./add-jobs.js").AddJob} AddJob */
/** @typedef {import("./add-jobs.js").ReadRecord} ReadRecord */
/** @typedef {import("./add-jobs.js").SizeTarget} SizeTarget */
/** @typedef {import("./add-jobs.js").AddEvent} AddEvent */

/**
 * The four independent work phases of an add job. The registry owns the job and its guarded write
 * helpers; this module owns only the Medal/CDN work and the phase-specific bookkeeping.
 *
 * @param {{
 *   job: AddJob,
 *   mayWrite: (job: AddJob) => boolean,
 *   insertCards: (job: AddJob, records: ReadRecord[], contributed?: Set<string> | null) => void,
 *   flushClipBuffer: (job: AddJob, force: boolean) => void,
 *   recordUrl: (job: AddJob, link: string, url: string | null, skipped?: boolean, source?: import("../queue/cards.js").Card | null) => void,
 *   pushEvent: (job: AddJob, event: AddEvent) => void,
 * }} context
 */
export function createAddJobPhases({ job, mayWrite, insertCards, flushClipBuffer, recordUrl, pushEvent }) {
  /** Reads one profile, streaming its clips onto the grid as each page arrives. */
  /** @param {string} link */
  async function readProfile(link) {
    const name = profileNameFrom(link) || link;
    /** @type {Set<string>} */
    const contributed = new Set();

    const result = await scrapeProfile(link, {
      signal: job.controller.signal,
      onProgress: (fresh) => {
        if (!mayWrite(job)) return;
        insertCards(job, fresh, contributed);
      },
    });
    if (!mayWrite(job)) return;

    job.read += 1;

    /** @type {string[] | null} */
    let order = null;
    if (Array.isArray(result.clips) && result.clips.length > 1 && contributed.size > 1) {
      const readOrder = result.clips.map((clip) => clipKey(clip.link));
      if (queueStore.reorderSlots(contributed, readOrder)) {
        order = readOrder.filter((key) => contributed.has(key));
        const tail = result.clips.findLast((clip) => contributed.has(clipKey(clip.link)));
        if (tail) job.lastLink = tail.link;
      }
    }

    if (result.error) {
      job.failed += 1;
      pushEvent(job, { link, name, error: result.error });
      return;
    }

    pushEvent(job, {
      link,
      name,
      count: Array.isArray(result.clips) ? result.clips.length : 0,
      note: result.note || undefined,
      ...(order ? { order } : {}),
    });
  }

  /** Scrapes one pasted link and hands the answer to the reorder buffer. */
  /** @param {string} link @param {number} index */
  async function readClip(link, index) {
    const record = await scrapeClip(link, { signal: job.controller.signal });
    if (!mayWrite(job)) return;

    job.read += 1;
    if (record.url) {
      job.clipBuffer.set(index, record);
    } else {
      job.failed += 1;
      job.clipBuffer.set(index, { link, failed: true });
    }
    flushClipBuffer(job, false);
  }

  /** Resolves one clip page, preserving the three distinct URL outcomes. */
  /** @param {import("./add-jobs.js").UrlTarget} target */
  async function resolveUrl(target) {
    const { link, state: known } = target;
    const source = known.source ?? null;
    if (source && !queueStore.hasCard(source)) return;
    if (known.url) {
      recordUrl(job, link, known.url, false, source);
      return;
    }
    if (!linkIsChasable(known)) {
      recordUrl(job, link, null, true, source);
      return;
    }

    const url = await askForUrl(link, job.controller.signal, source);
    recordUrl(job, link, url, false, source);
  }

  /** Asks the CDN for one clip's size and stores the answer. */
  /** @param {SizeTarget} target */
  async function probeOne(target) {
    if (target.source && !queueStore.hasCard(target.source)) return;
    const answer = target.url && isUsableVideoUrl(target.url) ? await probeSize(target.url, job.controller.signal) : null;
    if (!mayWrite(job) || (target.source && !queueStore.hasCard(target.source))) return;

    const settled = answer !== null;
    const update = { link: target.link, size: settled ? answer : 0, probed: settled };
    queueStore.stampSizes([update], target.source ?? null);
    if (!job.discard) pushEvent(job, update);
  }

  return { readProfile, readClip, resolveUrl, probeOne };
}

/** @param {string} link @param {AbortSignal} signal @param {import("../queue/cards.js").Card | null} [source] @returns {Promise<string | null>} */
async function askForUrl(link, signal, source = null) {
  const id = clipIdFrom(link);
  if (!id) return "";
  try {
    return await clipPageUrl(id, { signal, source });
  } catch {
    return null;
  }
}
