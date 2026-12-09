import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { WebSearchService } from '../../search/web-search.service.js';
import type { WebSearchResult } from '../../search/interfaces/web-search.interface.js';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { WebSearchTool } from './web-search.tool.js';
import { ConversationTaskService } from '../../bot/conversations/conversation-task.service.js';

describe('WebSearchTool', () => {
  it('keeps direct execution without a cancellation context compatible', async () => {
    const search = jest.fn(async () => ({
      provider: 'tavily',
      fallbackUsed: false,
      results: [
        { title: 'Result', url: 'https://example.com', snippet: 'Fact' },
      ],
    }));
    const tool = new WebSearchTool(
      new AgentToolRegistryService(),
      { search } as never,
      new ConfigService(),
    );

    const result = await tool.execute({ query: 'query', count: 2 });

    expect(search).toHaveBeenCalledWith({ query: 'query', count: 2 });
    expect(JSON.parse(result.content)).toMatchObject({
      available: true,
      results: [expect.objectContaining({ snippet: 'Fact' })],
    });
  });

  it.each(['failure', 'empty result'])(
    'cancels the registered search without starting a fallback after late %s',
    async (outcome) => {
      let finishPrimary!: (value: WebSearchResult[]) => void;
      let failPrimary!: (reason: Error) => void;
      const primary = new Promise<WebSearchResult[]>((resolve, reject) => {
        finishPrimary = resolve;
        failPrimary = reject;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const primarySearch = jest.fn(() => {
        markStarted();
        return primary;
      });
      const fallback = jest.fn<() => Promise<WebSearchResult[]>>();
      const config = new ConfigService();
      const service = new WebSearchService(
        config,
        {
          name: 'tavily',
          isConfigured: () => true,
          search: primarySearch,
        } as never,
        {
          name: 'deepseek',
          isConfigured: () => true,
          search: fallback,
        } as never,
      );
      const registry = new AgentToolRegistryService();
      new WebSearchTool(registry, service, config).onModuleInit();
      const tasks = new ConversationTaskService(config);
      let taskSignal!: AbortSignal;
      const result = tasks.enqueue('test', async ({ signal }) => {
        taskSignal = signal;
        await registry.execute(
          'web_search',
          { query: 'query' },
          { sessionKey: 'test', messageId: 'message', signal },
        );
      });
      await started;
      expect(primarySearch).toHaveBeenCalledWith(
        expect.objectContaining({ signal: taskSignal }),
      );
      tasks.stop('test');
      await expect(result).resolves.toMatchObject({
        status: 'cancelled',
        error: { name: 'AbortError' },
      });
      if (outcome === 'failure') {
        failPrimary(new Error('late primary failure'));
      } else {
        finishPrimary([]);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      await tasks.drain();
      expect(fallback).not.toHaveBeenCalled();
    },
  );
});
