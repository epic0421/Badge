// The request table: one place that says which method+path runs which handler.
//
// A chain of `if` statements in the request handler would mean every route had to remember to check
// its own method, and a typo in one path would silently fall through to the static handler. A table
// makes the server's surface explicit — and lets the router enforce the things every route needs
// (method checks, oversized bodies, error shapes) in one place.

import { sendError, BodyTooLargeError } from "./http/helpers.js";
import { createLogger } from "./log.js";

const log = createLogger("http");

/**
 * Wraps one route's handler.
 *
 * Failures are answered in plain text, which is what the browser shows: main.js reads the
 * body of any non-OK reply with `response.text()` and puts it straight in the status line, so
 * a JSON envelope would just display as `{"error":"…"}`.
 */
function route({ method, path: routePath, handler }) {
  const fail = (response, status, message) => sendError(response, status, message);

  return async function handle(request, response, url) {
    if (request.method !== method) {
      response.setHeader("allow", method);
      return fail(response, 405, "method not allowed");
    }

    try {
      await handler(request, response, url);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(response, 413, "body too large");

      // Anything else that escapes a handler is our bug or Medal's, never something to show
      // the user: log the detail, answer with a fixed sentence.
      log.error(`${method} ${routePath} failed`, { error });
      if (response.headersSent) response.destroy();
      else fail(response, 500, "internal error");
    }
  };
}

export function createRoutes({
  handleAdd,
  handleAddStatus,
  handleAddCancel,
  handleProfile,
  handleProfileStatus,
  handleProfileCancel,
  handleLookup,
  handleLookupStatus,
  handleLookupCancel,
  handleSizes,
  handleSizesStatus,
  handleSizesCancel,
  handleResolve,
  handleDownload,
  handleDownloadStatus,
  handleDownloadCancel,
  handleLinks,
  handleLinksStatus,
  handleLinksCancel,
  handleDraft,
  handleDraftStatus,
  handleFilenameSettings,
  handleFilenameSettingsStatus,
  handleQueue,
  serveStatic,
}) {
  const routes = new Map();
  /** path -> the methods it answers, for the `Allow` header of a wrong-method call. */
  const apiMethods = new Map();

  const add = (method, routePath, options) => {
    routes.set(`${method} ${routePath}`, route({ method, path: routePath, ...options }));
    if (routePath === "*") return;
    if (!apiMethods.has(routePath)) apiMethods.set(routePath, []);
    apiMethods.get(routePath).push(method);
  };

  // "Fetch" is one job the server owns: pasted links go in, a queue comes out, and every stage of
  // the pipeline between them runs on the server's clock. Addressed three ways like the rest.
  add("POST", "/add", { handler: handleAdd });
  add("GET", "/add", { handler: handleAddStatus });
  add("DELETE", "/add", { handler: handleAddCancel });
  // A profile read is a job the server owns (so a reload can resume it), addressed three ways.
  add("POST", "/profile", { handler: handleProfile });
  add("GET", "/profile", { handler: handleProfileStatus });
  add("DELETE", "/profile", { handler: handleProfileCancel });
  // Scraping a paste is a job the server owns, so it's addressed three ways too: the clips it earns
  // are written into the stored grid as they land, which is what makes them outlive the tab.
  add("POST", "/lookup", { handler: handleLookup });
  add("GET", "/lookup", { handler: handleLookupStatus });
  add("DELETE", "/lookup", { handler: handleLookupCancel });
  // So is the size pass, for the same reason: a size costs a CDN round trip, and a reload used to
  // buy the ones it had already paid for all over again.
  add("POST", "/sizes", { handler: handleSizes });
  add("GET", "/sizes", { handler: handleSizesStatus });
  add("DELETE", "/sizes", { handler: handleSizesCancel });
  add("POST", "/resolve", { handler: handleResolve });
  // Filling in disguised clips is a job the server owns, so it's addressed three ways too: the urls
  // it earns are written into the stored grid as they land, which is what makes them outlive the tab.
  add("POST", "/links", { handler: handleLinks });
  add("GET", "/links", { handler: handleLinksStatus });
  add("DELETE", "/links", { handler: handleLinksCancel });
  // A download is a job the server owns, so it's addressed three ways: start it, watch it, stop it.
  add("POST", "/download", { handler: handleDownload });
  add("GET", "/download", { handler: handleDownloadStatus });
  add("DELETE", "/download", { handler: handleDownloadCancel });
  // The queue, one per instance: read it, change it with an operation, or empty both its lists.
  add("GET", "/queue", { handler: handleQueue });
  add("POST", "/queue", { handler: handleQueue });
  add("DELETE", "/queue", { handler: handleQueue });
  // The links box's text, one per instance. `PUT` because it replaces the whole string; there's
  // nothing to append to a draft and nothing to delete but writing "".
  add("GET", "/draft", { handler: handleDraftStatus });
  add("PUT", "/draft", { handler: handleDraft });
  // The filename template, one per instance and the only thing written to disk. `PUT` for the same
  // reason as the draft: it replaces the whole object, and the page sends it on a debounce.
  add("GET", "/filename-settings", { handler: handleFilenameSettingsStatus });
  add("PUT", "/filename-settings", { handler: handleFilenameSettings });

  // The catch-all is a file lookup, so a wrong method on it is a 405 rather than a 404.
  const serve = (request, response, url) => serveStatic(request, response, url.pathname);
  add("GET", "*", { handler: serve });
  add("HEAD", "*", { handler: serve });

  return {
    /** The API paths in the table, so the access log can tell a request from a file lookup. */
    apiPaths: () => new Set(apiMethods.keys()),

    /** Runs the handler for this request, or answers 404 / 405. */
    async dispatch(request, response, url) {
      // A known API path with the wrong method should say so rather than fall through to the
      // file lookup and report "not found" — that's what tells a developer they forgot the POST.
      const exact = routes.get(`${request.method} ${url.pathname}`);
      if (exact) return exact(request, response, url);

      const allowed = apiMethods.get(url.pathname);
      if (allowed) {
        response.setHeader("allow", allowed.join(", "));
        return sendError(response, 405, "method not allowed");
      }

      const fallback = routes.get(`${request.method} *`);
      if (fallback) return fallback(request, response, url);

      return sendError(response, 404, "not found");
    },
  };
}
