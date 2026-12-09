import { ConfigService } from '@nestjs/config';
import { AgentToolRegistryService } from '../../agent-tool-registry.service.js';
import { SearchHistoryTool } from '../search-history.tool.js';
import {
  context,
  groupContext,
  match,
  createTool,
} from './search-history.fixture.js';

describe('SearchHistoryTool', () => {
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
});
