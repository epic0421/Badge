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

import { titleCase } from "../lib/filename.js";
import { matchesFilter, parseFilter } from "../lib/filter.js";
import { medalPageUrl } from "@shared/medal-links.js";
import { MAX_CARDS } from "@shared/collection-limit.js";
import { isDownloaded, downloadable, skipDownloaded } from "../app/downloaded.js";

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
    retryFailedButton: document.getElementById("retry-failed"),
    selectAllWrap: document.getElementById("select-all-wrap"),
    selectAll: document.getElementById("select-all"),
    skipDownloadedWrap: document.getElementById("skip-downloaded-wrap"),
    skipDownloadedBox: document.getElementById("skip-downloaded"),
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

  function setStatus(message) {
    elements.statusText.textContent = message;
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
   * Shows or hides the "Retry N failed" button.
   *
   * `count` is the number of clips worth trying again; anything falsy hides the button. It lives beside
   * the status line rather than inside it because `setStatus` overwrites the status text wholesale, which
   * would wipe out a button placed there.
   */
  function setRetryButton(count) {
    const button = elements.retryFailedButton;
    if (!button) return;
    if (!count) {
      button.hidden = true;
      button.textContent = "";
      return;
    }
    button.hidden = false;
    button.textContent = `Retry ${count} failed`;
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
  // Whether downloaded clips are held out of the next save. Cached from the preference at load so a
  // grid of thousands doesn't read web storage per card; `refreshDownloadedState` keeps it in step.
  let skip = skipDownloaded();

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
    card.checkbox.disabled = boxDisabled(clip);
    card.checkbox.checked = boxChecked(clip);
    card.cardEl.classList.toggle("downloaded", isDownloaded(clip));
    card.cardEl.classList.toggle("selected", boxChecked(clip));
  }

  // A downloaded clip held out of the next save (skip on) shows its box unchecked and disabled: it
  // won't be downloaded, so a ticked box would be a lie. Its `selected` field is left alone — untick
  // the skip and the box lights back up with whatever it was, so a re-download is one click away.
  const boxDisabled = (clip) => busy || (isDownloaded(clip) && skip);
  const boxChecked = (clip) => (isDownloaded(clip) && skip ? false : clip.selected !== false);

  /**
   * Repaints every card and re-syncs the header after "Skip downloaded" flips.
   *
   * The new value is handed in rather than re-read per card: the flip touches every downloaded card's
   * checkbox, and a five-thousand-card grid shouldn't pay five thousand web-storage reads to find out.
   */
  function refreshDownloadedState(skipNow) {
    skip = skipNow;
    for (const clip of cards.keys()) paintCard(clip);
    syncSelection();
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
    checkbox.checked = boxChecked(clip);
    checkbox.disabled = boxDisabled(clip);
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

    // Clicking anywhere on the tile toggles selection, except on its own controls. A downloaded clip
    // held out of the next save is inert — its box is disabled, and the tile shouldn't do the one
    // thing the box refuses to.
    card.onclick = (event) => {
      if (busy || boxDisabled(clip) || event.target === checkbox || event.target.closest(".remove")) return;
      setSelected(!checkbox.checked);
    };

    const thumbWrap = makeElement("div", "thumb-wrap");
    thumbWrap.append(checkbox, thumbnail, removeButton);

    const meta = makeElement("div", "card-meta");
    if (clip.game) meta.append(makeElement("span", "chip game", titleCase(clip.game)));
    if (clip.username) meta.append(makeElement("span", "chip", clip.username));
    // A clip already on disk says so, so the user can see what a second "Download" would skip. The
    // title is the file it was written as — the one fact about the save nothing else can recover.
    if (isDownloaded(clip)) {
      const badge = makeElement("span", "chip downloaded", "Downloaded");
      badge.title = `Saved as ${clip.savedAs}`;
      meta.append(badge);
    }

    const sizeEl = makeElement("span", "clip-size", clip.sizeBytes ? formatBytes(clip.sizeBytes) : "");
    const dateEl = makeElement("span", "clip-date", formatDate(clip.date));
    // A clip whose video link hasn't come in yet (see ../app/links.js). The card is still selectable
    // — the download re-resolves anything still missing — so this is a status, not a warning.
    const linkEl = makeElement("span", "clip-link-state", linkStateText(clip));
    paintLinkState(linkEl, clip);

    const foot = makeElement("div", "card-foot");
    // Size and date read as one line ("44 MB · 1/17/2022"). The size arrives after the card is
    // built (it's probed asynchronously), so the dot is always present when there's a date and
    // simply hidden by CSS (`.clip-size:empty + .clip-sep`) until the size lands.
    foot.append(sizeEl);
    if (dateEl.textContent) foot.append(makeElement("span", "clip-sep", "·"), dateEl);
    foot.append(linkEl);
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
      foot.append(retry);
    }

    const body = makeElement("div", "card-body");
    body.append(makeTitle(clip), meta, foot);

    card.append(thumbWrap, body);

    cards.set(clip, {
      cardEl: card,
      removeButton,
      checkbox,
      thumbnail,
      sizeEl,
      linkEl,
    });
    paintCard(clip); // reflect the busy lock on the fresh card
    return card;
  }

  /** "N clips · total size" line, counting only the selected clips (and only sizes we've probed). */
  function updateSummary() {
    const total = state.clips.length;
    // The cap notice outlives the status line, so this is where it gets taken away: once the grid is
    // back under the ceiling, whatever the user removed has made the warning stale. It's only hidden on
    // that condition — never on a passing render — so it can't be erased by the next thing the page
    // draws, which is the whole reason it isn't a status message. Checked before the empty-grid return
    // below, because clearing the collection is one of the ways the grid drops under the cap.
    if (total < MAX_CARDS) setCapNotice(0);
    if (total === 0) {
      elements.summaryText.textContent = "Nothing added yet";
      return;
    }

    // The clips a save would actually take: what's ticked, minus the downloaded ones while the skip is
    // on. This is the number the "Download" button counts, so the two have to agree.
    const selected = state.clips.filter((clip) => clip.selected !== false);
    const chosen = downloadable(selected, skip);
    const count = chosen.length;

    // Sum only the sizes we've actually probed (an unknown size counts as 0).
    const sizeOf = (list) => list.reduce((sum, clip) => sum + (clip.sizeBytes || 0), 0);
    const selectedSize = sizeOf(chosen);
    const totalSize = sizeOf(state.clips);

    // A trailing "+" hints the totals may still grow while any clip is being probed;
    // once every clip is probed the numbers are final, so the line always settles.
    const plus = state.clips.some((clip) => !clip.sizeProbed) ? "+" : "";

    // "N/M" reads as "N of M clips will be saved", where M is everything on the grid. The downloaded
    // count is spelled out so the gap between N and M isn't a mystery.
    const downloaded = state.clips.filter(isDownloaded).length;
    const downloadedNote = skip && downloaded ? ` · ${downloaded} already downloaded` : "";
    const countText = `${count}/${total} clip${total === 1 ? "" : "s"}`;
    // When the skip is the *whole* reason there's nothing to download, say so. Without this the line
    // reads "0/12 clips", the Download button sits disabled, and the only control that explains why is
    // a checkbox up in the header the user hasn't looked at. It's deliberately narrow: it needs
    // something ticked (`selected.length`) and every ticked clip held back by the skip
    // (`chosen === 0`), so a grid where the user simply unticked everything keeps the plain count —
    // "tick something" is the right advice for that, and this sentence would be wrong.
    const skipNote =
      skip && selected.length > 0 && count === 0
        ? " — everything ticked is already downloaded, so untick Skip downloaded to save it again"
        : "";
    if (totalSize === 0) {
      // Nothing probed yet — just the selection count.
      elements.summaryText.textContent = `${countText}${downloadedNote}${skipNote}`;
    } else {
      elements.summaryText.textContent = `${countText} · ${formatBytes(selectedSize)} / ${formatBytes(totalSize)}${plus}${downloadedNote}${skipNote}`;
    }
  }

  // Reflect selection in the header: select-all box state + the save button label/enabled.
  // While a save runs (cancel mode) the button is owned by setSaveButtonMode, so we skip it.
  function syncSelection() {
    const total = state.clips.length;
    const selected = state.clips.filter((clip) => clip.selected !== false);

    // The select-all box describes the clips on screen, because that's the only thing it can act
    // on — ticking it while filtered must not silently change hidden clips. The summary line and
    // the save button still describe the whole collection, since hidden clips do get downloaded.
    // It reads the *displayed* box state, so downloaded clips held out of the next save don't leave
    // the box stuck indeterminate over a page of tiles that all look unchecked.
    const visible = visibleClips();
    const selectable = visible.filter((clip) => !boxDisabled(clip));
    const visibleSelected = selectable.filter((clip) => clip.selected !== false).length;

    updateSummary();
    elements.selectAllWrap.hidden = total === 0;
    // The skip box only earns its place once something on the grid has actually been saved — before
    // that it's a control with nothing to do. Its checked state mirrors the preference so a second tab
    // (or a reload) shows the same setting the first one chose.
    const downloadedCount = state.clips.filter(isDownloaded).length;
    elements.skipDownloadedWrap.hidden = downloadedCount === 0;
    elements.skipDownloadedBox.checked = skip;
    // The clear-collection button only makes sense once there's a collection to clear, so it
    // appears and disappears with the select-all box.
    elements.clearCollectionButton.hidden = total === 0;
    elements.selectAll.checked = selectable.length > 0 && visibleSelected === selectable.length;
    elements.selectAll.indeterminate = visibleSelected > 0 && visibleSelected < selectable.length;
    elements.selectAll.disabled = busy; // selections are frozen while a save runs

    if (saveMode === "cancel") return;

    // The button counts what a save would take — ticked clips minus the downloaded ones the skip holds
    // back — so it agrees with the summary line rather than offering to re-save what's already on disk.
    const chosen = downloadable(selected, skip).length;
    const all = chosen === total;
    elements.saveLabel.textContent = all ? "Download all" : `Download ${chosen} selected`;
    elements.saveButton.disabled = chosen === 0 || busy;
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
    // Ticking "Select all" while "Skip downloaded" is on leaves the downloaded clips alone — the box
    // means "everything I don't already have". Unticking still clears everything, so nothing is left
    // selected behind the scenes.
    const changed = visibleClips().filter((clip) => !selected || !boxDisabled(clip));
    for (const clip of changed) clip.selected = selected;
    for (const [clip, card] of cards) {
      card.checkbox.checked = boxChecked(clip);
      card.cardEl.classList.toggle("selected", boxChecked(clip));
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

  /** Move to page `n` (clamped) and redraw; `scroll` brings the grid back into view. */
  function applyPage(n, scroll) {
    const pageCount = Math.max(1, Math.ceil(visibleClips().length / PAGE_SIZE));
    page = Math.min(Math.max(n, 0), pageCount - 1);
    render();
    if (scroll) elements.clipsList.scrollIntoView({ behavior: "smooth", block: "start" });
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
    title.textContent = "Nothing here yet";
    hint.replaceChildren();
    hint.append("Drop your links above and press ");
    const bold = document.createElement("b");
    bold.textContent = "Fetch clips";
    hint.append(bold, " to get started.");
  }

  elements.pagerPrev.onclick = () => applyPage(page - 1, true);
  elements.pagerNext.onclick = () => applyPage(page + 1, true);

  return {
    elements,
    render,
    setStatus,
    setRetryButton,
    setCapNotice,
    setProgress,
    refreshDownloadedState,
    setLinksWaiting,
    setClipUrl,
    setClipSize,
    setBusy,
    setSaveButtonMode,
    setFetchButtonMode,
    setAllSelected,
    resetFilter,
    resetPage,
    onCollectionChange,
    onLinkAskAgain,
  };
}
