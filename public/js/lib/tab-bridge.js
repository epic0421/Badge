// One connection to the server, shared by every tab in the browser.
//
// Each page used to hold its own long-lived `GET /status`. That's one socket per tab, and browsers
// cap how many a single origin may hold at once — Firefox's default is six (`network.http.
// max-persistent-connections-per-server`), so six open tabs spend the whole budget on doorbells and
// every ordinary request the page makes (a size probe, a metadata pass, even the HTML of a newly
// duplicated tab) queues behind them. The visible symptom is a duplicated tab that loads slowly and
// appears to have lost the download's status. Chromium's cap is higher, which is why it mostly
// doesn't show up there.
//
// So the tabs elect one leader, and only the leader holds the connection. It fans the bell out to its
// siblings over `BroadcastChannel`, which is in-process and costs no socket at all. Any number of
// tabs, one connection.
//
// `BroadcastChannel` is also the right reach for the collection: it's scoped to one browser, which is
// exactly the scope the server's collection is keyed to. A tab that changes the grid tells its
// siblings to re-read it; a second *browser* never hears it, and finds the same grid by asking the
// server instead. Both halves are needed — the channel makes a change instant, the server makes it
// survive a restart and reach a tab that opens later.
//
// Election rule: **the tab with the earliest boot time is the leader.** That's stable without any
// negotiation, because a tab that starts later always has a later boot time — so a newcomer can never
// steal the role, and a leader never has to defend it. The only thing to detect is a leader that
// vanished, which is what the heartbeat and the watchdog are for.
//
// Everything here is injectable (`broadcast`, `now`, `timer`) because the interesting failures are
// timing failures, and a test that waits four seconds for a heartbeat isn't a test anyone runs.

/** Channel name. Same-origin only, so no other site can post into it. */
export const TAB_CHANNEL = "badge.tabs";

// How long a newcomer waits for existing tabs to identify themselves before deciding it's alone.
// Long enough for a sibling's message to arrive on a busy main thread, short enough that a lone tab
// opens its connection almost immediately.
const CLAIM_WINDOW_MS = 250;
// A leader says it's alive this often.
const HEARTBEAT_MS = 4_000;
// A follower that hasn't heard from the leader in this long holds an election. Three beats, so one
// delayed frame on a stalled main thread doesn't cause a pointless reshuffle.
const LEADER_TIMEOUT_MS = HEARTBEAT_MS * 3;

/**
 * The bridge for this tab.
 *
 * @param channel         name of the BroadcastChannel
 * @param broadcast       BroadcastChannel constructor (injectable; absent means "no siblings")
 * @param now             clock, for boot time
 * @param timer           { set, clear } for the timers
 * @param onCollection    called when a sibling says the collection changed
 * @param onLeaderChanged called with whether this tab now owns the server connection
 */
export function createTabBridge({
  channel = TAB_CHANNEL,
  broadcast = globalThis.BroadcastChannel,
  now = () => Date.now(),
  // `setTimeout`/`clearTimeout` are globals, not methods of `globalThis` under those names, so the
  // default has to spell them out — `timer: globalThis` would look plausible and throw on boot.
  timer = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle) },
  claimWindowMs = CLAIM_WINDOW_MS,
  heartbeatMs = HEARTBEAT_MS,
  leaderTimeoutMs = LEADER_TIMEOUT_MS,
  onCollection = () => {},
  onLeaderChanged = () => {},
} = {}) {
  // Boot time doubles as identity: ordering by it is what makes the election rule work. `id` breaks a
  // tie and lets a tab recognise its own echoes.
  const started = now();
  const id = `${started.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let leader = false;
  let closed = false;
  let electionTimer = null;
  let heartbeatTimer = null;
  let watchdogTimer = null;
  /** Boot times of tabs heard from since the last election, so the lowest can be picked. */
  let peers = new Map();
  let bus = null;
  /**
   * Whoever is listening for server frames right now.
   *
   * One sink, fed two ways: the leader's own `EventSource`, or a sibling's relayed `bell`. That's the
   * point of routing it this way — a page's watch can't tell which side of the browser a bell came
   * from, so it can't start depending on it having come from the network.
   */
  let frameSink = null;
  /**
   * Watches that need to be told when this tab's role changes.
   *
   * Declared with the other state rather than beside `statusTransport`: the no-BroadcastChannel branch
   * below calls `setLeader` while this function's body is still running, and a `const` declared after
   * that point would still be in its temporal dead zone.
   */
  const leadershipListeners = new Set();

  const post = (message) => {
    if (!bus) return;
    try {
      bus.postMessage({ ...message, from: id, started });
    } catch {
      // A channel that has stopped (a torn-down context) only costs this tab its siblings; it still
      // talks to the server for itself.
    }
  };

  const stopTimer = (which) => {
    if (which === "election" && electionTimer !== null) {
      timer.clear(electionTimer);
      electionTimer = null;
    }
    if (which === "heartbeat" && heartbeatTimer !== null) {
      timer.clear(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (which === "watchdog" && watchdogTimer !== null) {
      timer.clear(watchdogTimer);
      watchdogTimer = null;
    }
  };

  function setLeader(value) {
    if (leader === value) return;
    leader = value;
    onLeaderChanged(leader);
    // A watch that started as a follower has no other way to learn it now holds the connection, and
    // a leader that was just promoted has no other reason to open one.
    for (const listener of leadershipListeners) listener();
  }

  /**
   * Whether this tab outranks `peer`, using the same rule the election applies.
   *
   * It has to be the *same* rule in both places. If the election broke a tie by id but the message
   * handler only compared boot times, two tabs with identical boot times would each conclude it led,
   * each re-assert on the other's announcement, and trade `claim` messages until the tab closed.
   */
  function outranks(peerId, peerStarted) {
    if (peerStarted !== started) return started < peerStarted;
    return id < peerId;
  }

  /**
   * Says "I'm still the leader", then schedules the next time to say it.
   *
   * Re-arming from inside the callback rather than using a repeating timer is deliberate: it means a
   * heartbeat that's suppressed (by `stopTimer`) can't come back, and it keeps the whole module to one
   * timer primitive. A heartbeat that fired only once would leave the leader silent after four seconds
   * and its siblings would hold an election every twelve — a reshuffle for nothing, forever.
   */
  function beat() {
    post({ type: "claim" });
    heartbeatTimer = timer.set(beat, heartbeatMs);
  }

  function becomeLeader() {
    stopTimer("election");
    stopTimer("watchdog");
    setLeader(true);
    stopTimer("heartbeat");
    beat();
  }

  /**
   * Stops leading, or starts watching a leader we've accepted.
   *
   * The watchdog is (re)armed either way: a follower must notice a leader that dies, and a tab that
   * stepped down because a senior sibling turned up must be able to notice *that* one dying too.
   */
  function stepDown() {
    stopTimer("heartbeat");
    setLeader(false);
    stopTimer("watchdog");
    watchdogTimer = timer.set(() => {
      watchdogTimer = null;
      holdElection();
    }, leaderTimeoutMs);
  }

  /**
   * Asks who's here, then elects the lowest-booted tab among those that answered.
   *
   * Called on boot, when a leader says goodbye, and when a leader's heartbeat goes quiet. The window
   * is what makes it safe to call from several tabs at once: everyone waits, everyone answers, and the
   * same rule picks the same winner everywhere — so there's never a second leader to reconcile.
   */
  function holdElection() {
    stopTimer("election");
    peers = new Map([[id, started]]);
    // Armed *before* asking, so a reply that arrives on the same tick as the `hello` is still counted.
    // Real delivery is asynchronous, but a handler that only works when it is would be a nasty thing to
    // discover in a browser.
    electionTimer = timer.set(() => {
      electionTimer = null;
      let winnerId = id;
      let winnerStarted = started;
      for (const [peerId, peerStarted] of peers) {
        if (peerStarted < winnerStarted || (peerStarted === winnerStarted && peerId < winnerId)) {
          winnerId = peerId;
          winnerStarted = peerStarted;
        }
      }
      if (winnerId === id) becomeLeader();
      else stepDown();
    }, claimWindowMs);
    post({ type: "hello" });
  }

  if (broadcast) {
    try {
      bus = new broadcast(channel);
    } catch {
      bus = null;
    }
  }

  if (bus) {
    bus.onmessage = (event) => {
      const message = event?.data;
      if (!message || message.from === id) return;
      // A tab that's tearing down must not answer a `hello`: it would be counted by its siblings'
      // elections and win one, leaving the browser with a leader that has no page behind it.
      if (closed) return;
      const { type, from, started: peerStarted } = message;
      if (typeof peerStarted !== "number") return;
      // Only recorded while an election is in flight. A peer list that accumulates forever is a list of
      // everyone who was ever here, and a tab that has since died would keep winning the election it's
      // no longer part of — leaving the browser with no leader at all.
      if (electionTimer !== null) peers.set(from, peerStarted);

      switch (type) {
        // A tab is asking who's here. Answer even when we're not the leader: the election needs to
        // see every tab present, not just the leader, or two tabs can each conclude they're alone.
        case "hello":
          post({ type: "here" });
          // A tab that outranks us leads, so we don't. Only reachable if clocks disagree or a tab
          // came back from the back/forward cache with its old boot time — worth handling, because
          // two leaders means two sockets, which is the whole thing this module exists to prevent.
          if (leader && !outranks(from, peerStarted)) stepDown();
          break;

        case "here":
          if (leader && !outranks(from, peerStarted)) stepDown();
          break;

        case "claim":
          if (!outranks(from, peerStarted)) {
            // It outranks us, so it leads. If we thought we led, we were wrong; if we'd already
            // accepted a leader, this beat is that leader saying it's still here — and `stepDown`
            // re-arms the watchdog, which is the only thing keeping it honest.
            stepDown();
          } else if (leader) {
            // We outrank it, so re-assert; it steps down on receiving this.
            post({ type: "claim" });
          }
          break;

        // Only a leader announces its own departure (see `close`), so a follower closing is silent
        // and costs nobody an election.
        case "leave":
          if (!leader) holdElection();
          break;

        case "bell":
          // A leader's relay. A leader never receives these (it's the only one that could send one to
          // itself, and it doesn't), so there's no double-delivery to guard against.
          if (!leader) frameSink?.(message.payload);
          break;

        case "collection":
          onCollection();
          break;
      }
    };

    holdElection();
  } else {
    // No BroadcastChannel (an old browser, or a context that refuses one): every tab holds its own
    // connection. That's the behaviour this replaces — correct, just expensive.
    setLeader(true);
  }

  /**
   * The transport `watchServerStatus` connects through.
   *
   * A leader opens the real `GET /status` and relays every frame to its siblings; a follower opens
   * nothing and is fed the leader's relays. Either way the caller sees one stream and doesn't care
   * which side of the browser it came from — which is what makes the watch's retry logic correct for
   * both without either side knowing about the other.
   *
   * `onLeadership` exists because a watch that started as a follower has no other way to learn it now
   * holds the connection: `EventSource` handles a dead socket, but nothing in the browser tells a
   * tab it has been promoted.
   */
  function statusTransport({ url = "/status", eventSource: EventSourceImpl = globalThis.EventSource } = {}) {
    return {
      isLeader: () => leader,
      onLeadership(listener) {
        leadershipListeners.add(listener);
        return () => leadershipListeners.delete(listener);
      },
      connect(onFrame) {
        frameSink = onFrame;
        if (!leader) return { close: () => (frameSink = null) };
        if (!EventSourceImpl) return { close: () => (frameSink = null) };

        let source = null;
        try {
          source = new EventSourceImpl(url);
        } catch {
          return { close: () => (frameSink = null) };
        }
        source.onmessage = (event) => {
          let payload;
          try {
            payload = JSON.parse(event.data);
          } catch {
            return;
          }
          // Delivered locally first: the leader is a tab too, and its own watch shouldn't wait on a
          // round trip through the channel to hear what it just read.
          onFrame(payload);
          post({ type: "bell", payload });
        };
        // EventSource reconnects by itself, so there's nothing to do here but let it.
        source.onerror = () => {};
        return {
          close: () => {
            if (frameSink === onFrame) frameSink = null;
            source?.close();
          },
        };
      },
    };
  }

  return {
    statusTransport,
    /** Says "the grid changed, come and look" — to this browser's tabs only. */
    announceCollection() {
      post({ type: "collection" });
    },
    isLeader: () => leader,
    /** How many tabs this tab has heard from. For tests. */
    peerCount: () => peers.size,
    close() {
      // Announce the departure *before* standing down, so the message is only sent by a tab that was
      // actually the leader — a follower closing shouldn't cost its siblings an election.
      //
      // `closed` is set first, before the announcement, because the announcement makes every sibling
      // hold an election, and an election asks who's here. Answering that would put a tab that's on its
      // way out back into the peer list — and the earliest-booted tab leaving is exactly the case where
      // it would then win the election it just left, and nobody would take the socket.
      closed = true;
      if (leader) post({ type: "leave" });
      stopTimer("election");
      stopTimer("heartbeat");
      stopTimer("watchdog");
      setLeader(false);
      frameSink = null;
      try {
        bus?.close();
      } catch {}
      bus = null;
    },
  };
}
