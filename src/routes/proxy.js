// GET /proxy?url=https://cdn.medal.tv/...  ->  streams that video back to the browser.
// Browsers can't download from medal's CDN directly (CORS), so we do it for them.
//
// This file only decides *which* way to serve the clip; the actual assembly of a plain or a
// split response lives in ../cdn/stream.js.

import { isAllowedVideoUrl, DisallowedRedirectError } from "../cdn/client.js";
import { MULTIPART_MIN_BYTES, passthrough, probeTotal, pipeMultipart } from "../cdn/stream.js";
import { createLogger, redactUrl } from "../log.js";

const log = createLogger("proxy");

/** A Range header we're willing to forward: "bytes=START-END", "bytes=START-", "bytes=-SUFFIX". */
const SAFE_RANGE = /^bytes=\d*-\d*$/;

export async function handleProxy(request, response, requestUrl) {
  const target = requestUrl.searchParams.get("url");
  if (!isAllowedVideoUrl(target)) {
    // A refusal here is either a probe or a Medal url whose host changed, and the two are worth
    // telling apart — so the rejected value is logged (without its signature) rather than dropped.
    log.warn("url refused", { url: redactUrl(target) });
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("url not allowed");
    return;
  }

  try {
    // Forward a well-formed Range header so a client can cheaply probe a file's total size.
    // Anything else (a multi-range request, or junk) is ignored and the whole file is served,
    // rather than being passed through to fetch() unchecked.
    const range = request?.headers?.range;
    if (typeof range === "string" && SAFE_RANGE.test(range)) {
      await passthrough(target, response, range);
      return;
    }

    // `size` is the clip's byte count, which the browser already knows from the bulk size
    // probe. Only big clips are worth splitting, so we skip the CDN round trip that confirms
    // it for everything else.
    const claimedSize = Number(requestUrl.searchParams.get("size")) || 0;
    if (claimedSize >= MULTIPART_MIN_BYTES) {
      const total = await probeTotal(target);
      if (total >= MULTIPART_MIN_BYTES) {
        await pipeMultipart(target, total, response);
        return;
      }
    }

    await passthrough(target, response);
  } catch (error) {
    if (error instanceof DisallowedRedirectError) {
      // The CDN bounced us off-host. That's a real problem worth logging, and the browser
      // needs to know the download failed rather than receiving a truncated file.
      log.error("rejected redirect while proxying", { url: redactUrl(target), error: error.message });
      if (!response.headersSent) {
        response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        response.end("upstream refused");
      } else {
        response.destroy();
      }
      return;
    }
    throw error;
  }
}
