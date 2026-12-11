// Which clips have already been saved, and whether the page should offer them again.
//
// A clip counts as downloaded once a save has written it — recorded as `savedAs` on the card (see
// `markSaved` in ./collection.js). Nothing on the page can re-derive that afterwards: the name the
// file was written under depends on the template the save used, not the one showing now, and a batch
// de-duplicates collisions with `_2` suffixes that only the writer saw. So the fact is stored, and
// this module is the one place that reads it.
//
// "Skip downloaded" is a preference, remembered beside the other page settings. It's on by default:
// re-fetching clips you already have is almost never what a second "Download" press means, and
// someone who wants them back can untick the box. It's a page-side filter only — the server never
// refuses a clip because it was saved before — so unticking always gets a re-download through
// without a second endpoint.

const SKIP_KEY = "badge.skipDownloaded";

/** True once a save has written this clip. `savedAs` is the marker; it's absent until then. */
export const isDownloaded = (clip) => Boolean(clip?.savedAs);

/**
 * The clips a save should take: everything, minus the downloaded ones while the skip is on.
 *
 * `skip` is passed in rather than read here, so a caller that has already read the preference (and
 * is about to use it in several places) reads web storage once, not once per call.
 */
export function downloadable(clips, skip) {
  return skip === false ? clips : clips.filter((clip) => !isDownloaded(clip));
}

/** The remembered preference; absent (or a storage that throws) means on, which is the default. */
export function skipDownloaded(storage = globalThis.localStorage) {
  try {
    // Only an explicit "0" turns it off; a fresh page (null) and a corrupt value both mean on.
    return storage.getItem(SKIP_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setSkipDownloaded(value, storage = globalThis.localStorage) {
  try {
    storage.setItem(SKIP_KEY, value ? "1" : "0");
  } catch {
    // A private-mode throw isn't worth failing the click over — the box just won't remember past
    // this session, and the next load falls back to the default.
  }
}
