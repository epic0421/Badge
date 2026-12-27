// @ts-check

/**
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {string | null} [className]
 * @param {string} [text]
 * @returns {HTMLElementTagNameMap[T]}
 */
export function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** An inline stroke icon. Icons are decoration, so they're hidden from assistive tech. */
/** @param {string[]} pathData @param {number} [size] */
export function makeIcon(pathData, size = 16) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of pathData) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/**
 * A thumbnail url we're willing to put in an <img src>. `thumbnail` comes from Medal's API, so it's
 * untrusted: only an absolute http(s) url is used, anything else (a javascript: url, a data: url
 * that could carry script, or junk) gets no image at all.
 */
/** @param {unknown} url */
export function thumbnailUrl(url) {
  if (typeof url !== "string" || !url) return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

/**
 * @param {string} label
 * @param {string[]} pathData
 */
export function makeIconButton(label, pathData) {
  const button = document.createElement("button");
  button.type = "button";
  button.append(makeIcon(pathData, 16));
  button.setAttribute("aria-label", label);
  return button;
}
