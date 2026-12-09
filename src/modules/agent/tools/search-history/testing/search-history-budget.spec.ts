import { estimateTextTokens } from '../../../context/agent-token-estimator.js';
import { context, match, createTool } from './search-history.fixture.js';

describe('SearchHistoryTool', () => {
  it('caps the newest results and preserves both messages in a matched turn', async () => {
    const { tool } = createTool([
      match('old', '2026-12-01T00:00:00Z'),
      match('new', '2026-12-03T00:00:00Z'),
      match('middle', '2026-12-02T00:00:00Z'),
    ]);

    const result = JSON.parse(
      (await tool.execute({ limit: 2 }, context)).content,
    );

    expect(result.matches).toEqual([
      match('new', '2026-12-03T00:00:00Z'),
      match('middle', '2026-12-02T00:00:00Z'),
    ]);
    expect(result.truncated).toBe(true);
  });

  it('fits oversized escaped Unicode messages into the complete serialized result budget', async () => {
    const oversized = '事实 "\\\n😀'.repeat(5_000);
    const { tool } = createTool(
      [
        {
          ...match('large'),
          userContent: oversized,
          assistantContent: oversized,
        },
      ],
      500,
    );

    const result = await tool.execute({}, context);
    const payload = JSON.parse(result.content);

    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(500);
    expect(payload.truncated).toBe(true);
    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0]).toMatchObject({
      messageId: 'large',
      createdAt: '2026-12-01T12:00:00Z',
      userContent: expect.stringContaining('事实'),
      assistantContent: expect.stringContaining('事实'),
      truncated: true,
    });
    for (const text of [
      payload.matches[0].userContent,
      payload.matches[0].assistantContent,
    ]) {
      expect(text).not.toMatch(/[\uD800-\uDBFF]$/u);
    }
  });

  it('keeps valid JSON within even a tiny result budget', async () => {
    const { tool } = createTool([match('metadata-does-not-fit')], 1);

    const result = await tool.execute({}, context);

    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(1);
    expect(() => JSON.parse(result.content)).not.toThrow();
  });

  it('retains a late keyword match and its nearby evidence when a long turn must be shortened', async () => {
    const { tool } = createTool(
      [
        {
          ...match('late-fact'),
          userContent:
            '旧讨论内容。'.repeat(3_000) + '最终选择 Violet-Blue 主题。',
          assistantContent:
            '背景说明。'.repeat(3_000) + '确认 Violet-Blue，周五发布。',
        },
      ],
      500,
    );

    const result = await tool.execute({ query: 'violet-blue' }, context);
    const payload = JSON.parse(result.content);

    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(500);
    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0]).toMatchObject({
      messageId: 'late-fact',
      userContent: expect.stringContaining('最终选择 Violet-Blue 主题'),
      assistantContent: expect.stringContaining('确认 Violet-Blue，周五发布'),
      truncated: true,
    });
    expect(payload.matches[0].userContent).toContain('[前文略]');
    expect(payload.truncated).toBe(true);
  });

  it.each([0, -1, Infinity, 1.5])(
    'rejects invalid result token budget %s',
    (searchTokenLimit) => {
      expect(() => createTool([], searchTokenLimit)).toThrow(
        'history.searchTokenLimit must be a positive integer',
      );
    },
  );
});
