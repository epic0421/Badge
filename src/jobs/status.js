// The doorbell: tells every page that's watching that a save has started or stopped.
//
// A page can find out about a save on its own — `GET /download` answers "what's running?" — but only
// at a moment it chooses. That's fine for a page that's loading, and useless for one that's already
// open and idle: nothing about its own state changes when another tab starts a batch, so it has no
// moment to choose. It would have to ask again on a timer, which is either laggy or chatty.
//
// So the server pushes instead. Every page holds one long-lived `GET /status` open, and the save
// store rings it whenever a batch opens or closes. The payload is deliberately a doorbell rather
// than a description — just whether a save is running — because the page then fetches the real
// thing over the endpoint it already speaks (`GET /download`), which is the one place the snapshot,
// the live events and the closing summary are all defined.
//
// Notably absent is the job's id. A bare `GET /download` already attaches to whichever save is
// running, so the page has no use for it — and publishing it here would be a real change in
// posture: stopping a batch requires its id, which is unguessable and otherwise never leaves the
// server (see docs/security.md). Announcing "a save is running" to a network the port is already
// exposed to is one thing; handing that network the means to cancel the save is another.
//
// Only saves are announced. A profile scrape is different work with different rules: several run at
// once, and which one a page may cancel is a fact about that page rather than about the job (see
// `ownsScrape` in ../../public/js/main.js). Mirroring those across tabs is a separate decision.
//
// Server-sent events rather than another ndjson stream because the browser's `EventSource` reconnects
// by itself after a dropped connection — which matters here, since this is the channel that tells a
// page about work it would otherwise never notice.

// A page holds this connection open for as long as it's open, so the count tracks open tabs rather
// than anything transient. The limit is here because `GET /status` takes no job and no body: unlike
// every other endpoint, a scripted client can open one of these cheaply and indefinitely.
export const MAX_STATUS_CLIENTS = 64;

// Long-lived connections die quietly in the middle of proxies and NAT tables that have decided
// nothing has happened. A comment line keeps the socket busy and is ignored by EventSource.
const KEEPALIVE_MS = 25_000;

/**
 * The channel over which saves are announced.
 *
 * `hasRunning` says whether a save is in flight. It's passed in rather than imported so this stays a
 * plain part with no view of any particular job store — and so the doorbell can't drift from what
 * `GET /download` would answer a moment later.
 */
export function createStatusChannel({ hasRunning }) {
  const clients = new Set();
  let keepalive = null;

  /** The one fact every client is kept current on: whether there's a save to go and look at. */
  function state() {
    return { running: hasRunning() };
  }

  function send(response, payload) {
    if (response.writableEnded) return;
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  /** Rings the bell. Called when a save is registered or closes out. */
  function notify() {
    if (!clients.size) return;
    const payload = state();
    for (const response of clients) send(response, payload);
  }

  /**
   * Adds `response` to the channel and immediately tells it the current state.
   *
   * That opening line is what makes a page's own boot probe a backstop rather than the only path: a
   * tab that connects a moment after a save started learns about it without having asked first.
   */
  function subscribe(response) {
    clients.add(response);
    // The connection is the client's to close, and both events mean the same thing here: the socket
    // is gone, and writing to it next time would throw.
    const drop = () => {
      clients.delete(response);
      if (!clients.size) stopKeepalive();
    };
    response.on("close", drop);
    response.on("finish", drop);

    send(response, state());
    startKeepalive();
  }

  function startKeepalive() {
    keepalive ??= setInterval(() => {
      for (const response of clients) {
        if (!response.writableEnded) response.write(": keepalive\n\n");
      }
    }, KEEPALIVE_MS).unref();
  }

  function stopKeepalive() {
    if (!keepalive) return;
    clearInterval(keepalive);
    keepalive = null;
  }

  return {
    subscribe,
    notify,
    /** How many pages are listening. For tests and for the limit. */
    clientCount: () => clients.size,
    /** Test hook: drop every client and stop the timer. */
    reset: () => {
      clients.clear();
      stopKeepalive();
    },
  };
}
