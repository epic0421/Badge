// @ts-check
// The page's half of "Fetch clips": ask, draw, stop.
//
// The fetch itself is the server's. One job takes the links the user pasted and does all four kinds of
// work — reading a profile's pages, scraping the clips it yields, buying the disguised ones a clip page
// each, and asking the CDN what each file weighs — and it writes every answer into the *server's* grid
// the moment it pays for it (see ../../../src/jobs/add-jobs.js).
//
// So this module is a viewer, and a thin one. It sends the links, applies the job's own answers to its
// own copy of the grid, keeps one status line and one progress bar honest, and hands the controls back
// when the job ends. It never sends clips back to the server: the job has already stored them.
//
// What is still genuinely the page's:
//   * placement. The job echoes the cards it inserted, in the order it inserted them, and the page lays
//     them into its own list by the same rule (shared/grid-insert.js) so the tiles don't jump.
//   * the controls. `fetching` and `addRunning` go to the shared store and the page decides what they
//     mean for its buttons, so no step here has to know what a button is.
//   * saying no. A "Clear queue" from any tab means the snapshots still on their way describe clips the
//     user just deleted — `queueDropped` is what refuses to draw them.
//
// There is no job ownership here. One fetch runs at a time and any tab may stop it, which is what lets
// the page forget the question "is this job mine to cancel?" entirely.

import { state } from "./state.js";
import { parseLinks } from "../lib/links.js";
// Relative, not the "@shared/" import-map specifier: this module is loaded directly by `node --test`.
import { clipKey } from "../../../shared/medal-links.js";
import { insertAt, reorderSlots } from "../../../shared/grid-insert.js";
import { MAX_LINKS_PER_JOB, MAX_JOB_MS } from "../../../shared/link-walk-limits.js";
import { MAX_CARDS } from "../../../shared/queue-limit.js";
import { isWritingPhase } from "../../../shared/boot-state.js";
import { clipFromCard } from "./download.js";
import { startAdd, watchRunningAdd } from "./add.js";

// The phases in which the job is still putting clips on the grid, as opposed to filling in facts about
// clips that are already there. It's the difference the controls care about: while cards are arriving, a
// Download press would take a queue that isn't finished being written and a paste would be aimed at the
// same half-written grid. While only sizes are outstanding, neither is true. The shared helper answers
// it so the server's first-paint locks (src/http/boot-state.js) and this can't disagree.

const READING = "Reading Medal links";
const RESOLVING = "Looking up clip links";
const SIZING = "Checking file sizes";

/**
 * The fetch side of the page: what "Fetch clips" starts, and what has to stop when the page goes away or
 * the queue is cleared.
 *
 *   `store`     — the page's shared flags (see ../lib/store.js). This flow writes `fetching` (the job is
 *                 putting cards on the grid) and `addRunning` (there's a fetch to stop), and reads
 *                 `saving` to know whether a save has taken the grid and the bar.
 *   `ui`        — the page's render controls (see ../ui/render.js). One object because they're one
 *                 module's exports and always travel together.
 *   `linksBox`  — the textarea the links are pasted into
 *
 * `store` is required rather than defaulted: the flags are the interface between the flows and the page,
 * so a flow that can't publish them isn't wired up, not running quietly.
 */
/**
 * The render controls this flow drives. Declared here rather than read off `ui/render.js` because
 * that module is one closure and exports nothing until it's split; this is the honest shape of the
 * dependency — the controls a fetch touches, and nothing else.
 *
 * @typedef {{
 *   setStatus?: (message: string) => void,
 *   getStatus?: () => string,
 *   setProgress?: (fraction: number | null | "indeterminate", caption?: string) => void,
 *   setClipSize?: (clip: import("./state.js").Clip, bytes: number, settled?: boolean) => void,
 *   setClipUrl?: (clip: import("./state.js").Clip, url: string, at?: string) => void,
 *   render?: () => void,
 *   resetPage?: () => void,
 *   revealGrid?: () => void,
 *   onAddAnswer?: (ready: { status: string }) => void,
 * }} FetchUi
 */

/** The handle `startAdd` and `watchRunningAdd` both return. */
/** @typedef {ReturnType<typeof startAdd>} AddHandle */

/** One line of the job's event log, as it arrives off the wire. */
/** @typedef {Record<string, any>} AddEvent */

/**
 * What one profile read reported, held until the fetch ends so the closing sentence can say it all at
 * once. `kind` is which of the three answers it was, and only the fields that sentence needs are kept.
 *
 * @typedef {{ kind: "count", name: string, count: number, note: string }
 *   | { kind: "empty", name: string }
 *   | { kind: "error", name: string, error: string }} ProfileNote
 */

/**
 * `store` is required rather than defaulted: the flags are the interface between the flows and the
 * page, so a flow that can't publish them isn't running quietly, it isn't wired up. The two it writes
 * and the one it reads are named, which is what lets the compiler object when a flow reaches for a
 * flag it doesn't own.
 *
 * @param {{
 *   store: import("../lib/store.js").Store<{ fetching: boolean, saving: boolean, addRunning: boolean }>,
 *   ui?: FetchUi,
 *   linksBox?: HTMLTextAreaElement | null,
 * }} deps
 */
export function createFetchFlow({ store, ui = {}, linksBox }) {
  // Defaults keep a flow built with no page (a test) callable.
  const {
    setStatus = () => {},
    getStatus = () => "",
    setProgress = () => {},
    setClipSize = () => {},
    setClipUrl = () => {},
    render = () => {},
    resetPage = () => {},
    revealGrid = () => {},
    onAddAnswer = () => {},
  } = ui;

  const saveOwnsGrid = () => store.get("saving");

  // ---- The page's flags ----
  //
  // Both are recomputed from the handle below rather than tracked alongside it, because a flag that has
  // to be remembered at every mutation is a flag that eventually gets forgotten at one.
  function publishFlags() {
    store.set({
      // Cards are still arriving. This is the flag that locks the bar and the add side, and it waits on
      // `addLive` rather than the handle alone because a boot-time resume installs a handle in order to
      // *ask* whether a fetch is running, and the ordinary answer is "no".
      fetching: fetchInFlight || (!!addHandle && addLive && isWritingPhase(phase)),
      // There is a fetch this page can stop. Deliberately wider than `fetching`: the bar's Cancel has to
      // stay live through the sizing tail too, or the one control the user has for a job that runs on
      // the server's clock disappears while the job is still going.
      //
      // `fetchInFlight` covers the other end: between the click and the server's answer there is
      // genuinely a fetch to stop (./add.js remembers a cancel pressed in that gap), but a Cancel the
      // page hasn't drawn yet is a Cancel that can't be pressed. A *resume* doesn't set it, which is
      // what keeps this from showing a Cancel for a job that turns out not to exist.
      addRunning: fetchInFlight || (!!addHandle && addLive),
    });
  }

  // ---- The fetch this page is following ----

  /** The fetch this page is following, or null when nothing is. */
  /** @type {AddHandle | null} */
  let addHandle = null;
  /**
   * Counts the fetches this page has followed, so only the newest one may report.
   *
   * A handle comparison isn't enough: a fetch the server refused outright never gets a handle worth
   * holding, and two clicks that join the same job hold two handles over one job.
   */
  let followTurn = 0;
  /** Whether the server has confirmed the fetch behind `addHandle`. See `publishFlags`. */
  let addLive = false;
  /** The job's own phase, straight from its snapshot: "reading" | "resolving" | "sizing" | "done". */
  let phase = "";
  /**
   * True from the Fetch click until the server has answered it.
   *
   * The handle exists the instant the click happens, but `addLive` can only be true once the POST has
   * come back — and a page that unlocked itself in that gap let "Clear queue" through over a fetch that
   * had already been asked for.
   */
  let fetchInFlight = false;
  /**
   * True from the moment the queue this page was drawing is emptied until it starts or joins a fetch
   * afresh.
   *
   * A snapshot that was already on its way when the clear happened still arrives, and it carries the
   * clips the user just deleted. The handle alone can't refuse it, because what to do with a job is only
   * decided once `ready` has answered — a step *after* an answer that already landed.
   */
  let queueDropped = false;
  /**
   * The clip key of the last card the job placed — the cursor the next handful goes behind.
   *
   * It mirrors the job's own `lastLink`, and it's what keeps a long paste in paste order: the job
   * inserts its cards in runs as the scrapes come back, each run behind the last card of the run before
   * it, and a page that added every run at the top instead would show the paste in reverse. A key rather
   * than a link because that's what `insertAt` matches on, at both ends.
   */
  let cursor = "";
  /** What the profile reads have reported, held until the fetch ends and can say it all at once. */
  /** @type {ProfileNote[]} */
  let profileNotes = [];
  /**
   * The live progress line this flow last wrote, or "" when it isn't holding the line.
   *
   * Every snapshot redraws the sentence, and a fetch the page reports replaces it with a closing one.
   * A sweep reports nothing at its end — by design, since the user never asked to fetch anything — so
   * without remembering the sentence here, the last live line is simply what's left on the page after
   * the job is over: a standing claim that Medal's pages are still arriving, forever.
   */
  let liveLine = "";

  // ---- Drawing the job's answers ----

  /**
   * The clip this answer is for, or null when the page isn't showing it.
   *
   * A clip's link is the one thing about it that never changes, but the page may have cleared or adopted
   * a different grid since the answer was asked for. A clip that isn't here any more is skipped rather
   * than resurrected.
   */
  /** @param {string} link @returns {import("./state.js").Clip | null} */
  function clipForLink(link) {
    const key = clipKey(link);
    if (!key) return null;
    return state.clips.find((clip) => clipKey(clip.link) === key) ?? null;
  }

  /**
   * Applies the answers this page hasn't been given yet.
   *
   * The job sends only what has happened since this page last asked, and a page that reloaded sends no
   * cursor and is handed the whole log — so one code path draws a live fetch and rebuilds one this page
   * walked into. Either way the page must conclude nothing about what it *wasn't* sent, which is why the
   * status line is built from the job's own counters rather than a tally kept here.
   */
  /** @param {Record<string, any>} snapshot */
  function applyEvents(snapshot) {
    /** @type {AddEvent[]} */
    const events = Array.isArray(snapshot.events) ? snapshot.events : [];
    if (!events.length) return;

    const known = new Set(state.clips.map((clip) => clipKey(clip.link)));
    // The cards this snapshot has placed but not yet drawn. A whole run goes into the page's list in one
    // `insertAt` behind the card the run started after, which is exactly what inserting them one at a
    // time would produce — and turns a thousand cards into one copy of the list rather than a thousand.
    /** @type {import("./state.js").Clip[]} */
    let pending = [];
    // Where the run currently being collected goes behind: the cursor as it was when the run started,
    // not as it is now. The server inserts a batch behind the last card of the batch before it and only
    // then moves its own cursor, so anchoring on the newest card would put the run behind itself.
    let anchor = cursor;
    let painted = false;

    const flush = () => {
      if (!pending.length) return;
      state.clips = insertAt(state.clips, (/** @type {import("./state.js").Clip} */ clip) => clipKey(clip.link), pending, {
        at: "start",
        after: anchor,
      });
      pending = [];
      painted = true;
    };

    for (const event of events) {
      if (!event || typeof event.link !== "string") continue;

      // A card the job put on the grid. The job's own grid is already written; this is the page's copy,
      // placed by the same rule so the two agree without a re-read.
      if (event.clip) {
        const key = clipKey(event.link);
        // Every card in the event log is one the job actually inserted — a clip it already held is
        // reported as a `duplicate` instead — so each of these moves the cursor, even one this page is
        // already drawing. A card with no clip id gives an empty cursor: "no anchor, use `at`".
        if (!pending.length) anchor = cursor;
        cursor = key;
        if (!key || known.has(key)) continue;
        known.add(key);
        const clip = clipFromCard(event.clip);
        clip.selected = clip.selected !== false;
        pending.push(clip);
        continue;
      }

      // Everything below answers about a card that has to be on the page to be answered about.
      flush();

      // A profile read's order. A big profile is read from both ends, so its pages land out of order;
      // the finished read reports the sorted one, and both ends lay the same keys over the same slots
      // with the same shared rule.
      if (Array.isArray(event.order)) {
        const moved = reorderSlots(state.clips, (clip) => clipKey(clip.link), new Set(event.order), event.order);
        if (moved.moved) {
          state.clips = moved.list;
          painted = true;
        }
        // The job moved its own cursor down to the bottom of the run it just laid out, so the page has
        // to as well — otherwise the next batch anchors inside this profile's block here while the
        // server puts it below the block, and the tiles jump on the next re-read.
        const present = new Set(state.clips.map((clip) => clipKey(clip.link)));
        const tail = event.order.filter((/** @type {string} */ key) => present.has(key)).at(-1);
        if (tail) cursor = tail;
        // Not a `continue`: an order only ever rides on a profile's finished event, which is also the
        // event carrying that profile's count. Stopping here would lay the tiles and lose the sentence.
      }

      // A profile read finishing, or failing. Nothing to draw — it's a sentence for the end of the fetch.
      if (typeof event.count === "number" || typeof event.error === "string") {
        const name = event.name || "that profile";
        if (typeof event.error === "string") profileNotes.push({ kind: "error", name, error: event.error });
        else if (!event.count) profileNotes.push({ kind: "empty", name });
        else profileNotes.push({ kind: "count", name, count: event.count, note: event.note || "" });
        continue;
      }

      // A size. `probed: false` means the CDN never stated one, which is not the same as a stated zero:
      // the clip stays "still counting" so a later pass is asked again.
      if (typeof event.size === "number") {
        const clip = clipForLink(event.link);
        if (clip) setClipSize(clip, event.size, event.probed !== false);
        continue;
      }

      // A link answer. Three of them, and collapsing them is the bug this guards against:
      //   a url — the card's link goes quiet and the clip becomes worth sizing.
      //   ""    — Medal was asked and refused. The card says so and names the time.
      //   null  — nobody answered (the server was unreachable, or the fetch was cancelled mid-clip).
      //           That says nothing about the clip, so it stays savable and stays chaseable.
      // `{ failed: true }` and `{ duplicate: true }` name clips that aren't on the grid, so there's
      // nothing to draw; the job's own counters carry them into the closing sentence.
      if ("url" in event) {
        if (event.url === null || event.skipped) continue;
        const clip = clipForLink(event.link);
        if (!clip) continue;
        setClipUrl(clip, event.url, event.at);
        // A clip Medal refused has no url to size, so its size is closed out too — otherwise the summary
        // keeps its "still counting" plus across every reload. The job stamps the same thing in its own
        // grid, so the page's copy and the server's agree without a re-read.
        if (!event.url) setClipSize(clip, 0);
      }
    }

    flush();
    if (painted) render();
  }

  /**
   * The bar, with the one rule that matters: a 0% determinate bar is an empty track that reads as
   * "gone", so the sliding style stays until the first answer actually lands.
   */
  /** @param {number} fraction @param {string} [text] */
  const linkProgress = (fraction, text) => setProgress(fraction === 0 ? "indeterminate" : fraction, text);

  /**
   * Writes one of this flow's live progress lines, remembering it so `withdrawLiveLine` can take it
   * back once the job is over.
   */
  /** @param {string} line */
  const paintLine = (line) => {
    liveLine = line;
    setStatus(line);
  };

  /**
   * Takes back the live progress line, but only while the page is still showing it.
   *
   * The line is shared with a batch's counts, one-off results, and the selection's standing hints, so a
   * sentence that has been spoken over is that message's to keep rather than this one's to clear.
   */
  function withdrawLiveLine() {
    const line = liveLine;
    liveLine = "";
    if (line && getStatus() === line) setStatus("");
  }

  /**
   * One line and one bar, from the job's own snapshot.
   *
   * The bar runs for the whole fetch rather than one phase of it, because a fetch that stops showing
   * progress reads as a fetch that has stalled. While the profile pages are arriving there is nothing to
   * measure against — Medal's feed has no length — so the bar slides under a live count; once the job is
   * buying links or sizes it knows both numbers, and the bar fills against them.
   */
  /** @param {Record<string, any>} snapshot */
  function paintProgress(snapshot) {
    if (saveOwnsGrid() || snapshot.running === false) return;

    if (phase === "resolving" || phase === "sizing") {
      const label = phase === "resolving" ? RESOLVING : SIZING;
      const total = Number(phase === "resolving" ? snapshot.urlsTotal : snapshot.sizesTotal) || 0;
      const left = Number(phase === "resolving" ? snapshot.urlsPending : snapshot.sizesPending) || 0;
      const done = Math.max(0, total - left);
      paintLine(`${label}…`);
      // The caption spells the numbers out rather than writing them as `40/210`: a percentage with
      // nothing to explain it is a number the user has to interpret before they can read it.
      linkProgress(total ? done / total : 0, `${label} ${done} of ${total} · running on the server, safe to close this tab`);
      return;
    }

    const added = Number(snapshot.added) || 0;
    paintLine(`${READING}… ${added} clip${added === 1 ? "" : "s"} so far`);
    linkProgress(0, "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet");
  }

  /** Takes the bar down, unless a save owns it — a save's bar is not this flow's to clear. */
  function retireBar() {
    if (!saveOwnsGrid()) setProgress(null);
  }

  // ---- The sentences a fetch owes ----

  /** @param {string[]} notes */
  function joinNotes(notes) {
    return notes.map((note) => (/[.!?…]$/.test(note) ? note : `${note}.`)).join(" ");
  }

  /**
   * The per-profile part of the closing sentence.
   *
   * The notes are held rather than said as they arrive because with one profile its count *is* the
   * headline total, so spelling it out again repeats the number already in front of the user.
   */
  function profileSentences() {
    /** @type {string[]} */
    const notes = [];
    const counts = profileNotes.filter((note) => note.kind === "count");
    if (counts.length > 1) notes.push(counts.map((note) => `${note.count} from @${note.name}`).join(", "));
    for (const note of profileNotes) {
      // A profile that failed has to say so. Dropping the error makes every failure — rate limit, dead
      // profile, Medal being down — look like "@name: 0", indistinguishable from a quiet profile.
      if (note.kind === "error") notes.push(`Couldn't read @${note.name} — ${note.error}`);
      // A profile that came back empty is worth its own sentence rather than a "0 from @name", which
      // reads like a bug when it's just a profile with nothing public on it.
      else if (note.kind === "empty") notes.push(`@${note.name} has no public clips.`);
      else if (note.note) notes.push(`@${note.name}: ${note.note}`);
    }
    profileNotes = [];
    return notes;
  }

  /**
   * Reports how a fetch ended, in the words the user asked the question with.
   *
   * The counts are the job's own rather than a tally of what this page was sent: a page that reloaded
   * mid-fetch has no memory of the clips it missed and still owes an honest "Added N".
   */
  /**
   * `outcome` is the job's last snapshot with a `status` on the front, so the counts the sentence is
   * built from are the server's own.
   *
   * @param {Record<string, any>} outcome
   * @param {{ message?: string, job?: string, nothingNew?: boolean }} [ready]
   * @param {{ reveal?: boolean }} [options]
   */
  function reportEnd(outcome, ready = {}, { reveal = true } = {}) {
    // Walking away from a fetch isn't a failure and isn't news: either the other tab is still watching
    // it or this page has been cleared. Either way the fetch is the server's and is still going.
    if (outcome.status === "detached") return;
    if (outcome.status === "error") {
      setStatus(ready.message || "Couldn't reach the server.");
      return;
    }
    // A probe that found nothing running — which is what a load onto an idle server is — is not an
    // outcome, and the line it would replace already says something true. Only a real job (one that ever
    // had an id) or an explicit "those are all already queued" earns a sentence.
    if (!ready.job && !ready.nothingNew) return;

    resetPage();
    render();

    if (outcome.status === "gone" || outcome.status === "lost") {
      setStatus("Stopped following that fetch — it's still running on the server.");
      return;
    }
    if (outcome.cancelled || outcome.status === "cancelled") {
      const stopped = Number(outcome.added) || 0;
      setStatus(stopped ? `Stopped after ${stopped} clip${stopped === 1 ? "" : "s"}.` : "Stopped the fetch.");
      return;
    }
    if (ready.nothingNew && !(Number(outcome.added) || 0)) {
      setStatus("Nothing new to add — those clips are already in your queue.");
      return;
    }

    const added = Number(outcome.added) || 0;
    const notes = profileSentences();
    const failed = Number(outcome.failed) || 0;
    const urlsFailed = Number(outcome.urlsFailed) || 0;
    const dropped = Number(outcome.dropped) || 0;
    if (failed) notes.push(`${failed} link${failed === 1 ? "" : "s"} couldn't be read`);
    if (urlsFailed) notes.push(`Medal wouldn't give a link for ${urlsFailed} clip${urlsFailed === 1 ? "" : "s"}`);
    if (dropped) notes.push(`${dropped} couldn't be added — your queue is over ${MAX_CARDS.toLocaleString("en-US")} clips`);
    // A fetch that gave up at one of its own limits has clips still outstanding, and reporting only the
    // failures reads as "these are the bad ones" when the truth is "there are more, and it stopped".
    if (outcome.stopped === "count") {
      notes.push(`the fetch stopped at its ${MAX_LINKS_PER_JOB.toLocaleString("en-US")}-link limit`);
    } else if (outcome.stopped === "time") {
      notes.push(`the fetch stopped after its ${MAX_JOB_MS / 60_000}-minute limit`);
    }

    // "Added N" leads, because that's the thing the user did. Anything else follows as its own sentence
    // rather than being crammed in with "·" separators, which read like one run-on figure.
    const summary = added
      ? `Added ${added} clip${added === 1 ? "" : "s"} to your queue.`
      : notes.length
        ? ""
        : "Nothing new to add — those clips are already in your queue.";
    setStatus([summary, joinNotes(notes)].filter(Boolean).join(" "));
    // The clips a fetch produces land below the fold. A sweep opts out: nothing was asked for, and
    // stealing the scroll of a page that's just loaded is hostile.
    if (added && reveal) revealGrid();
  }

  // ---- Following a fetch ----

  /**
   * Follows one fetch to the end, from whichever side of it this page is on.
   *
   * Starting one, joining one, and walking into one after a reload are the same job and so the same
   * code: hold the handle, let the flags say what the server has confirmed, and report once — when the
   * fetch ends and this page is still the one following it.
   *
   * "Still the one following" is a generation number rather than a handle comparison, because a fetch
   * that the server refused outright has no handle to hold on to and still owes the user the reason.
   *
   * `report` decides whether the fetch's end is said out loud: `"always"` for one the user asked for,
   * `"never"` for housekeeping, and `"if-joined"` for a sweep — silent when the sweep started the job
   * (a closing sentence would invent a request the user never made), but reported when it joined a fetch
   * that was already running: that one *was* asked for, and after a reload this page may be the only tab
   * left watching it.
   *
   * `reveal` is only ever off for a sweep. The clips a fetch produces are worth scrolling to when the
   * user pressed Fetch; stealing their scroll when they didn't is hostile.
   */
  /**
   * @param {AddHandle} handle
   * @param {{ report?: "always" | "if-joined" | "never", status?: string, reveal?: boolean }} [options]
   */
  async function follow(handle, { report = "always", status = "", reveal = true } = {}) {
    const turn = ++followTurn;
    addHandle = handle;
    publishFlags();

    const ready = await handle.ready;
    // Retiring the boot claim is not part of drawing, so it sits outside the generation guard below.
    // The claim exists to hold the controls locked on the server's word alone until *this page* has
    // asked for itself and been answered; once it has, the store's flags are the whole story whether or
    // not this page still cares about the answer. Guarded along with the drawing, a clear landing
    // inside the probe's window skipped it, and the page kept a disabled links box and a hidden
    // Download button with nothing running — recoverable only by reloading.
    onAddAnswer(ready);
    // A newer fetch, or a clear, has taken the page's attention; the flags are that one's to publish.
    if (followTurn === turn) {
      fetchInFlight = false;
      addLive = ready.status === "attached" && ready.running !== false;
      if (ready.status !== "attached") addHandle = null;
      publishFlags();
      // A refusal from the server is the only answer whose reason the user hasn't already seen.
      if (status) setStatus(status);
      if (ready.status !== "attached" && ready.message) setStatus(ready.message);
    }

    const outcome = await handle.promise;
    if (followTurn !== turn) return outcome;
    addHandle = null;
    addLive = false;
    phase = "";
    publishFlags();
    retireBar();
    if (report === "always" || (report === "if-joined" && ready.joined)) reportEnd(outcome, ready, { reveal });
    // The job is over, so its live sentence is out of date — and for a fetch this page doesn't report,
    // it's the only sentence there ever was, which is how a finished sweep ends up sitting on the page
    // claiming Medal's pages are still arriving. Withdraw it unless the closing sentence, or anything
    // else, has spoken since.
    withdrawLiveLine();
    return outcome;
  }

  // ---- The commands ----

  /**
   * "Fetch clips": send whatever is in the box, and follow the fetch that comes out of it.
   *
   * The box is left exactly as the user typed it: Fetch never edits it. Rewriting it to drop
   * already-queued clips looks like the button cleared their input, and re-fetching is already prevented
   * server-side, so the rewrite only ever costs them their text.
   *
   * It is never the cancel control. The bar owns cancelling, because the bar is where the count the fetch
   * is changing is shown — and because a button that means two opposite things depending on a flag the
   * screen doesn't state is a button that gets pressed wrong.
   */
  function onFetchClicked() {
    const parsed = parseLinks(linksBox?.value ?? "");
    const links = [...parsed.profiles, ...parsed.clips];
    if (!links.length) {
      setStatus(state.clips.length ? "Nothing new to fetch." : "Paste some Medal links first.");
      return;
    }

    fetchInFlight = true;
    // A fetch the user asked for is a fresh start: whatever an earlier "Clear queue" refused to draw has
    // nothing to do with this one.
    queueDropped = false;
    profileNotes = [];
    cursor = "";
    publishFlags();
    void follow(startAdd(links, { onSnapshot }), { report: "always" });
  }

  /**
   * Asks the server to finish whatever its own grid still owes.
   *
   * Fired after the page has drawn a grid it didn't build — a load, a sibling tab's announcement, a
   * resumed batch. Those cards may still owe a clip page or a size, and nothing else in the app will ever
   * go back for them. The page can't say which cards: it has only the copy it's drawing, while the
   * server can read its own grid for free.
   *
   * It reports only when it *joins* a fetch, and never scrolls the page — see the `report` and `reveal`
   * options on `follow`.
   */
  function sweep() {
    if (addHandle) return addHandle.sweep();
    queueDropped = false;
    // A page that starts following a job is handed its *whole* event log — it sends no `seen` cursor, so
    // the server sends everything (see ./add.js). Replaying from the first event therefore has to start
    // from the same empty anchor the job itself started with, or the new job's cards are placed behind
    // the last card of whatever job this page followed last, while the server has them at the top.
    // `cursor` and `profileNotes` are both per-job for that reason, and `onFetchClicked` resets both.
    cursor = "";
    profileNotes = [];
    return follow(startAdd([], { sweep: true, onSnapshot }), { report: "if-joined", reveal: false });
  }

  /**
   * Clears one clip's refusal and asks Medal for its link again.
   *
   * A refusal is remembered for a day (see ../../../shared/link-retry.js) because a clip page costs real
   * bytes, but "Medal wouldn't give me this one" is sometimes wrong *for a while* rather than forever — a
   * re-encode, a lifted rate limit, a clip that was briefly broken. Waiting out the day is the automatic
   * answer; this is the manual one, and it's per clip rather than a global switch because the alternative
   * is a fetch that re-pays for every refusal it has ever been given.
   *
   * Only the mark goes. The clip itself is untouched, so its card, its tick and its place in the grid all
   * survive.
   *
   * The mark going *first* is what makes the button feel instant, and it's also the thing that has to be
   * undoable: if the ask never reaches a job, a card left without its mark reads as queued and working
   * when it is neither, and nothing in the app will ever offer that clip again on its own.
   */
  /** @param {import("./state.js").Clip} clip */
  function askAgainLink(clip) {
    if (!clip || !clip.linkFailed) return;
    const was = { linkFailed: clip.linkFailed, linkFailedAt: clip.linkFailedAt };
    clip.linkFailed = false;
    clip.linkFailedAt = "";
    render();
    const link = clip.link;
    if (!link) return;

    /** @param {string} [message] Omitted when the caller has already put the sentence on the line. */
    const restore = (message) => {
      clip.linkFailed = was.linkFailed;
      clip.linkFailedAt = was.linkFailedAt;
      render();
      if (message) setStatus(message);
    };

    // `force` is what makes this more than a local edit: the job decides whether a clip is worth a page by
    // reading the *stored* refusal, so a page that only cleared its own copy would watch the server skip
    // the clip anyway. Joining the fetch that's already running is what stops a re-ask from paying twice
    // for the clips it shares with that fetch.
    if (addHandle) {
      const handle = addHandle;
      return handle.append([link], { force: true }).then((outcome) => {
        if (outcome.status === "ok") return outcome;
        if (outcome.status === "new-job") {
          // The fetch this page followed ended between the click and the answer, and the server put the
          // clip in whichever fetch is running now. The clip is safe; the page just has to start watching
          // the job that actually holds it, or its bar stays dead while the clip resolves out of sight.
          // The mark stays cleared — the ask worked, only the watching was stale.
          //
          // The handle is let go of first, so its poll stops asking about a job that is over. `follow`
          // replaces the handle but doesn't stop the one it replaces, because everywhere else the old
          // one has already ended itself; here it may still be polling.
          if (addHandle === handle) handle.abandon();
          return follow(watchRunningAdd({ onSnapshot }), { report: "never", reveal: false });
        }
        restore(outcome.message || "Couldn't ask Medal for that clip again.");
        return outcome;
      });
    }
    return follow(startAdd([link], { force: true, onSnapshot }), {
      report: "never",
      status: "Asking Medal for that clip again…",
    }).then((outcome) => {
      // This branch starts its own fetch, so that fetch is the only thing that could carry the clip. If
      // the server never took it — no answer, or a refusal — the clip is back where it started, and the
      // mark has to go back with it or the card reads as working on a link nobody is chasing. `follow`
      // already put the server's sentence on the line, so only the card is put right here.
      if (outcome && outcome.status === "error") restore();
      return outcome;
    });
  }

  /**
   * Picks up a fetch this page didn't start — a reload, or a second tab.
   *
   * There's only ever one, so naming no id is the right question: the page gets whichever fetch is going,
   * or an idle answer, and draws whichever it gets. That's what makes a reload and a second tab the same
   * code path.
   */
  function resumeAdd() {
    if (addHandle) return addHandle.promise;
    // Same reason as `sweep`: joining means replaying the job's whole log, and the log's first event
    // goes where the job's own first card went — at the top, behind nothing.
    cursor = "";
    profileNotes = [];
    return follow(watchRunningAdd({ onSnapshot }), { report: "always" });
  }

  /**
   * The bar's Cancel.
   *
   * Clicked before the start request has come back, there's no job id to name yet — ./add.js remembers
   * the click and sends it the moment there is. Dropping it would leave the fetch running, the button
   * stuck on "Stopping…", and a page that looks like it's still working when the user has asked it not to.
   */
  function stopFetch() {
    if (!addHandle) return;
    addHandle.cancel();
    setStatus("Stopping…");
  }

  // ---- Snapshot handling ----

  /**
   * One snapshot, drawn: the answers it carries, then the line and the bar.
   *
   * The order matters — the count in the status line is a count of the cards on the grid, so the cards
   * have to land first.
   */
  /** @param {Record<string, any>} snapshot */
  function onSnapshot(snapshot) {
    if (queueDropped) return;
    if (typeof snapshot?.phase === "string" && snapshot.phase && snapshot.phase !== phase) {
      phase = snapshot.phase;
      // The phase is what `fetching` is computed from, so a fetch that moves off the grid-writing work
      // has to republish or the Download button stays out for the whole sizing tail.
      publishFlags();
    }
    applyEvents(snapshot);
    paintProgress(snapshot);
  }

  /**
   * Lets go of the fetch this page is following, without stopping it.
   *
   * Cancelling is not this function's job: the server stops every fetch the moment its grid is cleared,
   * because that's the only place that knows the grid is gone for every tab at once. A page that also
   * cancelled would be a page that stopped a fetch another tab was still waiting on.
   */
  function releaseAdd() {
    followTurn += 1;
    const handle = addHandle;
    addHandle = null;
    addLive = false;
    phase = "";
    fetchInFlight = false;
    publishFlags();
    handle?.abandon();
  }

  return {
    onFetchClicked,
    stopFetch,
    resumeAdd,
    sweep,
    askAgainLink,
    /**
     * Stops this page's poll as it goes away, leaving its state alone.
     *
     * The fetch is not touched: it runs on the server's clock, its clips are landing in the stored grid
     * whether or not this tab is looking, and the next load picks it up again. Cancelling it here would
     * undo the whole point of that.
     */
    abortInFlight: () => {
      addHandle?.abandon();
    },
    /**
     * The stored queue has been emptied — by this tab's "Clear queue" or by a sibling's. Stop drawing
     * what the fetch sends next (see `queueDropped`) and stop following it.
     */
    onQueueCleared: () => {
      queueDropped = true;
      releaseAdd();
      retireBar();
    },
  };
}
