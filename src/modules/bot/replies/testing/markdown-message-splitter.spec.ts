import {
  splitMarkdownReply,
  takeMarkdownStreamChunk,
} from '../markdown-message-splitter.js';

describe('Markdown reply splitting', () => {
  const assertLossless = (source: string, budget: number) => {
    const chunks = splitMarkdownReply(source, budget);
    let offset = 0;
    for (const chunk of chunks) {
      expect(chunk.sourceLength).toBeGreaterThan(0);
      expect(Array.from(chunk.content).length).toBeLessThanOrEqual(budget);
      offset += chunk.sourceLength;
      const lastCode = source.charCodeAt(offset - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    }
    expect(offset).toBe(source.length);
    return chunks;
  };

  it('preserves short emphasis, links, inline code, list text and CRLF', () => {
    const source =
      '# 标题\r\n\r\n**加粗**和*斜体*，`x < y`。\r\n- [来源](https://example.com/a_(b))\r\n';
    expect(splitMarkdownReply(source, 300)).toEqual([
      { content: source, sourceLength: source.length, plainText: false },
    ]);
  });

  it('keeps complete bold spans intact instead of exposing delimiters as plain text', () => {
    const source = '第一段。\n\n**' + '重要内容'.repeat(8) + '**\n\n结束。';
    const chunks = assertLossless(source, 46);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    expect(
      chunks.filter((chunk) => chunk.content.includes('重要内容')),
    ).toHaveLength(1);
  });

  it.each([
    '**加粗内容未结束',
    '*斜体未结束',
    '__强调未结束',
    '~~删除线未结束',
    '[链接标签](https://example.com/unfinished',
    '[链接标签未结束',
    '`inline code not closed',
    '```typescript',
  ])('waits for a partial inline structure: %s', (source) => {
    expect(takeMarkdownStreamChunk(source, 8)).toBeUndefined();
  });

  it('uses the hard budget without mistaking the first-fragment threshold for a formatting limit', () => {
    const source = '**' + '重要内容'.repeat(60) + '**\n';
    const chunk = takeMarkdownStreamChunk(source, 1_000);
    expect(chunk).toEqual({
      content: source,
      sourceLength: source.length,
      plainText: false,
    });
    expect(Array.from(chunk!.content).length).toBeGreaterThan(160);
  });

  it('finds safe earlier text while holding an unclosed emphasis span', () => {
    const prefix = '这是已经完整的说明。\n\n';
    const source = prefix + '**' + '尚未闭合'.repeat(20);
    expect(takeMarkdownStreamChunk(source, 64)).toEqual({
      content: prefix,
      sourceLength: prefix.length,
      plainText: false,
    });
  });

  it('keeps link parentheses, escaped brackets, images and code spans intact', () => {
    const spans = [
      '[说明\\]](https://example.com/a_(b))',
      '![图片](https://example.com/image.png)',
      '``包含 ` 单反引号的代码``',
      '**包含 `**` 的加粗内容**',
      '*包含 **加粗** 的斜体*',
    ];
    const source = spans.join('\n\n');
    const chunks = assertLossless(source, 48);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    for (const span of spans)
      expect(chunks.some((chunk) => chunk.content.includes(span))).toBe(true);
  });

  it('holds a closing link label until a later delta supplies its URL', () => {
    expect(takeMarkdownStreamChunk('[来源]', 64)).toBeUndefined();
    const complete = '[来源](https://example.com/a_(b))。';
    expect(takeMarkdownStreamChunk(complete, 64)).toEqual({
      content: complete,
      sourceLength: complete.length,
      plainText: false,
    });
    expect(splitMarkdownReply('[普通标签]', 64)).toEqual([
      {
        content: '[普通标签]',
        sourceLength: '[普通标签]'.length,
        plainText: true,
      },
    ]);
  });

  it('falls back only for a single unbreakable inline structure above the hard budget', () => {
    const bold = '**' + '超长内容'.repeat(30) + '**';
    const source = '开头说明。\n\n' + bold + '\n\n**最后的强调**。';
    const chunks = assertLossless(source, 32);
    expect(chunks.some((chunk) => chunk.plainText)).toBe(true);
    expect(chunks.at(-1)?.plainText).toBe(false);
    expect(chunks.at(-1)?.content).toContain('**最后的强调**');
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
  });

  it.each(['```ts\n', '~~~~python\n', '````text\n'])(
    'closes and reopens a long code block headed by %s without losing original source',
    (opening) => {
      const marker = /^(`+|~+)/u.exec(opening)![0];
      const body = Array.from(
        { length: 14 },
        (_, index) => `line ${index}: 中文🙂\n`,
      ).join('');
      const source = opening + body + marker + '\n';
      const chunks = assertLossless(source, 60);
      expect(chunks.length).toBeGreaterThan(2);
      expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
      let offset = 0;
      for (const chunk of chunks) {
        const raw = source.slice(offset, offset + chunk.sourceLength);
        expect(chunk.content.startsWith(opening)).toBe(true);
        expect(chunk.content.trimEnd().endsWith(marker)).toBe(true);
        expect(chunk.content).toContain(raw);
        offset += chunk.sourceLength;
      }
    },
  );

  it('streams a growing fence before its original closing delimiter arrives, restoring state from the full source', () => {
    const opening = '```js\n';
    const partial = opening + 'console.log("中文🙂");\n'.repeat(8);
    const first = takeMarkdownStreamChunk(partial, 70)!;
    expect(first.plainText).toBe(false);
    expect(first.content.startsWith(opening)).toBe(true);
    expect(first.content.endsWith('```')).toBe(true);
    const grown = partial + 'last();\n```\n\n**结论**。';
    const remaining = splitMarkdownReply(grown, 70, first.sourceLength);
    expect(remaining[0].content.startsWith(opening)).toBe(true);
    expect(
      first.sourceLength +
        remaining.reduce((sum, chunk) => sum + chunk.sourceLength, 0),
    ).toBe(grown.length);
    expect(remaining.at(-1)?.content).toContain('**结论**');
  });

  it.each(['`', '``'])(
    'does not consume a partial closing-fence line %s as code body',
    (partial) => {
      const source = '```ts\n' + 'const value = 1;\n'.repeat(8) + partial;
      let offset = 0;
      for (let count = 0; count < 20; count += 1) {
        const chunk = takeMarkdownStreamChunk(source, 64, offset);
        if (!chunk) break;
        offset += chunk.sourceLength;
      }
      expect(offset).toBe(source.length - partial.length);
      expect(takeMarkdownStreamChunk(source, 64, offset)).toBeUndefined();
      const completed =
        source + '`'.repeat(3 - partial.length) + '\n\n**结论**。';
      const chunks = splitMarkdownReply(completed, 64, offset);
      expect(
        offset + chunks.reduce((sum, chunk) => sum + chunk.sourceLength, 0),
      ).toBe(completed.length);
      expect(chunks.at(-1)?.content).toContain('**结论**');
    },
  );

  it('holds an opening fence with no complete body instead of publishing its marker', () => {
    expect(takeMarkdownStreamChunk('```ts\n', 64)).toBeUndefined();
    expect(takeMarkdownStreamChunk('```ts\n``', 64)).toBeUndefined();
  });

  it.each([1, 12])(
    'keeps an EOF closing fence unconsumed until a later newline for a %s-line block',
    (lines) => {
      const source =
        '```ts\n' + 'const value = "中文🙂";\n'.repeat(lines) + '```';
      let offset = 0;
      const fragments: { content: string; sourceLength: number }[] = [];
      for (let count = 0; count < 30; count += 1) {
        const chunk = takeMarkdownStreamChunk(source, 64, offset);
        if (!chunk) break;
        fragments.push(chunk);
        offset += chunk.sourceLength;
      }
      expect(offset).toBeLessThanOrEqual(source.length - 3);
      expect(takeMarkdownStreamChunk(source, 64, offset)).toBeUndefined();
      const completed = source + '\n\n正文。';
      const rest = splitMarkdownReply(completed, 64, offset);
      expect(
        offset + rest.reduce((sum, chunk) => sum + chunk.sourceLength, 0),
      ).toBe(completed.length);
      for (const chunk of [...fragments, ...rest]) {
        if (chunk.content.startsWith('```ts\n')) {
          expect(chunk.content.trimEnd().endsWith('```')).toBe(true);
        }
        expect(Array.from(chunk.content).length).toBeLessThanOrEqual(64);
      }
      expect(rest.at(-1)?.content).toContain('正文。');
    },
  );

  it('processes nested bare brackets as one balanced span without repeatedly scanning each nested suffix', () => {
    const source = '['.repeat(8_000) + 'literal' + ']'.repeat(8_000) + '。';
    const chunks = assertLossless(source, 1_000);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
  });

  it('handles a code block with a very long line and emoji without overflowing presentation budgets', () => {
    const source = '```\n' + '🙂代码'.repeat(100) + '\n```';
    const chunks = assertLossless(source, 40);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
    expect(chunks.every((chunk) => chunk.content.startsWith('```\n'))).toBe(
      true,
    );
  });

  it('keeps a shorter marker inside a longer fenced code block as code', () => {
    const source = '````markdown\n**code**\n```\nmore code\n````\n正文。';
    const chunks = assertLossless(source, 45);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
    expect(chunks.some((chunk) => chunk.content.includes('\n```\n'))).toBe(
      true,
    );
    expect(chunks.at(-1)?.content).toContain('正文。');
  });

  it('preserves ordinary underscores, multiplication and list markers as text', () => {
    const source = 'snake_case 使用 2*3 计算。\n* 列表项目\n- another_item\n';
    const chunks = assertLossless(source, 18);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    expect(chunks.every((chunk) => !chunk.plainText)).toBe(true);
  });

  it('keeps surrogate pairs and fitting grapheme clusters together', () => {
    const family = '👨‍👩‍👧‍👦';
    const source = 'a'.repeat(15) + family + '尾部。';
    const chunks = assertLossless(source, 18);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    expect(chunks.some((chunk) => chunk.content.includes(family))).toBe(true);
  });

  it('finishes malformed or unclosed markup with local plain text rather than dropping it', () => {
    const source = '完整说明。\n\n**未闭合的加粗' + '内容'.repeat(30);
    const chunks = assertLossless(source, 24);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(source);
    expect(chunks[0].plainText).toBe(false);
    expect(chunks.at(-1)?.plainText).toBe(true);
  });

  it('returns no fragment for empty input and validates size and UTF-16 offsets', () => {
    expect(splitMarkdownReply('', 20)).toEqual([]);
    expect(takeMarkdownStreamChunk('', 20)).toBeUndefined();
    expect(() => splitMarkdownReply('text', 0)).toThrow('maxLength');
    expect(() => takeMarkdownStreamChunk('🙂', 20, 1)).toThrow('sourceOffset');
    expect(() => splitMarkdownReply('text', 20, 8)).toThrow('sourceOffset');
  });
});
