// Everything that touches the page: finding elements, showing clips, status text.
//
// This is a factory, not a module of singletons. Everything it owns — the element handles, the card
// map, the current page, the filter, the busy lock — is per-instance state that used to live at
// module scope, which meant importing the file *was* the setup: the elements were looked up the
// moment the module graph resolved, and a second renderer (a test, a second grid) was impossible
// because the second copy would have fought the first over the same DOM.
//
// `createRenderer()` does that work on demand and hands back the controls. The clip grid is the only
// instance the page has, but the shape is what makes the file testable and keeps its state from
// leaking into every importer.

import { titleCase } from "@shared/filename.js";
import { matchesFilter, parseFilter } from "../lib/filter.js";
import { medalPageUrl } from "@shared/medal-links.js";
import { MAX_CARDS } from "@shared/collection-limit.js";

// format.js holds the DOM-free byte formatter; we import it for our own summary/size counters.
import { formatBytes, formatDate, formatDateTime } from "../lib/format.js";

/**
 * Finds the page's controls and builds the renderer over them.
 *
 * `state` is the page's clip grid. It's handed in rather than imported so this file doesn't own a
 * private copy of the truth, and it's read as `state.clips` on every pass rather than captured once:
 * the page *replaces* that array when it adopts the server's collection or clears the grid, so a
 * snapshot taken here would be a stale grid the moment either happened.
 *
 * @param {{ state: { clips: import("../app/state.js").Clip[] } }} page
 */
export function createRenderer({ state }) {
  const elements = {
    linksBox: document.getElementById("links"),
    clipsList: document.getElementById("clips"),
    emptyState: document.getElementById("empty"),
    pager: document.getElementById("pager"),
    pagerPrev: document.getElementById("pager-prev"),
    pagerNext: document.getElementById("pager-next"),
    pagerPages: document.getElementById("pager-pages"),
    pagerCurrent: document.getElementById("pager-current"),
    pagerInfo: document.getElementById("pager-info"),
    summaryText: document.getElementById("summary"),
    capNotice: document.getElementById("cap-notice"),
    statusText: document.getElementById("status"),
    statusMirror: document.getElementById("status-mirror"),
    actionBar: document.getElementById("action-bar"),
    fetchButton: document.getElementById("fetch-button"),
    fetchLabel: document.getElementById("fetch-label"),
    fetchIcon: document.getElementById("fetch-icon"),
    fetchCancelIcon: document.getElementById("fetch-cancel-icon"),
    saveButton: document.getElementById("save-button"),
    saveLabel: document.getElementById("save-label"),
    saveIcon: document.getElementById("save-icon"),
    cancelIcon: document.getElementById("cancel-icon"),
    clearButton: document.getElementById("clear-button"),
    clearCollectionButton: document.getElementById("clear-collection-button"),
    selectAllWrap: document.getElementById("select-all-wrap"),
    selectAll: document.getElementById("select-all"),
    doneSection: document.getElementById("done-section"),
    doneToggle: document.getElementById("done-toggle"),
    doneBody: document.getElementById("done-body"),
    doneCount: document.getElementById("done-count"),
    doneList: document.getElementById("done-list"),
    progressBar: document.getElementById("progress"),
    progressFill: document.getElementById("progress-fill"),
    progressText: document.getElementById("progress-text"),
    filterBar: document.getElementById("filter-bar"),
    filterInput: document.getElementById("filter"),
    filterClear: document.getElementById("filter-clear"),
    filterStatus: document.getElementById("filter-status"),
    emptyTitle: document.getElementById("empty-title"),
    emptyHint: document.getElementById("empty-hint"),
  };

  /**
   * Writes the page's one status line — and its copy inside the Collection panel.
   *
   * The copy exists because the two lines answer for different halves of the page. The real one sits
   * beside **Fetch clips**, where the sentence is written from, and keeps `role="status"` so it is
   * announced once. The mirror sits above the grid, which on a phone runs to eight screens: a
   * progress sentence nobody can see run is not progress. It's `aria-hidden` so a screen reader
   * doesn't hear every message twice.
   */
  function setStatus(message) {
    elements.statusText.textContent = message;
    if (elements.statusMirror) elements.statusMirror.textContent = message;
  }

  /**
   * Shows or hides the line under the summary that says the collection hit its ceiling.
   *
   * `dropped` is how many clips the server refused to keep; anything falsy hides the line. It's a
   * separate element rather than a `setStatus` call because the status line is a running commentary —
   * the next thing the page says wipes it — and "you lost clips" is not the sort of thing that should
   * vanish because a size probe finished. It stays up until the grid drops back under the cap, which
   * `updateSummary` checks on every pass, so removing clips is what clears it.
   */
  function setCapNotice(dropped) {
    const notice = elements.capNotice;
    if (!notice) return;
    if (!dropped) {
      notice.hidden = true;
      notice.textContent = "";
      return;
    }
    notice.hidden = false;
    notice.textContent =
      `Your collection is over ${MAX_CARDS.toLocaleString("en-US")} clips — the newest ${dropped.toLocaleString("en-US")} weren't saved. Remove some to make room.`;
  }

  /**
   * Show the progress bar with a caption.
   *
   * `fraction` is 0..1 for a determinate bar, the string "indeterminate" for a bar that slides on
   * its own (a phase with no known total, like scraping a profile whose size we can't know up
   * front), or null to hide the bar entirely.
   */
  function setProgress(fraction, text) {
    if (fraction === null) {
      elements.progressBar.hidden = true;
      elements.progressFill.classList.remove("progress-fill--indeterminate");
      elements.progressFill.style.width = "0%";
      elements.progressText.textContent = "";
      return;
    }

    elements.progressBar.hidden = false;
    if (fraction === "indeterminate") {
      elements.progressFill.classList.add("progress-fill--indeterminate");
      elements.progressFill.style.width = "";
    } else {
      elements.progressFill.classList.remove("progress-fill--indeterminate");
      elements.progressFill.style.width = `${(Math.min(Math.max(fraction, 0), 1) * 100).toFixed(2)}%`;
    }
    elements.progressText.textContent = text ?? "";
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text; // textContent: clip data is untrusted
    return element;
  }

  /**
   * A thumbnail url we're willing to put in an <img src>. `thumbnail` comes from Medal's API,
   * so it's untrusted: only an absolute http(s) url is used, anything else (a javascript: url,
   * a data: url that could carry script, or junk) gets no image at all.
   */
  function thumbnailUrl(url) {
    if (typeof url !== "string" || !url) return "";
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
    } catch {
      return "";
    }
  }

  /**
   * The title, linking to its Medal page when we have a usable one. The link is an inline
   * element inside the clamped paragraph on purpose: an inline box only covers the glyphs, so
   * the empty space beside a short title stays part of the card (clicking it still toggles
   * selection) instead of opening a tab.
   */
  function makeTitle(clip) {
    const title = makeElement("p", "card-title");
    const pageUrl = medalPageUrl(clip.link);
    if (!pageUrl) {
      title.textContent = clip.title;
      return title;
    }

    const link = makeElement("a", "card-link", clip.title);
    link.href = pageUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = "Open on Medal.tv";
    // The tile toggles selection on click, so the link has to keep its clicks to itself.
    link.onclick = (event) => event.stopPropagation();
    title.append(link);
    return title;
  }

  // Card for each clip, so status updates can find the right one without re-rendering.
  // Each entry: { cardEl, removeButton, checkbox, sizeEl, linkEl }
  const cards = new Map();

  /**
   * Called whenever the *user* changes the grid — ticking a clip, removing one, or select-all.
   *
   * It's a listener rather than a direct call because the persistence lives in main.js (which owns the
   * server round trip) and render.js only owns the DOM. The argument says which kind of change it was,
   * because they're different operations on the server: `"selection"` carries the clips that changed,
   * `"remove"` names the one clip that left. Sizes and links are deliberately *not* routed through
   * here: they arrive asynchronously in bulk, and main.js reports them on its own schedule — repainting
   * a card a hundred times a second must not mean a request a hundred times a second.
   */
  let collectionChanged = () => {};

  function onCollectionChange(listener) {
    collectionChanged = listener;
  }

  /**
   * Called when the user asks for one refused clip's link again.
   *
   * A refusal is remembered so a reload doesn't re-pay a clip page for it (see
   * ../../../shared/link-retry.js), but "Medal wouldn't give me this one" is sometimes wrong for a
   * while rather than forever — and the only other way to say "ask again" would be to wait out the
   * day. The listener lives in main.js because clearing the mark and starting a walk is the flow's
   * business; this file only owns the button that asks for it.
   */
  let askAgain = () => {};

  function onLinkAskAgain(listener) {
    askAgain = listener;
  }

  let busy = false; // a bulk save is running: individual buttons are locked
  let saveMode = "save"; // "save" | "cancel": what the main button currently does

  // Pagination: only the current page's cards live in the DOM, so a 1,000-clip
  // profile doesn't build 1,000 nodes at once. Selection is stored on the clips
  // themselves, so it survives paging.
  const PAGE_SIZE = 24;
  let page = 0;

  function paintCard(clip) {
    const card = cards.get(clip);
    if (!card) return;
    // While a bulk job runs, each card's own controls are locked. The download itself is the
    // browser's (a native download), so there's nothing per-card to paint beyond that lock.
    card.removeButton.disabled = busy;
    card.checkbox.disabled = busy;
    card.checkbox.checked = clip.selected !== false;
    // A clip the last batch couldn't write. It's still in the queue — "retry" is pressing Download
    // again — so this is the only thing that distinguishes it from a clip nobody has tried.
    card.cardEl.classList.toggle("failed", clip.failed === true);
    card.cardEl.classList.toggle("selected", clip.selected !== false);
    paintOutcome(card, clip);
  }

  /**
   * Paints what the batch has done to this clip: a "Failed" badge with the reason, or a "Saved" one
   * with the name the server wrote.
   *
   * Both are built once and hidden rather than added and removed, because a batch flips a clip from
   * one to the other (it failed, the user pressed Download again, it worked) and a card that grows and
   * shrinks its own meta row makes the grid jump about under the progress bar.
   */
  function paintOutcome(card, clip) {
    const failed = clip.failed === true;
    card.failedChip.hidden = !failed;
    card.failedChip.title = clip.failedMessage || "The last download couldn\u2019t save this clip.";
    card.failedLine.hidden = !(failed && clip.failedMessage);
    if (!card.failedLine.hidden) card.failedLine.textContent = clip.failedMessage;

    card.savedChip.hidden = !clip.savedAs;
    card.savedChip.title = clip.savedAs ? `Saved as ${clip.savedAs}` : "";
  }

  /**
   * What the card's foot says about a clip's video link: nothing once we have one, when we asked and
   * Medal refused, and a quiet "getting link…" in between.
   *
   * A refusal names the time it was last paid for, because that's the whole reason the refusal is
   * remembered: a clip page costs real bytes, so a refused clip is left alone for a day (see
   * ../../../shared/link-retry.js) and the user needs to know whether "unavailable" means "Medal says
   * no" or "we haven't asked since Tuesday". A refusal with no time on it — one written before the
   * time was recorded — still reads as a refusal, just without the date.
   */
  function linkStateText(clip) {
    if (clip.url) return "";
    if (clip.linkFailed) {
      const when = formatDateTime(clip.linkFailedAt);
      return when ? `refused, last tried ${when}` : "unavailable";
    }
    if (clip.linkWaiting === false) return "no link yet";
    return "getting link\u2026";
  }

  /**
   * Says whether `clips` are still waiting on a video link, and repaints their cards. Passing
   * false is how a cancelled pass admits it isn't coming back — without it the cards keep saying
   * "getting link…" about a lookup that no longer exists.
   */
  function setLinksWaiting(clips, waiting) {
    for (const clip of clips) {
      if (clip.url || clip.linkFailed) continue;
      clip.linkWaiting = waiting;
      const card = cards.get(clip);
      if (card) paintLinkState(card.linkEl, clip);
    }
  }

  /**
   * Record a clip's video url ("" when Medal won't give one) and repaint its card's link state.
   * Called as each answer lands from the server's link walk (see ../app/links.js).
   *
   * The refusal is stamped with the time here as well as in the stored grid, because the page's clip
   * objects are what decide whether the *next* walk is asked to chase this one — a card that says
   * "refused" without a time is a card the page re-chases on every reload. `at` names the moment the
   * refusal actually happened, which the page needs when the answer is one it is being *told* about
   * rather than one it just paid for.
   */
  function setClipUrl(clip, url, at) {
    clip.url = url;
    clip.linkFailed = !url;
    clip.linkFailedAt = url ? "" : (at || new Date().toISOString());
    if (url) delete clip.needsUrl;
    const card = cards.get(clip);
    if (card) paintLinkState(card.linkEl, clip);
  }

  function paintLinkState(linkEl, clip) {
    linkEl.textContent = linkStateText(clip);
    linkEl.classList.toggle("failed", Boolean(clip.linkFailed));
    linkEl.classList.toggle("ready", !clip.needsUrl && !clip.linkFailed);
    // The row it lives in collapses with it. A clip with a link has nothing to say here, and an
    // empty flex row still costs the card a line of height — which would leave every healthy card a
    // little taller than the ones it's sitting beside.
    if (linkEl.parentElement?.classList.contains("card-status")) {
      linkEl.parentElement.hidden = linkEl.classList.contains("ready");
    }
  }

  /**
   * Record a clip's probed file size (0 if unknown) and mark it as probed so the
   * summary knows this clip's size is final. Always call once per clip, even on
   * failure, otherwise the summary waits forever on a size that will never come.
   */
  function setClipSize(clip, bytes) {
    clip.sizeBytes = bytes;
    clip.sizeProbed = true;
    const card = cards.get(clip);
    if (card) card.sizeEl.textContent = bytes ? formatBytes(bytes) : "";
    updateSummary();
  }

  /** Lock/unlock every card's buttons while a bulk save runs. */
  function setBusy(value) {
    busy = value;
    for (const clip of cards.keys()) paintCard(clip);
    syncSelection();
    // The done list's buttons too: "Download again" starts a batch, so it's the same lock, and
    // leaving it live would let a second save be started from under a progress bar.
    doneDirty = true;
    renderDone();
  }

  function createClipCard(clip) {
    const card = makeElement("div", "card");
    if (clip.selected !== false) card.classList.add("selected");

    const thumbnail = makeElement("img", "thumb");
    // An <img> with no src keeps its 16:9 box and shows only the CSS background, so an unusable
    // thumbnail degrades to a plain black tile rather than a broken-image icon.
    const image = thumbnailUrl(clip.thumbnail);
    if (image) thumbnail.src = image;
    thumbnail.alt = clip.title; // for screen readers; CSS keeps any fallback text invisible
    thumbnail.loading = "lazy";

    const removeButton = makeElement("button", "remove", "×");
    removeButton.title = "Remove";
    removeButton.setAttribute("aria-label", `Remove ${clip.title}`);
    removeButton.onclick = () => {
      state.clips = state.clips.filter((other) => other !== clip);
      render();
      // Named rather than "structure" so the page knows this one is the server's to undo too. Every
      // other change the renderer reports is the page reacting to something, and only a removal is a
      // request the user made of the collection.
      collectionChanged("remove", clip);
    };

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "select";
    checkbox.checked = clip.selected !== false;
    checkbox.disabled = busy;
    checkbox.setAttribute("aria-label", `Select ${clip.title}`);

    // Single place that flips selection so the checkbox and clicking the tile stay in sync.
    const setSelected = (value) => {
      clip.selected = value;
      checkbox.checked = value;
      card.classList.toggle("selected", value);
      syncSelection();
      collectionChanged("selection", [clip]);
    };
    checkbox.onchange = () => setSelected(checkbox.checked);

    // Clicking anywhere on the tile toggles selection, except on its own controls.
    card.onclick = (event) => {
      if (busy || event.target === checkbox || event.target.closest(".remove")) return;
      setSelected(!checkbox.checked);
    };

    const thumbWrap = makeElement("div", "thumb-wrap");
    thumbWrap.append(checkbox, thumbnail, removeButton);

    const meta = makeElement("div", "card-meta");
    if (clip.game) meta.append(makeElement("span", "chip game", titleCase(clip.game)));
    if (clip.username) meta.append(makeElement("span", "chip", clip.username));
    // A clip the last batch couldn't write, and a clip this batch has already written. Both are
    // always built and hidden until they apply — see `paintOutcome`.
    const failedChip = makeElement("span", "chip failed", "Failed");
    const savedChip = makeElement("span", "chip downloaded", "Saved");
    meta.append(failedChip, savedChip);

    const sizeEl = makeElement("span", "clip-size", clip.sizeBytes ? formatBytes(clip.sizeBytes) : "");
    const dateEl = makeElement("span", "clip-date", formatDate(clip.date));
    // A clip whose video link hasn't come in yet (see ../app/links.js). The card is still selectable
    // — the download re-resolves anything still missing — so this is a status, not a warning.
    const linkEl = makeElement("span", "clip-link-state", linkStateText(clip));

    const foot = makeElement("div", "card-foot");
    // Size and date read as one line ("44 MB · 1/17/2022"). The size arrives after the card is
    // built (it's probed asynchronously), so the dot is always present when there's a date and
    // simply hidden by CSS (`.clip-size:empty + .clip-sep`) until the size lands.
    foot.append(sizeEl);
    if (dateEl.textContent) foot.append(makeElement("span", "clip-sep", "·"), dateEl);
    // The link state gets its own row rather than the end of the one above: a refusal is a sentence
    // and the two figures beside it are not, and on a narrow card they wrapped into a stack that
    // read as three unrelated numbers.
    const statusRow = makeElement("div", "card-status");
    statusRow.append(linkEl);
    // A refused clip is left alone for a day, so this is the only way to say "ask now". It's a link
    // rather than a button because it sits in a line of text, and it's built here rather than in
    // `paintLinkState` because a card's refusal is only ever cleared by a walk answering — a card
    // never goes from "has a url" to "refused" without this element having been made.
    if (clip.linkFailed && !clip.url) {
      const retry = makeElement("button", "clip-link-retry", "ask again");
      retry.type = "button";
      retry.title = "Ask Medal for this clip\u2019s link again, without waiting for the day to pass";
      retry.onclick = (event) => {
        event.stopPropagation();
        askAgain(clip);
      };
      statusRow.append(retry);
    }
    // Painted only now that the row exists: `paintLinkState` collapses the row for a clip that has
    // nothing to report, and it can only do that once it can see its parent.
    paintLinkState(linkEl, clip);

    const body = makeElement("div", "card-body");
    body.append(makeTitle(clip), meta, foot, statusRow);
    // What the last batch actually said about this clip, on its own line under the foot rather than
    // squeezed into it: the foot is already a size, a date and a link state, and a failure worth
    // reading is a failure worth a line. Clamped to two lines by CSS, because the server caps the
    // message at 200 characters and a card shouldn't grow to fit one.
    const failedLine = makeElement("p", "clip-failed");
    failedLine.hidden = true;
    body.append(failedLine);

    card.append(thumbWrap, body);

    cards.set(clip, {
      cardEl: card,
      removeButton,
      checkbox,
      thumbnail,
      sizeEl,
      linkEl,
      failedChip,
      savedChip,
      failedLine,
    });
    paintCard(clip); // reflect the busy lock on the fresh card
    return card;
  }

  /** "N clips · total size" line, counting only the selected clips (and only sizes we've probed). */
  function updateSummary() {
    // The server caps the queue and the done list together, so that's the number the ceiling is
    // measured against — a page that only counted the queue would keep adding long after the server
    // had started dropping clips.
    const total = state.clips.length + state.done.length;
    // The cap notice outlives the status line, so this is where it gets taken away: once the grid is
    // back under the ceiling, whatever the user removed has made the warning stale. It's only hidden on
    // that condition — never on a passing render — so it can't be erased by the next thing the page
    // draws, which is the whole reason it isn't a status message. Checked before the empty-grid return
    // below, because clearing the collection is one of the ways the grid drops under the cap.
    if (total < MAX_CARDS) setCapNotice(0);
    if (state.clips.length === 0) {
      elements.summaryText.textContent = state.done.length ? "Nothing queued \u2014 see what\u2019s done below" : "Nothing added yet";
      return;
    }

    // The clips a save would take: the ones on the queue the user has left ticked. This is the number
    // the "Download" button counts, so the two have to agree.
    const queued = state.clips.length;
    const chosen = state.clips.filter((clip) => clip.selected !== false);
    const count = chosen.length;

    // Sum only the sizes we've actually probed (an unknown size counts as 0).
    const sizeOf = (list) => list.reduce((sum, clip) => sum + (clip.sizeBytes || 0), 0);
    const selectedSize = sizeOf(chosen);
    const totalSize = sizeOf(state.clips);

    // A trailing "+" hints the totals may still grow while any clip is being probed;
    // once every clip is probed the numbers are final, so the line always settles.
    const plus = state.clips.some((clip) => !clip.sizeProbed) ? "+" : "";

    // "N/M" reads as "N of M clips will be saved", where M is everything on the queue.
    const countText = `${count}/${queued} clip${queued === 1 ? "" : "s"}`;
    // Clips the last batch couldn't write, spelled out because they're the one thing about the queue
    // a count can't show: a failed clip looks exactly like a clip nobody has tried, and it may be on
    // another page. Naming the number is what makes "press Download again" something the user knows to
    // do without hunting for the tile.
    const failed = state.clips.filter((clip) => clip.failed === true).length;
    const failedNote = failed ? ` · ${failed} failed` : "";
    if (totalSize === 0) {
      // Nothing probed yet — just the selection count.
      elements.summaryText.textContent = `${countText}${failedNote}`;
    } else {
      elements.summaryText.textContent = `${countText} · ${formatBytes(selectedSize)} / ${formatBytes(totalSize)}${plus}${failedNote}`;
    }
  }

  // Reflect selection in the header: select-all box state + the save button label/enabled.
  // While a save runs (cancel mode) the button is owned by setSaveButtonMode, so we skip it.
  function syncSelection() {
    const total = state.clips.length;
    // The same set the summary line counts, so the number on the button and the number in the line
    // can't drift apart.
    const chosen = state.clips.filter((clip) => clip.selected !== false);

    // The select-all box describes the clips on screen, because that's the only thing it can act
    // on — ticking it while filtered must not silently change hidden clips. The summary line and
    // the save button still describe the whole collection, since hidden clips do get downloaded.
    const visible = visibleClips();
    const visibleSelected = visible.filter((clip) => clip.selected !== false).length;

    updateSummary();
    // With nothing on either list the bar has nothing to offer — a pinned strip holding one disabled
    // button and a line that repeats the empty state below it. It comes back the moment there's a
    // queue, or a record worth clearing.
    elements.actionBar.hidden = total === 0 && state.done.length === 0;
    elements.selectAllWrap.hidden = total === 0;
    // The clear-collection button only makes sense once there's a collection to clear, so it
    // appears and disappears with the select-all box.
    elements.clearCollectionButton.hidden = total === 0 && state.done.length === 0;
    elements.selectAll.checked = visible.length > 0 && visibleSelected === visible.length;
    elements.selectAll.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
    elements.selectAll.disabled = busy; // selections are frozen while a save runs

    if (saveMode === "cancel") return;

    // The button counts what a save would take — the ticked clips on the queue — so it agrees with the
    // summary line. A saved clip isn't in that count because it isn't on the queue any more; getting it
    // back is "Download again" on the done list, not a tick.
    const all = chosen.length === total;
    elements.saveLabel.textContent = all ? "Download all" : `Download ${chosen.length}`;
    elements.saveButton.disabled = chosen.length === 0 || busy;
  }

  // Show the main button as "Save" or "Cancel" (used while a bulk save is running).
  function setSaveButtonMode(mode) {
    saveMode = mode;
    const cancel = mode === "cancel";
    // SVG elements have no `hidden` IDL property, so toggle the attribute directly.
    elements.saveIcon.toggleAttribute("hidden", cancel);
    elements.cancelIcon.toggleAttribute("hidden", !cancel);
    elements.saveButton.classList.toggle("cancel", cancel);
    if (cancel) {
      elements.saveLabel.textContent = "Cancel";
      elements.saveButton.disabled = false; // always clickable so you can cancel
    } else {
      syncSelection(); // restore the normal label/enabled state
    }
  }

  /**
   * Flips the Fetch button between its normal "Fetch clips" state and a red
   * "Cancel" state used while a fetch is in progress. Unlike the save button it
   * is never disabled, so it stays clickable to abort the in-flight fetch.
   */
  function setFetchButtonMode(mode) {
    const cancel = mode === "cancel";
    // SVG elements have no `hidden` IDL property, so toggle the attribute directly.
    elements.fetchIcon.toggleAttribute("hidden", cancel);
    elements.fetchCancelIcon.toggleAttribute("hidden", !cancel);
    elements.fetchButton.classList.toggle("cancel", cancel);
    elements.fetchLabel.textContent = cancel ? "Cancel" : "Fetch clips";
    elements.fetchButton.disabled = false;
  }

  /** Select or deselect every clip currently visible (driven by the header "Select all" box). */
  function setAllSelected(selected) {
    const changed = visibleClips();
    for (const clip of changed) clip.selected = selected;
    for (const [clip, card] of cards) {
      card.checkbox.checked = clip.selected !== false;
      card.cardEl.classList.toggle("selected", clip.selected !== false);
    }
    syncSelection();
    // One notification for the whole sweep, carrying the clips it touched: a thousand boxes is one
    // patch, not a thousand.
    if (changed.length) collectionChanged("selection", changed);
  }

  // ---- Title filter ----
  //
  // A filter is presentation only: it never touches `state.clips`, so selection and a running save
  // are both unaffected by what's currently on screen. That's deliberate — hiding a
  // clip is not the same as leaving it out of a download, and ticking "Select all" while filtered
  // shouldn't quietly drop everything you can't see.

  let filterTerms = [];

  /** The clips the grid should show: everything, or just the ones whose title matches. */
  function visibleClips() {
    return filterTerms.length ? state.clips.filter((clip) => matchesFilter(clip, filterTerms)) : state.clips;
  }

  function isFiltering() {
    return filterTerms.length > 0;
  }

  /**
   * The line under the filter box. Only speaks up while filtering — otherwise the collection's own
   * summary is the only count the user needs, and repeating it would be two identical numbers.
   */
  function updateFilterStatus(shown, total) {
    if (!isFiltering()) {
      elements.filterStatus.textContent = "";
      return;
    }
    elements.filterStatus.textContent = shown
      ? `${shown} of ${total.toLocaleString()} clip${total === 1 ? "" : "s"} match`
      : `No clips match \u201C${elements.filterInput.value.trim()}\u201D`;
  }

  function onFilterChanged() {
    filterTerms = parseFilter(elements.filterInput.value);
    elements.filterClear.hidden = elements.filterInput.value === "";
    page = 0; // a narrower list means the page you were on may not exist any more
    render();
  }

  elements.filterInput.addEventListener("input", onFilterChanged);
  elements.filterClear.onclick = () => {
    elements.filterInput.value = "";
    onFilterChanged();
    elements.filterInput.focus();
  };

  /**
   * Drops the filter. Called when the collection is cleared: a filter left over from the clips you
   * just removed would silently hide whatever you fetch next, which looks like the fetch failed.
   */
  function resetFilter() {
    if (!filterTerms.length && elements.filterInput.value === "") return;
    elements.filterInput.value = "";
    filterTerms = [];
    elements.filterClear.hidden = true;
  }

  // ---- Done this session ----
  //
  // The record of what this server has saved, drawn from `state.done`. It's a list rather than a
  // second grid on purpose: no filter, no ticking, no paging. The queue above is what the user works
  // on; this is what they consult, and the only thing they do to it is take a clip out of it.
  //
  // The rows are built only while the section is open. A session that saved two thousand clips would
  // otherwise build two thousand nodes to display one line of text — and unlike the queue, this list
  // is never the thing the user is mid-way through working with, so it can afford to be lazy.
  const DONE_ROWS = 200;
  let doneOpen = false;
  /** True when the rows no longer match `state.done`. Cheap to set, so every change sets it. */
  let doneDirty = true;

  /**
   * Called when the user acts on a saved clip: `"requeue"` puts it back in the queue, `"remove"`
   * forgets it. Both are the server's to do — the done list is its list — so this file only owns the
   * buttons that ask.
   */
  let doneAction = () => {};

  function onDoneAction(listener) {
    doneAction = listener;
  }

  function renderDone() {
    const total = state.done.length;
    elements.doneSection.hidden = total === 0;
    if (total === 0) {
      // An emptied list is collapsed again, so a clear doesn't leave a big open hole where the last
      // session's saves were listed — and reopening it later can't show rows from before the clear.
      if (doneOpen) setDoneOpen(false);
      doneDirty = true;
      elements.doneCount.textContent = "";
      return;
    }
    elements.doneCount.textContent = `(${total.toLocaleString("en-US")})`;
    if (!doneOpen) {
      doneDirty = true;
      return;
    }
    if (!doneDirty) return;
    doneDirty = false;

    // Newest first: the clip saved a moment ago is the one the user would want back, and the server
    // keeps the list oldest-first, so the tail is the head here.
    const shown = state.done.slice(-DONE_ROWS).slice().reverse();
    const fragment = document.createDocumentFragment();
    for (const clip of shown) fragment.append(makeDoneRow(clip));
    if (total > shown.length) {
      const more = makeElement(
        "li",
        "done-item done-more",
        `…and ${(total - shown.length).toLocaleString("en-US")} saved before these.`,
      );
      fragment.append(more);
    }
    elements.doneList.replaceChildren(fragment);
  }

  function makeDoneRow(clip) {
    const row = makeElement("li", "done-item");
    const title = makeElement("span", "done-item-title", clip.title || clip.link);
    title.title = clip.title || clip.link;
    row.append(title);

    // The name the server actually wrote, which is the one fact about the save nothing else can
    // recover — the page's template may have changed since, and a batch de-dups collisions with `_2`
    // suffixes that only the writer saw.
    if (clip.savedAs) {
      const file = makeElement("span", "done-item-file", clip.savedAs);
      file.title = `Saved as ${clip.savedAs}`;
      row.append(file);
    }

    const actions = makeElement("span", "done-item-actions");
    const again = makeElement("button", "done-again", "Download again");
    again.type = "button";
    again.disabled = busy;
    again.title = "Put this clip back in the queue, so the next Download press takes it";
    again.setAttribute("aria-label", `Download ${clip.title || "this clip"} again`);
    again.onclick = () => doneAction("requeue", clip);

    const remove = makeElement("button", "done-remove", "remove");
    remove.type = "button";
    remove.disabled = busy;
    remove.title = "Take this clip off the list. The file stays on disk.";
    remove.setAttribute("aria-label", `Remove ${clip.title || "this clip"} from the done list`);
    remove.onclick = () => doneAction("remove", clip);

    actions.append(again, remove);
    row.append(actions);
    return row;
  }

  function setDoneOpen(open) {
    doneOpen = open;
    elements.doneSection.classList.toggle("open", open);
    elements.doneToggle.setAttribute("aria-expanded", String(open));
    elements.doneBody.hidden = !open;
    renderDone();
  }

  elements.doneToggle.onclick = () => setDoneOpen(!doneOpen);

  /** Redraw the current page of clips from state. */
  function render() {
    cards.clear();

    const total = state.clips.length;
    const visible = visibleClips();
    const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
    if (page > pageCount - 1) page = pageCount - 1;
    if (page < 0) page = 0;

    const start = page * PAGE_SIZE;
    const pageClips = visible.slice(start, start + PAGE_SIZE);
    elements.clipsList.replaceChildren(...pageClips.map(createClipCard));

    const hasClips = total > 0;
    elements.filterBar.hidden = !hasClips;
    // The empty state covers two different "nothing to show"s: no clips at all, and clips you've
    // filtered away from seeing. Both need it, but they need different words (see renderEmptyState).
    elements.emptyState.hidden = visible.length > 0;
    renderEmptyState(visible.length, total);
    // Toggle `hidden` (not an inline style): CSP blocks inline style attributes, and hiding the
    // grid from the very first paint keeps its margin from nudging the empty state down and then
    // snapping it back up when this first runs.
    elements.clipsList.hidden = visible.length === 0;

    updateFilterStatus(visible.length, total);
    renderPager(visible.length, pageCount, start, pageClips.length);
    syncSelection();
    // The done list is drawn from `state.done` on every pass. It's cheap when closed (a length and a
    // count) and only rebuilds rows when something actually changed, so a filter keystroke or a page
    // turn doesn't rebuild a list the user isn't looking at.
    renderDone();
  }

  /** Compact page list: first, last, current ±1, with "…" for the gaps. */
  function pageNumbers(current, count, window = 1) {
    if (count <= 7) return Array.from({ length: count }, (_, i) => i);
    const last = count - 1;
    const left = Math.max(1, current - window);
    const right = Math.min(last - 1, current + window);
    const out = [0];
    if (left > 1) out.push("…");
    for (let i = left; i <= right; i++) out.push(i);
    if (right < last - 1) out.push("…");
    out.push(last);
    return out;
  }

  function renderPager(total, pageCount, start, shown) {
    const show = total > PAGE_SIZE;
    elements.pager.hidden = !show;
    elements.pagerInfo.hidden = !show;
    if (!show) {
      elements.pagerPages.replaceChildren();
      return;
    }

    elements.pagerInfo.textContent = `Showing ${start + 1}–${start + shown} of ${total.toLocaleString()} clips`;
    elements.pagerCurrent.textContent = `Page ${page + 1} of ${pageCount}`;
    elements.pagerPrev.disabled = page === 0;
    elements.pagerNext.disabled = page >= pageCount - 1;

    const fragment = document.createDocumentFragment();
    for (const item of pageNumbers(page, pageCount)) {
      if (item === "…") {
        fragment.append(makeElement("span", "pager-gap", "…"));
        continue;
      }
      const button = makeElement("button", "pager-num", String(item + 1));
      button.type = "button";
      button.setAttribute("aria-label", `Go to page ${item + 1}`);
      if (item === page) {
        button.classList.add("current");
        button.setAttribute("aria-current", "page");
        button.disabled = true;
      }
      button.onclick = () => applyPage(item, true);
      fragment.append(button);
    }
    elements.pagerPages.replaceChildren(fragment);
  }

  /**
   * Brings the queue to the top of the screen.
   *
   * The panel is scrolled to rather than the grid itself, so the heading and the filter box come with
   * it — a grid whose filter is off the top is a grid you can't narrow.
   *
   * `smooth` is dropped for anyone who's asked the OS to cut animation, and the scroll is skipped
   * entirely when the page is already showing the grid: yanking the view down from a links box
   * someone is still reading, to re-show a grid they can already see, is worse than doing nothing.
   */
  function revealGrid() {
    const target = elements.clipsList.closest(".collection") ?? elements.clipsList;
    if (elements.clipsList.hidden) return;
    const box = target.getBoundingClientRect();
    if (box.top >= 0 && box.top <= Math.min(80, innerHeight * 0.2)) return;
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  }

  /** Move to page `n` (clamped) and redraw; `scroll` brings the grid back into view. */
  function applyPage(n, scroll) {
    const pageCount = Math.max(1, Math.ceil(visibleClips().length / PAGE_SIZE));
    page = Math.min(Math.max(n, 0), pageCount - 1);
    render();
    if (scroll) revealGrid();
  }

  /** Jump back to the first page (used after a fetch, so the newest clips are visible). */
  function resetPage() {
    page = 0;
  }

  /**
   * The empty state says different things depending on why nothing is showing: an empty collection
   * needs links, a filtered one just needs the filter cleared.
   */
  function renderEmptyState(visibleCount, total) {
    const title = elements.emptyTitle;
    const hint = elements.emptyHint;
    if (total > 0 && visibleCount === 0) {
      title.textContent = "No clips match that filter";
      hint.replaceChildren();
      hint.append("Clear the filter above to see all ", String(total), " clip", total === 1 ? "" : "s", ".");
      return;
    }
    title.textContent = "Nothing queued";
    hint.replaceChildren();
    hint.append("Drop your links above and press ");
    const bold = document.createElement("b");
    bold.textContent = "Fetch clips";
    hint.append(bold, " to get started.");
    // The queue being empty isn't the same as nothing having happened: a session that has saved clips
    // left them in the done list below, and without a pointer the page reads as a fresh start.
    if (state.done.length) {
      hint.append(" Anything you've saved is in ");
      const done = document.createElement("b");
      done.textContent = "Done this session";
      hint.append(done, " below.");
    }
  }

  elements.pagerPrev.onclick = () => applyPage(page - 1, true);
  elements.pagerNext.onclick = () => applyPage(page + 1, true);

  return {
    elements,
    render,
    setStatus,
    setCapNotice,
    setProgress,
    setLinksWaiting,
    setClipUrl,
    setClipSize,
    setBusy,
    setSaveButtonMode,
    setFetchButtonMode,
    setAllSelected,
    resetFilter,
    resetPage,
    revealGrid,
    onCollectionChange,
    onLinkAskAgain,
    onDoneAction,
    renderDone,
    setDoneOpen,
  };
}
