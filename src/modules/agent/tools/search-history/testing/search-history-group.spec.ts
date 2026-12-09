import { estimateTextTokens } from '../../../context/agent-token-estimator.js';
import type { GroupHistoryMessage } from '../../../../history/group-history.service.js';
import {
  context,
  groupContext,
  match,
  createTool,
} from './search-history.fixture.js';

describe('SearchHistoryTool', () => {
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
});
