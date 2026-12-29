// @ts-check

import { makeElement } from "./dom.js";
import { PAGE_SIZE, pageSlots } from "@shared/pagination.js";

export { PAGE_SIZE } from "@shared/pagination.js";

/**
 * @param {{ onPageChosen: (pages: HTMLDivElement, index: number) => void }} options
 */
export function createPagination({ onPageChosen }) {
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
