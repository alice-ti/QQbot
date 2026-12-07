export const DEFAULT_QQ_MESSAGE_CHUNK_SIZE = 1_000;

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/**
 * The default is an application budget, not a documented QQ maximum.
 * Prefer paragraph, line, sentence and word boundaries in the latter half of
 * each chunk. Preserve graphemes where they fit and never split surrogate pairs.
 */
export function splitMessageContent(
  content: string,
  maxLength = DEFAULT_QQ_MESSAGE_CHUNK_SIZE,
): string[] {
  if (!Number.isSafeInteger(maxLength) || maxLength <= 0) {
    throw new Error('maxLength must be a positive integer');
  }
  if (!content) return [];

  const characters = Array.from(segmenter.segment(content), ({ segment }) =>
    Array.from(segment).length <= maxLength ? [segment] : Array.from(segment),
  ).flat();
  const lengths = characters.map((character) => Array.from(character).length);
  const chunks: string[] = [];
  let offset = 0;

  while (offset < characters.length) {
    let end = offset;
    let length = 0;
    while (end < characters.length && length + lengths[end] <= maxLength) {
      length += lengths[end];
      end += 1;
    }
    if (end === characters.length) {
      chunks.push(characters.slice(offset).join(''));
      break;
    }

    const boundaries = [0, 0, 0, 0];
    let candidateLength = 0;
    for (let index = offset; index < end; index += 1) {
      candidateLength += lengths[index];
      if (candidateLength < maxLength / 2) continue;
      const character = characters[index];
      if (character.includes('\n')) {
        const paragraph = characters[index - 1]?.includes('\n');
        boundaries[paragraph ? 0 : 1] = index + 1;
      } else if (/[。！？.!?；;]/u.test(character)) {
        boundaries[2] = index + 1;
      } else if (/\s/u.test(character)) {
        boundaries[3] = index + 1;
      }
    }

    const splitAt = boundaries.find((boundary) => boundary > 0) ?? end;
    chunks.push(characters.slice(offset, splitAt).join(''));
    offset = splitAt;
  }

  return chunks;
}
