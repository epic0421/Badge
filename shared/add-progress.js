// @ts-check

/**
 * Build the add job's status and progress from one normalized snapshot.
 *
 * @param {{
 *   phase: string,
 *   urlsTotal: number,
 *   urlsPending: number,
 *   sizesTotal: number,
 *   sizesPending: number,
 *   added: number
 * }} input
 * @returns {{ status: string, caption: string, fraction: number | "indeterminate" }}
 */
export function buildAddProgress({ phase, urlsTotal, urlsPending, sizesTotal, sizesPending, added }) {
  if (phase === "resolving" || phase === "sizing") {
    const label = phase === "resolving" ? "Looking up clip links" : "Checking file sizes";
    const total = phase === "resolving" ? urlsTotal : sizesTotal;
    const pending = phase === "resolving" ? urlsPending : sizesPending;
    const done = Math.max(0, total - pending);
    return {
      status: `${label}…`,
      caption: `${label} ${done} of ${total} · running on the server, safe to close this tab`,
      fraction: total > 0 && done > 0 ? done / total : "indeterminate",
    };
  }

  return {
    status: `Reading Medal links… ${added} clip${added === 1 ? "" : "s"} so far`,
    caption: "Medal's pages are still arriving — a profile's feed has no length, so there's no total to fill against yet",
    fraction: "indeterminate",
  };
}
