// @ts-check

import { makeElement } from "./dom.js";

/** Rows per page, in both lists. */
export const PAGE_SIZE = 12;

/**
 * @param {{ onPageChosen: (pages: HTMLDivElement, index: number) => void }} options
 */
export function createPagination({ onPageChosen }) {
  /**
   * Which page numbers to show, with `null` standing for an ellipsis.
   *
   * Always the first, the last, and the current page's two neighbours; the rest is folded. A thousand-
   * clip queue is 84 pages, and a control that listed them all is a wall of numbers you scan rather
   * than read — but "Page 7 of 84" with only Prev and Next means 7 presses to get anywhere.
   */
  /**
   * @param {number} current
   * @param {number} pageCount
   * @returns {(number | null)[]}
   */
  function pageSlots(current, pageCount) {
    const wanted = new Set([0, pageCount - 1, current - 2, current - 1, current, current + 1, current + 2]);
    /** @type {(number | null)[]} */
    const slots = [];
    let previous = -2;
    for (let index = 0; index < pageCount; index += 1) {
      if (!wanted.has(index)) continue;
      if (slots.length && index - previous > 1) slots.push(null);
      slots.push(index);
      previous = index;
    }
    return slots;
  }

  /**
   * @param {HTMLElement} nav
   * @param {HTMLParagraphElement} info
   * @param {HTMLButtonElement} prev
   * @param {HTMLButtonElement} next
   * @param {HTMLDivElement} pages
   * @param {number} shown
   * @param {number} total
   * @param {number} current
   */
  function renderPager(nav, info, prev, next, pages, shown, total, current) {
    const show = total > PAGE_SIZE;
    nav.hidden = !show;
    if (!show) return;
    const from = current * PAGE_SIZE;
    const pageCount = Math.ceil(total / PAGE_SIZE);
    info.textContent = `Page ${current + 1} of ${pageCount.toLocaleString("en-US")} · showing ${from + 1}\u2013${from + shown} of ${total.toLocaleString("en-US")}`;
    prev.disabled = current === 0;
    next.disabled = current >= pageCount - 1;

    pages.replaceChildren(
      ...pageSlots(current, pageCount).map((index) => {
        if (index === null) {
          const gap = makeElement("span", "pager-gap");
          gap.textContent = "\u2026";
          gap.setAttribute("aria-hidden", "true");
          return gap;
        }
        const button = makeElement("button", "btn-plain pager-page");
        button.type = "button";
        button.textContent = String(index + 1);
        button.setAttribute("aria-label", `Go to page ${index + 1}`);
        if (index === current) button.setAttribute("aria-current", "page");
        else button.onclick = () => onPageChosen(pages, index);
        return button;
      }),
    );
  }

  return { renderPager };
}
