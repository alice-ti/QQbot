export interface MarkdownFence {
  opening: string;
  marker: string;
  bodyStart: number;
  bodyEnd: number;
}

export interface MarkdownSpan {
  start: number;
  end: number;
  kind: 'text' | 'inline' | 'fence';
  complete: boolean;
  fence?: MarkdownFence;
}

export function parseMarkdownSpans(source: string): MarkdownSpan[] {
  const spans: MarkdownSpan[] = [];
  let textStart = 0;
  let index = 0;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += Math.min(2, source.length - index);
      continue;
    }
    const span = fenceAt(source, index) ?? inlineAt(source, index);
    if (!span) {
      index += String.fromCodePoint(source.codePointAt(index)!).length;
      continue;
    }
    if (textStart < index)
      spans.push({
        start: textStart,
        end: index,
        kind: 'text',
        complete: true,
      });
    spans.push(span);
    index = span.end;
    textStart = index;
  }
  if (textStart < source.length)
    spans.push({
      start: textStart,
      end: source.length,
      kind: 'text',
      complete: true,
    });
  return spans;
}

function fenceAt(source: string, start: number): MarkdownSpan | undefined {
  if (start > 0 && source[start - 1] !== '\n') return undefined;
  const opening = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/u.exec(
    source.slice(start),
  );
  if (!opening || (opening[2][0] === '`' && opening[3].includes('`')))
    return undefined;
  const bodyStart = start + opening[0].length;
  if (!opening[0].endsWith('\n')) {
    return { start, end: source.length, kind: 'inline', complete: false };
  }
  const marker = opening[2];
  const closing = new RegExp(
    `^ {0,3}${marker[0]}{${marker.length},}[ \\t]*(?:\\r?\\n|$)`,
    'gmu',
  );
  closing.lastIndex = bodyStart;
  const match = closing.exec(source);
  return {
    start,
    end: match ? match.index + match[0].length : source.length,
    kind: 'fence',
    complete: !!match,
    fence: {
      opening: opening[0],
      marker,
      bodyStart,
      bodyEnd: match?.index ?? source.length,
    },
  };
}

function inlineAt(source: string, start: number): MarkdownSpan | undefined {
  const character = source[start];
  if (character === '[' || (character === '!' && source[start + 1] === '[')) {
    return linkAt(source, start);
  }
  if (character === '`') return codeAt(source, start);
  if (!'*_~'.includes(character)) return undefined;
  const run = new RegExp(`^[${character}]+`, 'u').exec(source.slice(start))![0];
  const marker =
    character === '~' ? '~~' : run.slice(0, Math.min(3, run.length));
  if (
    (character === '~' && run.length !== 2) ||
    /\s/u.test(source[start + marker.length] ?? ' ')
  )
    return undefined;
  if (
    character === '*' &&
    marker.length === 1 &&
    /\d/u.test(source[start - 1] ?? '') &&
    /\d/u.test(source[start + 1] ?? '')
  )
    return undefined;
  if (
    character === '_' &&
    /[\p{L}\p{N}]/u.test(source[start - 1] ?? '') &&
    /[\p{L}\p{N}]/u.test(source[start + run.length] ?? '')
  )
    return undefined;
  const end = closingInline(source, start + marker.length, marker);
  return {
    start,
    end: end ?? source.length,
    kind: 'inline',
    complete: end !== undefined,
  };
}

function codeAt(source: string, start: number): MarkdownSpan {
  const marker = /^`+/u.exec(source.slice(start))![0];
  let index = source.indexOf(marker, start + marker.length);
  while (index >= 0) {
    if (source[index - 1] !== '`' && source[index + marker.length] !== '`') {
      return {
        start,
        end: index + marker.length,
        kind: 'inline',
        complete: true,
      };
    }
    index = source.indexOf(marker, index + marker.length);
  }
  return { start, end: source.length, kind: 'inline', complete: false };
}

function closingInline(
  source: string,
  start: number,
  marker: string,
): number | undefined {
  let index = start;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === '`') {
      const code = codeAt(source, index);
      if (!code.complete) return undefined;
      index = code.end;
      continue;
    }
    if (source[index] === '[') {
      const link = linkAt(source, index);
      if (link) {
        index = link.end;
        continue;
      }
    }
    if (
      source.startsWith(marker, index) &&
      !/\s/u.test(source[index - 1] ?? ' ') &&
      source[index - 1] !== marker[0] &&
      source[index + marker.length] !== marker[0]
    ) {
      return index + marker.length;
    }
    index += 1;
  }
  return undefined;
}

function linkAt(source: string, start: number): MarkdownSpan | undefined {
  const labelStart = source[start] === '!' ? start + 1 : start;
  const labelEnd = balancedEnd(source, labelStart, '[', ']');
  if (labelEnd === undefined)
    return { start, end: source.length, kind: 'inline', complete: false };
  const next = source[labelEnd];
  if (labelEnd === source.length)
    return { start, end: labelEnd, kind: 'inline', complete: false };
  if (next !== '(' && next !== '[')
    return { start, end: labelEnd, kind: 'text', complete: true };
  const end = balancedEnd(source, labelEnd, next, next === '(' ? ')' : ']');
  return {
    start,
    end: end ?? source.length,
    kind: 'inline',
    complete: end !== undefined,
  };
}

function balancedEnd(
  source: string,
  start: number,
  opening: string,
  closing: string,
): number | undefined {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] === opening) depth += 1;
    if (source[index] === closing && --depth === 0) return index + 1;
  }
  return undefined;
}
