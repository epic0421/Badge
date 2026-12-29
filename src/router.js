// @ts-check

import { sendError, BodyTooLargeError } from "./http/helpers.js";
import { HEALTH_PATH } from "./routes/health.js";
import { createLogger } from "./log.js";

const log = createLogger("http");

/**
 * What every route is called with. One type because the router calls all of them identically, and a
 * handler that reads none of it (see `handleHealth`) is still written to the same shape.
 *
 * @typedef {(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, url: URL) => void | Promise<void>} Handler
 */

/**
 * The static handler, which is the one route that doesn't get the whole URL. A file lookup has no
 * use for a query string, so the router hands it the pathname and the wrapper adapts it.
 *
 * @typedef {(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse, pathname: string, search?: string) => void | Promise<void>} StaticHandler
 */

/**
 * Wraps one route's handler.
 *
 * Failures are answered in plain text, which is what the browser shows: main.js reads the
 * body of any non-OK reply with `response.text()` and puts it straight in the status line, so
 * a JSON envelope would just display as `{"error":"…"}`.
 *
 * @param {{ method: string, path: string, handler: Handler }} routeOptions
 */
function route({ method, path: routePath, handler }) {
  const fail = (/** @type {import("node:http").ServerResponse} */ response, /** @type {number} */ status, /** @type {string} */ message) =>
    sendError(response, status, message);

  /** @type {Handler} */
  return async function handle(request, response, url) {
    if (request.method !== method) {
      response.setHeader("allow", method);
      return fail(response, 405, "method not allowed");
    }

    try {
      await handler(request, response, url);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(response, 413, "body too large");

      log.error(`Request failed: ${method} ${routePath}`, { error });
      if (response.headersSent) response.destroy();
      else fail(response, 500, "internal error");
    }
  };
}

/**
 * Builds the request table. Every handler arrives as a function rather than as a module, so the
 * router can be assembled and tested without the routes' own dependencies.
 *
 * @param {{
 *   handleAdd: Handler,
 *   handleAddStatus: Handler,
 *   handleAddCancel: Handler,
 *   handleDownload: Handler,
 *   handleDownloadStatus: Handler,
 *   handleDownloadCancel: Handler,
 *   handleDraft: Handler,
 *   handleDraftStatus: Handler,
 *   handleFilenameSettings: Handler,
 *   handleFilenameSettingsStatus: Handler,
 *   handleQueue: Handler,
 *   handleHealth: Handler,
 *   serveStatic: StaticHandler,
 * }} handlers
 */
export function createRoutes({
  handleAdd,
  handleAddStatus,
  handleAddCancel,
  handleDownload,
  handleDownloadStatus,
  handleDownloadCancel,
  handleDraft,
  handleDraftStatus,
  handleFilenameSettings,
  handleFilenameSettingsStatus,
  handleQueue,
  handleHealth,
  serveStatic,
}) {
  /** @type {Map<string, Handler>} */
  const routes = new Map();
  /** path -> the methods it answers, for the `Allow` header of a wrong-method call. */
  /** @type {Map<string, string[]>} */
  const apiMethods = new Map();

  /** @param {string} method @param {string} routePath @param {{ handler: Handler }} options */
  const add = (method, routePath, options) => {
    routes.set(`${method} ${routePath}`, route({ method, path: routePath, ...options }));
    if (routePath === "*") return;
    const methods = apiMethods.get(routePath) ?? [];
    methods.push(method);
    apiMethods.set(routePath, methods);
  };

  add("POST", "/add", { handler: handleAdd });
  add("GET", "/add", { handler: handleAddStatus });
  add("DELETE", "/add", { handler: handleAddCancel });
  add("POST", "/download", { handler: handleDownload });
  add("GET", "/download", { handler: handleDownloadStatus });
  add("DELETE", "/download", { handler: handleDownloadCancel });
  add("GET", "/queue", { handler: handleQueue });
  add("POST", "/queue", { handler: handleQueue });
  add("DELETE", "/queue", { handler: handleQueue });
  add("GET", "/draft", { handler: handleDraftStatus });
  add("PUT", "/draft", { handler: handleDraft });
  add("GET", "/filename-settings", { handler: handleFilenameSettingsStatus });
  add("PUT", "/filename-settings", { handler: handleFilenameSettings });
  add("GET", HEALTH_PATH, { handler: handleHealth });

  /** @type {Handler} */
  const serve = (request, response, url) => serveStatic(request, response, url.pathname, url.search);
  add("GET", "*", { handler: serve });
  add("HEAD", "*", { handler: serve });

  return {
    /** The API paths in the table, so the access log can tell a request from a file lookup. */
    apiPaths: () => new Set(apiMethods.keys()),

    /** Runs the handler for this request, or answers 404 / 405. */
    /**
     * @param {import("node:http").IncomingMessage} request
     * @param {import("node:http").ServerResponse} response
     * @param {URL} url
     */
    async dispatch(request, response, url) {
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
