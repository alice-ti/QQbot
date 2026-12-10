import { parseMarkdownSpans } from './markdown-message-parser.js';
import type { MarkdownSpan } from './markdown-message-parser.js';

export interface MarkdownReplyChunk {
  content: string;
  sourceLength: number;
  plainText: boolean;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/** A deliberate Markdown subset: fenced code, links/images, inline code and
 * emphasis stay whole. Fences may gain presentation-only close/reopen lines.
 * sourceLength always counts consumed UTF-16 source, never those extra lines. */
export function splitMarkdownReply(
  content: string,
  maxLength: number,
  sourceOffset = 0,
): MarkdownReplyChunk[] {
  validate(content, maxLength, sourceOffset);
  const spans = parseMarkdownSpans(content);
  const chunks: MarkdownReplyChunk[] = [];
  let offset = sourceOffset;
  while (offset < content.length) {
    const chunk = nextChunk(content, spans, offset, maxLength, false)!;
    chunks.push(chunk);
    offset += chunk.sourceLength;
  }
  return chunks;
}

export function takeMarkdownStreamChunk(
  content: string,
  maxLength: number,
  sourceOffset = 0,
): MarkdownReplyChunk | undefined {
  validate(content, maxLength, sourceOffset);
  if (sourceOffset === content.length) return undefined;
  return nextChunk(
    content,
    parseMarkdownSpans(content),
    sourceOffset,
    maxLength,
    true,
  );
}

function nextChunk(
  source: string,
  spans: MarkdownSpan[],
  offset: number,
  maxLength: number,
  streaming: boolean,
): MarkdownReplyChunk | undefined {
  const first = spans.find((span) => span.end > offset)!;
  if (first.kind === 'fence')
    return fenceChunk(source, first, offset, maxLength, streaming);
  if (
    first.kind === 'inline' &&
    (!first.complete ||
      offset > first.start ||
      length(source.slice(offset, first.end)) > maxLength)
  ) {
    if (streaming && !first.complete) return undefined;
    const end = prefixEnd(source, offset, first.end, maxLength);
    return {
      content: source.slice(offset, end),
      sourceLength: end - offset,
      plainText: true,
    };
  }
  let available = maxLength;
  let end = offset;
  let boundary = offset;
  let boundaryRank = 0;
  for (const span of spans) {
    if (span.end <= offset) continue;
    if (span.kind === 'fence' || (span.kind === 'inline' && !span.complete))
      break;
    const start = Math.max(span.start, offset);
    const size = length(source.slice(start, span.end));
    if (span.kind === 'inline') {
      if (size > available) break;
      available -= size;
      end = span.end;
      if (boundaryRank < 1) {
        boundary = end;
        boundaryRank = 1;
      }
      continue;
    }
    const limit = prefixEnd(source, start, span.end, available);
    for (const { index, segment } of segmenter.segment(
      source.slice(start, limit),
    )) {
      const rank = boundaryPriority(segment);
      if (rank > 0 && rank >= boundaryRank) {
        boundary = start + index + segment.length;
        boundaryRank = rank;
      }
    }
    available -= length(source.slice(start, limit));
    end = limit;
    if (limit < span.end || available === 0) break;
  }
  if (end === offset)
    return streaming ? undefined : plainFallback(source, offset, maxLength);
  if (!streaming && end === source.length) boundary = end;
  if (boundary === offset) {
    if (streaming && length(source.slice(offset, end)) < maxLength)
      return undefined;
    boundary = end;
  }
  return {
    content: source.slice(offset, boundary),
    sourceLength: boundary - offset,
    plainText: false,
  };
}

function fenceChunk(
  source: string,
  span: MarkdownSpan,
  offset: number,
  maxLength: number,
  streaming: boolean,
): MarkdownReplyChunk | undefined {
  const fence = span.fence!;
  const opening = offset > span.start ? fence.opening : '';
  const entire = opening + source.slice(offset, span.end);
  if (span.complete && length(entire) <= maxLength) {
    // A closing marker at the current stream EOF may still grow or acquire
    // its line ending. Leave its original source untouched until that boundary
    // is stable; longer blocks can still emit earlier, synthetically closed code.
    if (streaming && !source.slice(fence.bodyEnd, span.end).endsWith('\n')) {
      return undefined;
    }
    return {
      content: entire,
      sourceLength: span.end - offset,
      plainText: false,
    };
  }
  const suffix = `\n${fence.marker}`;
  const budget = maxLength - length(opening) - length(suffix);
  const minimum = offset === span.start ? fence.bodyStart - offset : 0;
  let bodyEnd = fence.bodyEnd;
  if (streaming && !span.complete) {
    const lastLine = source.lastIndexOf('\n') + 1;
    const tail = source.slice(lastLine);
    if (
      tail &&
      new RegExp(
        `^ {0,3}${fence.marker[0]}{1,${fence.marker.length - 1}}[ \\t]*$`,
        'u',
      ).test(tail)
    ) {
      bodyEnd = lastLine;
    }
  }
  const end = budget > 0 ? prefixEnd(source, offset, bodyEnd, budget) : offset;
  if (end <= offset + minimum && streaming) return undefined;
  if (end <= offset + minimum)
    return plainFallback(source, offset, maxLength, span.end);
  const line = source.lastIndexOf('\n', end - 1) + 1;
  const safeEnd = line > offset + minimum ? line : end;
  const selected = source.slice(offset, safeEnd);
  const closing = selected.endsWith('\n') ? fence.marker : suffix;
  return {
    content: opening + selected + closing,
    sourceLength: safeEnd - offset,
    plainText: false,
  };
}

function plainFallback(
  source: string,
  offset: number,
  maxLength: number,
  limit = source.length,
): MarkdownReplyChunk {
  const end = prefixEnd(source, offset, limit, maxLength);
  return {
    content: source.slice(offset, end),
    sourceLength: end - offset,
    plainText: true,
  };
}

function prefixEnd(
  source: string,
  start: number,
  limit: number,
  budget: number,
): number {
  let end = start;
  let used = 0;
  for (const { segment } of segmenter.segment(source.slice(start, limit))) {
    const size = length(segment);
    if (used + size > budget) {
      if (end === start) {
        end += Array.from(segment).slice(0, budget).join('').length;
      }
      break;
    }
    used += size;
    end += segment.length;
  }
  return end;
}

function length(value: string): number {
  return Array.from(value).length;
}

function boundaryPriority(segment: string): number {
  if (segment.includes('\n')) return 4;
  if (/[。！？.!?；;]/u.test(segment)) return 3;
  return /\s/u.test(segment) ? 2 : 0;
}

function validate(content: string, maxLength: number, offset: number): void {
  if (!Number.isSafeInteger(maxLength) || maxLength <= 0)
    throw new Error('maxLength must be a positive integer');
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > content.length ||
    (offset > 0 &&
      /[\uD800-\uDBFF]/u.test(content[offset - 1]) &&
      /[\uDC00-\uDFFF]/u.test(content[offset] ?? ''))
  ) {
    throw new Error('sourceOffset must be a valid UTF-16 source boundary');
  }
}
