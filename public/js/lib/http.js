// @ts-check

/** Maximum keepalive body budget; oversized writes omit the flag. */
export const KEEPALIVE_BODY_BUDGET_BYTES = 60_000;

/**
 * @typedef {{ status: number, value?: any, notFound?: boolean, message?: string }} JsonAnswer
 */

/**
 * Fetch JSON, distinguishing JSON, errors, 404, and network failure.
 *
 * @param {(url: string, init?: RequestInit) => Promise<Response>} fetchImpl
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<JsonAnswer | null>}
 */
export async function requestJson(fetchImpl, url, init) {  /** @type {Response} */
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return null;
    return null;
  }

  if (response.status === 404) return { status: 404, notFound: true };

  const text = await response.text().catch(() => "");
  if (!response.ok) return { status: response.status, message: text || `HTTP ${response.status}` };

  try {
    return { status: response.status, value: text ? JSON.parse(text) : {} };
  } catch {
    return { status: response.status, message: text || "The server did not answer with JSON." };
  }
}
