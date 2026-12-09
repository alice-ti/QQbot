const RAW = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
]);
const BLOCKS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'br',
  'hr',
  'li',
  'ul',
  'ol',
  'table',
  'tr',
  'td',
  'th',
  'blockquote',
  'pre',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'footer',
  'nav',
  'aside',
]);
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  times: '×',
  divide: '÷',
};

export function decodeWebPage(body: Buffer, contentType: string): string {
  const charset =
    /charset\s*=\s*["']?([\w-]+)/iu.exec(contentType)?.[1] ??
    /<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/iu.exec(
      body.subarray(0, 1_024).toString('latin1'),
    )?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

interface HtmlTag {
  name: string;
  closing: boolean;
  end: number;
}

// A bounded, non-recursive static text extractor. It never evaluates markup or
// loads resources; raw script/style content is skipped even if its tag is unclosed.
export function extractWebPageText(source: string): {
  title: string;
  text: string;
} {
  const lower = source.replace(/[A-Z]/gu, (character) =>
    character.toLowerCase(),
  );
  const text: string[] = [];
  const title: string[] = [];
  let index = 0;
  let head = false;
  let inTitle = false;
  while (index < source.length) {
    if (source[index] !== '<') {
      const end = source.indexOf('<', index);
      const next = end < 0 ? source.length : end;
      if (inTitle) title.push(source.slice(index, next));
      else if (!head) text.push(source.slice(index, next));
      index = next;
      continue;
    }
    if (source.startsWith('<!--', index)) {
      const end = source.indexOf('-->', index + 4);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    const tag = readTag(source, index);
    if (!tag) {
      if (!head) text.push('<');
      index += 1;
      continue;
    }
    index = tag.end;
    if (tag.name === 'head') head = !tag.closing;
    if (tag.name === 'body' && !tag.closing) {
      head = false;
      inTitle = false;
    }
    if (tag.name === 'title') inTitle = !tag.closing;
    if (!tag.closing && RAW.has(tag.name)) {
      index = skipRaw(source, lower, tag.name, index);
      if (!head) text.push(' ');
      continue;
    }
    if (!head && BLOCKS.has(tag.name)) text.push('\n');
  }
  return {
    title: normalize(decodeHtmlEntities(title.join(''))),
    text: normalize(decodeHtmlEntities(text.join(''))),
  };
}

function readTag(source: string, start: number): HtmlTag | undefined {
  const match = /^<\/?([a-z][a-z\d:-]*)\b/iu.exec(
    source.slice(start, start + 128),
  );
  if (!match) {
    if (source.startsWith('<!', start) || source.startsWith('<?', start)) {
      const end = source.indexOf('>', start + 2);
      return {
        name: '',
        closing: false,
        end: end < 0 ? source.length : end + 1,
      };
    }
    return undefined;
  }
  let quote = '';
  for (let index = start + match[0].length; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '>')
      return {
        name: match[1].toLowerCase(),
        closing: source[start + 1] === '/',
        end: index + 1,
      };
  }
  return {
    name: match[1].toLowerCase(),
    closing: source[start + 1] === '/',
    end: source.length,
  };
}

function skipRaw(
  source: string,
  lower: string,
  name: string,
  start: number,
): number {
  let index = lower.indexOf(`</${name}`, start);
  while (index >= 0) {
    let next = index + 2;
    if (/[\s/>]/u.test(source[index + name.length + 2] ?? '')) {
      const tag = readTag(source, index);
      if (tag?.closing && tag.name === name) return tag.end;
      if (tag) next = Math.max(next, tag.end);
    }
    index = lower.indexOf(`</${name}`, next);
  }
  return source.length;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#x[\da-f]+|#\d+|[a-z][a-z\d]+);/giu,
    (full: string, entity: string) => {
      const key = entity.toLowerCase();
      if (Object.hasOwn(ENTITIES, key)) return ENTITIES[key];
      if (!key.startsWith('#')) return full;
      const point = key.startsWith('#x')
        ? Number.parseInt(key.slice(2), 16)
        : Number.parseInt(key.slice(1), 10);
      if (
        !Number.isFinite(point) ||
        point < 1 ||
        point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff)
      )
        return '\uFFFD';
      return String.fromCodePoint(point);
    },
  );
}

function normalize(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}
