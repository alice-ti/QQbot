import { jest } from '@jest/globals';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { ReadToolResultTool } from './read-tool-result.tool.js';

describe('ReadToolResultTool', () => {
  const id = '00000000-0000-4000-8000-000000000000';
  const context = { sessionKey: 'current-session', messageId: 'message' };

  it('reads only the server-provided session and exposes bounded pages', async () => {
    const read = jest.fn(async () => ({
      resultId: id,
      toolName: 'web_search',
      content: 'source evidence',
      offset: 10,
      nextOffset: 25,
      totalCharacters: 100,
      expiresAt: '2026-12-09T12:00:00Z',
      queryMatched: true,
    }));
    const registry = new AgentToolRegistryService();
    const tool = new ReadToolResultTool(registry, { read } as never);
    tool.onModuleInit();
    const controller = new AbortController();
    const result = await registry.execute(
      'read_tool_result',
      { result_id: id, offset: 10, limit: 20, query: 'source' },
      { ...context, signal: controller.signal },
    );
    expect(read).toHaveBeenCalledWith(
      context.sessionKey,
      id,
      { offset: 10, limit: 20, query: 'source' },
      controller.signal,
    );
    expect(JSON.parse(result.content)).toMatchObject({
      available: true,
      content: 'source evidence',
      next_offset: 25,
    });
    expect(
      registry.isConcurrencySafe('read_tool_result', { result_id: id }),
    ).toBe(true);
  });

  it.each([
    { result_id: id, path: '/private/file' },
    { result_id: id, sessionKey: 'other-session' },
    { result_id: id, limit: 8001 },
    { result_id: id, offset: -1 },
  ])('rejects invalid or scope-changing parameters %j', async (args) => {
    const read = jest.fn();
    const tool = new ReadToolResultTool(new AgentToolRegistryService(), {
      read,
    } as never);
    expect((await tool.execute(args, context)).error?.code).toBe(
      'INVALID_ARGS',
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('returns one NOT_FOUND outcome without exposing why a result cannot be read', async () => {
    const tool = new ReadToolResultTool(new AgentToolRegistryService(), {
      read: async () => undefined,
    } as never);
    expect(
      (await tool.execute({ result_id: id }, context)).error,
    ).toMatchObject({ code: 'NOT_FOUND', retryable: false });
  });

  it('keeps storage errors private and preserves cancellation after a late read', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    const tool = new ReadToolResultTool(new AgentToolRegistryService(), {
      read: async () => {
        controller.abort(reason);
        throw new Error('private disk path');
      },
    } as never);
    await expect(
      tool.execute(
        { result_id: id },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toBe(reason);
    const unavailable = new ReadToolResultTool(new AgentToolRegistryService(), {
      read: async () => {
        throw new Error('private disk path');
      },
    } as never);
    const failed = await unavailable.execute({ result_id: id }, context);
    expect(failed.error).toMatchObject({
      code: 'UPSTREAM_ERROR',
      retryable: true,
    });
    expect(failed.content).not.toContain('private disk');
  });
});
