// Asking the CDN how big a clip's file is.
//
// Medal's API doesn't report file sizes anywhere, so the only way to learn one is to ask the
// CDN. A 1-byte range request is the cheapest way to get a `content-range` header back without
// pulling the video down.

import { USER_AGENT } from "../config.js";

const PROBE_TIMEOUT_MS = 15_000;
// The CDN occasionally kills a concurrent HTTP/2 probe stream ("NGHTTP2_INTERNAL_ERROR"),
// and a swallowed failure would silently count that clip as 0 bytes and leave the collection
// total short. Probes are one byte, so retrying is nearly free — two extra tries almost
// always lands the size.
const PROBE_ATTEMPTS = 3;

/** A clip's file size in bytes, or 0 if the CDN won't say. */
export async function probeSize(videoUrl) {
  for (let attempt = 1; ; attempt++) {
    const bytes = await probeOnce(videoUrl);
    if (bytes || attempt >= PROBE_ATTEMPTS) return bytes;
    // Back off a little; the CDN resets are usually a brief reaction to concurrent load.
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
  }
}

async function probeOnce(videoUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  try {
    const upstream = await fetch(videoUrl, {
      headers: { "user-agent": USER_AGENT, range: "bytes=0-0" },
      redirect: "follow",
      signal: controller.signal,
    });
    // Never read the body, but do release the socket so the pool can be reused.
    await upstream.body?.cancel().catch(() => {});

    const total = /\/(\d+)\s*$/.exec(upstream.headers.get("content-range") || "");
    if (total) return Number(total[1]) || 0;

    // No range support: a plain content-length still tells us the size.
    return Number(upstream.headers.get("content-length")) || 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}
