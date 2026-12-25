// @ts-check

export const MAX_NAME_BYTES = 255;
export const MAX_STEM_BYTES = 240;

export const MAX_FOLDER_SUFFIX_BYTES = 5;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** How many bytes `text` takes as UTF-8, which is what the filesystem counts. */
/** @param {string} text @returns {number} */
export function utf8Bytes(text) {
  return encoder.encode(text).length;
}

/**
 * Cuts `text` to at most `maxBytes` of UTF-8, never mid-character.
 *
 * Slicing by byte count isn't enough on its own: a cut landing inside a three-byte CJK character or
 * a surrogate pair leaves a lone surrogate behind, which survives into the filename as a replacement
 * character. So the cut walks back to the start of the character it broke into — a UTF-8 continuation
 * byte always looks like `10xxxxxx`.
 */
/** @param {string} text @param {number} maxBytes @returns {string} */
export function truncateToBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;

  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return decoder.decode(bytes.subarray(0, end));
}
