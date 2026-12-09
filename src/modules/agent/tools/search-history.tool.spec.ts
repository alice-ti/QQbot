import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { AgentToolRegistryService } from '../agent-tool-registry.service.js';
import { estimateTextTokens } from '../context/agent-token-estimator.js';
import { SearchHistoryTool } from './search-history.tool.js';
import type { GroupHistoryMessage } from '../../history/group-history.service.js';

interface Match {
  messageId: string;
  createdAt: string;
  userContent: string;
  assistantContent: string;
  truncated?: boolean;
}

describe('SearchHistoryTool', () => {
  const context = {
    sessionKey: 'current-session',
    messageId: 'current-message',
  };
  const groupContext = { ...context, groupOpenid: 'current-group' };
  const match = (
    messageId: string,
    createdAt = '2026-12-01T12:00:00Z',
  ): Match => ({
    messageId,
    createdAt,
    userContent: '我们选择蓝色主题',
    assistantContent: '已决定使用蓝色。',
  });
  const createTool = (
    matches: Match[] = [],
    tokenLimit = 4_000,
    groupMatches: GroupHistoryMessage[] = [],
  ) => {
    const search = jest.fn(async () => ({ matches, truncated: false }));
    const groupSearch = jest.fn(async () => ({
      matches: groupMatches,
      truncated: false,
    }));
    const registry = new AgentToolRegistryService();
    const tool = new SearchHistoryTool(
      registry,
      { search } as never,
      new ConfigService({ history: { searchTokenLimit: tokenLimit } }),
      { search: groupSearch } as never,
    );
    tool.onModuleInit();
    return { tool, search, groupSearch, registry };
  };

  it('registers and searches only the server-provided session with time filters and cancellation', async () => {
    const { registry, search } = createTool([match('older-turn')]);
    const controller = new AbortController();

    const result = await registry.execute(
      'search_history',
      {
        query: ' 蓝色 ',
        since: '2026-12-01T00:00:00+08:00',
        until: '2026-12-08T00:00:00Z',
        limit: 3,
      },
      { ...context, signal: controller.signal },
    );

    expect(search).toHaveBeenCalledWith(
      'current-session',
      {
        query: '蓝色',
        since: '2026-12-01T00:00:00+08:00',
        until: '2026-12-08T00:00:00Z',
        limit: 3,
      },
      controller.signal,
    );
    expect(JSON.parse(result.content)).toMatchObject({
      available: true,
      scope: 'conversation',
      matches: [match('older-turn')],
      truncated: false,
    });
    expect(registry.getDefinitions()).toContainEqual(
      expect.objectContaining({
        name: 'search_history',
        parameters: expect.objectContaining({ additionalProperties: false }),
      }),
    );
  });

  it.each([
    null,
    [],
    'search',
    { query: 12 },
    { scope: null },
    { scope: 12 },
    { scope: 'all' },
    { query: 'a'.repeat(201) },
    { since: '2026-12-01' },
    { since: '2026-02-30T00:00:00Z' },
    { since: '2026-12-01T24:00:00Z' },
    { until: 'not-a-date' },
    { since: '2026-12-08T00:00:00Z', until: '2026-12-01T00:00:00Z' },
    { limit: 0 },
    { limit: 11 },
    { limit: 1.5 },
    { limit: '2' },
    { sessionKey: 'other-session' },
    { groupOpenid: 'other-group' },
    { scope: 'group', groupOpenid: 'other-group' },
    { scope: 'group', authorId: 'other-author' },
    { userOpenid: 'other-user' },
  ])('rejects invalid or scope-changing arguments %j', async (args) => {
    const { tool, search } = createTool();

    const result = await tool.execute(args, context);

    expect(JSON.parse(result.content)).toMatchObject({ available: false });
    expect(search).not.toHaveBeenCalled();
  });

  it('refuses execution without a current session', async () => {
    const { tool, search } = createTool();

    expect(JSON.parse((await tool.execute({})).content)).toMatchObject({
      available: false,
    });
    expect(search).not.toHaveBeenCalled();
  });

  it('allows an empty keyword for recent turns and identifies an empty archive without invention', async () => {
    const { tool, search } = createTool();

    const result = await tool.execute({ query: '  ' }, context);

    expect(search).toHaveBeenCalledWith(
      'current-session',
      { limit: 5 },
      undefined,
    );
    expect(JSON.parse(result.content)).toMatchObject({
      available: true,
      matches: [],
      truncated: false,
      note: expect.stringContaining('不要编造'),
    });
  });

  it('keeps an explicit conversation query on the member session even when group records are available', async () => {
    const { tool, search, groupSearch } = createTool([match('decision')]);

    const result = JSON.parse(
      (
        await tool.execute(
          { scope: 'conversation', query: '蓝色' },
          groupContext,
        )
      ).content,
    );

    expect(search).toHaveBeenCalledWith(
      context.sessionKey,
      { query: '蓝色', limit: 5 },
      undefined,
    );
    expect(groupSearch).not.toHaveBeenCalled();
    expect(result.scope).toBe('conversation');
    expect(result.matches).toEqual([match('decision')]);
  });

  it('queries only the server-provided group and returns authors and actual single-message records', async () => {
    const groupMessage: GroupHistoryMessage = {
      messageId: 'group-message',
      createdAt: '2026-12-02T12:00:00Z',
      content: '大家决定周五发布蓝色主题。',
      authorId: 'member-2',
      authorName: '小明',
      bot: false,
    };
    const { tool, search, groupSearch } = createTool([], 4_000, [groupMessage]);
    const controller = new AbortController();

    const result = JSON.parse(
      (
        await tool.execute(
          {
            scope: 'group',
            query: ' 蓝色 ',
            since: '2026-12-01T00:00:00Z',
            until: '2026-12-03T00:00:00Z',
            limit: 2,
          },
          { ...groupContext, signal: controller.signal },
        )
      ).content,
    );

    expect(groupSearch).toHaveBeenCalledWith(
      'current-group',
      {
        query: '蓝色',
        since: '2026-12-01T00:00:00Z',
        until: '2026-12-03T00:00:00Z',
        limit: 2,
        excludeMessageId: context.messageId,
      },
      controller.signal,
    );
    expect(search).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: 'group',
      available: true,
      matches: [groupMessage],
      truncated: false,
      note: expect.stringContaining('实际收到'),
    });
    expect(result.matches[0]).not.toHaveProperty('assistantContent');
  });

  it('refuses group history from a private chat without consulting either archive', async () => {
    const { tool, search, groupSearch } = createTool();

    const result = JSON.parse(
      (
        await tool.execute(
          { scope: 'group', query: '群里的讨论' },
          { ...context, userOpenid: 'private-user' },
        )
      ).content,
    );

    expect(result).toMatchObject({ scope: 'group', available: false });
    expect(result.message).toContain('私聊无法读取');
    expect(search).not.toHaveBeenCalled();
    expect(groupSearch).not.toHaveBeenCalled();
  });

  it('identifies an empty group archive separately from the current conversation', async () => {
    const { tool, search, groupSearch } = createTool([match('conversation')]);

    const result = JSON.parse(
      (await tool.execute({ scope: 'group' }, groupContext)).content,
    );

    expect(groupSearch).toHaveBeenCalledWith(
      'current-group',
      { limit: 5, excludeMessageId: context.messageId },
      undefined,
    );
    expect(search).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      scope: 'group',
      available: true,
      matches: [],
      truncated: false,
    });
    expect(result.note).toContain('不保证完整历史');
  });

  it('reports group archive unavailability without falling back to conversation data or leaking errors', async () => {
    const { tool, search, groupSearch } = createTool([match('conversation')]);
    groupSearch.mockRejectedValue(new Error('private group archive path'));

    const result = await tool.execute({ scope: 'group' }, groupContext);

    expect(JSON.parse(result.content)).toMatchObject({
      scope: 'group',
      available: false,
      message: expect.stringContaining('群聊档案暂时不可用'),
    });
    expect(result.content).not.toContain('private group archive');
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])(
    'preserves cancellation after late group archive %s',
    async (outcome) => {
      let finish!: (value: {
        matches: GroupHistoryMessage[];
        truncated: boolean;
      }) => void;
      let fail!: (error: Error) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise<{
        matches: GroupHistoryMessage[];
        truncated: boolean;
      }>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const { tool, groupSearch, search } = createTool();
      groupSearch.mockImplementation(() => {
        markStarted();
        return pending;
      });
      const controller = new AbortController();
      const result = tool.execute(
        { scope: 'group' },
        { ...groupContext, signal: controller.signal },
      );
      await started;
      const reason = new DOMException('Group lookup timed out', 'TimeoutError');
      controller.abort(reason);
      if (outcome === 'success') finish({ matches: [], truncated: false });
      else fail(new Error('late group failure'));

      await expect(result).rejects.toBe(reason);
      expect(search).not.toHaveBeenCalled();
    },
  );

  it('reports archive unavailability without leaking the underlying storage error', async () => {
    const { tool, search } = createTool();
    search.mockRejectedValue(new Error('private disk path or stored data'));

    const result = await tool.execute({}, context);

    expect(JSON.parse(result.content)).toMatchObject({ available: false });
    expect(result.content).not.toContain('private disk');
  });

  it.each(['success', 'failure'])(
    'preserves cancellation after late archive %s',
    async (outcome) => {
      let finish!: (value: { matches: Match[]; truncated: boolean }) => void;
      let fail!: (error: Error) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise<{ matches: Match[]; truncated: boolean }>(
        (resolve, reject) => {
          finish = resolve;
          fail = reject;
        },
      );
      const tool = new SearchHistoryTool(
        new AgentToolRegistryService(),
        {
          search: () => {
            markStarted();
            return pending;
          },
        } as never,
        new ConfigService(),
        { search: async () => ({ matches: [], truncated: false }) } as never,
      );
      const controller = new AbortController();
      const result = tool.execute(
        {},
        { ...context, signal: controller.signal },
      );
      await started;
      const reason = new DOMException('Stopped', 'AbortError');
      controller.abort(reason);
      if (outcome === 'success') finish({ matches: [], truncated: false });
      else fail(new Error('late failure'));

      await expect(result).rejects.toBe(reason);
    },
  );

  it('does not start an archive search after cancellation', async () => {
    const { tool, search } = createTool();
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'TimeoutError');
    controller.abort(reason);

    await expect(
      tool.execute({}, { ...context, signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(search).not.toHaveBeenCalled();
  });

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

  it('bounds escaped group content and preserves a late match and its author without creating an assistant reply', async () => {
    const { tool } = createTool([], 500, [
      {
        messageId: 'older',
        createdAt: '2026-12-01T00:00:00Z',
        content: '更早的群消息。',
      },
      {
        messageId: 'late-group-fact',
        createdAt: '2026-12-02T00:00:00Z',
        authorId: 'member-3',
        authorName: '小红',
        content:
          '背景 "\\\n😀。'.repeat(3_000) + '最终选定 Violet-Blue，周五发布。',
      },
    ]);

    const result = await tool.execute(
      { scope: 'group', query: 'violet-blue', limit: 1 },
      groupContext,
    );
    const payload = JSON.parse(result.content);

    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(500);
    expect(payload).toMatchObject({ scope: 'group', truncated: true });
    expect(payload.matches).toHaveLength(1);
    expect(payload.matches[0]).toMatchObject({
      messageId: 'late-group-fact',
      authorId: 'member-3',
      authorName: '小红',
      content: expect.stringContaining('最终选定 Violet-Blue，周五发布'),
      truncated: true,
    });
    expect(payload.matches[0].content).toContain('[前文略]');
    expect(payload.matches[0]).not.toHaveProperty('assistantContent');
    expect(payload.matches[0].content).not.toMatch(/[\uD800-\uDBFF]$/u);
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
