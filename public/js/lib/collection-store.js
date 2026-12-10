// The one thing a refresh used to throw away: the clips on the page.
//
// A save and a profile read both run on the server's clock, so a reload re-attaches to them
// (see `resumeRunningJobs` in main.js). The collection was the exception — it lived only in
// `state.clips`, so refreshing mid-save left the progress bar attached to a batch whose clips
// nobody could see any more, and the counts on screen had nothing to point at.
//
// So the collection is written when a save starts and read back on the next load, and only for
// as long as that save is in flight. Two choices worth their reasons:
//
//   sessionStorage, not localStorage — "a save is running" is a fact about the server, but the
//   collection belongs to one tab. Shared storage would let any tab resurrect another tab's grid,
//   and that tab's "Clear collection" would then empty the grid the first tab is watching.
//   Session storage is also what the profile-read claim uses for the same "which tab is this?"
//   question (see ./scrape-ownership.js).
//
//   only while a save runs — outside a save there's no job to come back to, so a grid that
//   outlived its tab would be a stale one, and the rule for restoring it ("is anything running?")
//   has no way to tell a two-minute-old collection from a week-old one.
//
// Because of that last rule, `clear()` is only ever called where the page has been *told* the batch
// is over: the boot probe in `resumeSave` (the server says nothing is running), `followSave` when the
// save it started never attached, and "Clear collection". It is deliberately never called while the
// page is unloading. Unloading kills the download's stream, and a page that treats that as the batch
// ending deletes the snapshot a few milliseconds before the incoming load reads it — which is the
// whole feature, lost.
//
// The clip records themselves are the ones Medal gave us, and every field the page renders from
// them is already treated as untrusted: titles go through `textContent`, thumbnails through
// `thumbnailUrl`, links through `medalPageUrl`. So a hand-edited value in storage can't get
// anywhere, and the only thing worth checking here is that it's still a list of objects.

const KEY = "medal.collection";

/**
 * Fields that describe work in progress rather than the clip, dropped on the way out.
 *
 * `sizeQueued` is the important one: it's how a clip says "a probe is already coming for me", and
 * carrying it into a new page means no probe is ever coming and no size ever arrives.
 * `linkWaiting` is dropped so a restored card says "getting link…" — which is true again the moment
 * the new page starts its own pass — instead of "no link yet" about a pass that no longer exists.
 */
const TRANSIENT = ["sizeQueued", "linkWaiting"];

export function createCollectionStore(storage) {
  return {
    /** Remembers `clips` until the next `clear()`. Storage can throw (private mode, quota). */
    save(clips) {
      try {
        storage.setItem(KEY, JSON.stringify(clips.map(stripTransient)));
      } catch {}
    },

    /** The remembered clips, or [] when there's nothing usable stored. */
    load() {
      let text;
      try {
        text = storage.getItem(KEY);
      } catch {
        return [];
      }
      if (!text) return [];

      try {
        const parsed = JSON.parse(text);
        return Array.isArray(parsed) ? parsed.filter((clip) => clip && typeof clip === "object") : [];
      } catch {
        return [];
      }
    },

    clear() {
      try {
        storage.removeItem(KEY);
      } catch {}
    },
  };
}

function stripTransient(clip) {
  const copy = { ...clip };
  for (const field of TRANSIENT) delete copy[field];
  return copy;
}
