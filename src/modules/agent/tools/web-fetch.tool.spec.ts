import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { AgentToolExecutorService } from '../runtime/agent-tool-executor.service.js';
import { WebFetchError } from '../../web-fetch/interfaces/web-fetch.interface.js';
import { WebFetchTool } from './web-fetch.tool.js';
import { toolCall } from '../runtime/testing/agent-tool-executor.fixture.js';

describe('WebFetchTool', () => {
  const context = { sessionKey: 'session', messageId: 'message' };

  it('registers safe concurrency and returns structured page evidence without clipping artifact inputs', async () => {
    const registry = new AgentToolRegistryService();
    const fullText = 'page evidence '.repeat(1_000);
    const fetch = jest.fn(async () => ({
      finalUrl: 'https://example.com/final',
      title: 'Source',
      text: fullText,
      contentType: 'text/html',
      status: 200,
      truncated: false,
    }));
    const tool = new WebFetchTool(registry, { fetch } as never);
    tool.onModuleInit();
    expect(
      registry.isConcurrencySafe('web_fetch', { url: 'https://example.com' }),
    ).toBe(true);
    const retain = jest.fn(
      async (_name: string, result: { content: string }) => {
        expect(JSON.parse(result.content).text).toBe(fullText);
        return { content: '{"result_id":"saved-result"}' };
      },
    );
    const executor = new AgentToolExecutorService(
      registry,
      { log: () => {} } as never,
      new ConfigService(),
      { retain } as never,
    );
    const result = await executor.execute(
      [
        toolCall('one', 'web_fetch', { url: 'https://example.com' }),
        toolCall('two', 'web_fetch', { url: 'https://example.com' }),
      ],
      context,
      new Map(),
      0,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(retain).toHaveBeenCalledTimes(1);
    expect(result.messages.map((message) => message.tool_call_id)).toEqual([
      'one',
      'two',
    ]);
    expect(result.messages[0].content).toBe('{"result_id":"saved-result"}');
  });

  it.each([
    { url: 12 },
    { url: '' },
    { url: 'https://example.com', timeout: 999 },
    { url: 'https://example.com', headers: { Authorization: 'secret' } },
  ])(
    'rejects extra network controls or invalid parameters %j',
    async (args) => {
      const fetch = jest.fn();
      const tool = new WebFetchTool(new AgentToolRegistryService(), {
        fetch,
      } as never);
      expect((await tool.execute(args, context)).error?.code).toBe(
        'INVALID_ARGS',
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('keeps blocked destinations non-retryable and temporary failures retryable without exposing internals', async () => {
    const fetch = jest
      .fn<() => Promise<never>>()
      .mockRejectedValueOnce(
        new WebFetchError('INVALID_ARGS', 'Only public URLs are allowed'),
      )
      .mockRejectedValueOnce(new Error('private network path and secret'));
    const tool = new WebFetchTool(new AgentToolRegistryService(), {
      fetch,
    } as never);
    expect(
      (await tool.execute({ url: 'https://example.com' }, context)).error,
    ).toMatchObject({ code: 'INVALID_ARGS', retryable: false });
    const failed = await tool.execute({ url: 'https://example.com' }, context);
    expect(failed.error).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
    expect(failed.content).not.toContain('private network');
  });

  it('preserves cancellation after a late fetch result', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    const tool = new WebFetchTool(new AgentToolRegistryService(), {
      fetch: async () => {
        controller.abort(reason);
        return {};
      },
    } as never);
    await expect(
      tool.execute(
        { url: 'https://example.com' },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toBe(reason);
  });
});
