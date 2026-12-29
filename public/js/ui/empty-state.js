// @ts-check

/**
 * @param {{
 *   elements: {
 *     emptyState: HTMLDivElement,
 *     emptyTitle: HTMLHeadingElement,
 *     emptyHint: HTMLParagraphElement,
 *     emptyExamples: HTMLUListElement
 *   },
 *   finishedIsVisible: () => boolean
 * }} options
 * @returns {(visibleCount: number, total: number) => void}
 */
export function createEmptyStateRenderer({ elements, finishedIsVisible }) {
  return (visibleCount, total) => {
    const filtered = total > 0 && visibleCount === 0;
    elements.emptyState.hidden = filtered ? false : total > 0 || finishedIsVisible();
    if (filtered) {
      elements.emptyTitle.textContent = "No clips match";
      elements.emptyHint.replaceChildren();
      elements.emptyHint.append("Clear the filter to see all ", String(total), " clip", total === 1 ? "" : "s", ".");
      elements.emptyExamples.hidden = true;
      elements.emptyState.classList.add("filtered");
      return;
    }
    elements.emptyExamples.hidden = false;
    elements.emptyState.classList.remove("filtered");
    elements.emptyTitle.textContent = "Your queue is empty";
    elements.emptyHint.textContent = "Paste a profile to add all of its clips, or paste clip links one per line. Downloads run on this machine, so you can close the tab once they start.";
  };
}
