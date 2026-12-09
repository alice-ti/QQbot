import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import type { AgentTool } from '../interfaces/index.js';

describe('AgentToolRegistryService concurrency classification', () => {
  const definition = {
    name: 'query_tool',
    description: 'Reads or writes depending on its arguments',
    parameters: { type: 'object' as const },
  };
  const createTool = (): AgentTool => ({
    definition,
    execute: async () => ({ content: 'result' }),
  });

  it('requires an explicit declaration and preserves method binding and parsed arguments', () => {
    const registry = new AgentToolRegistryService();
    const tool: AgentTool = {
      ...createTool(),
      isConcurrencySafe(args) {
        expect(this).toBe(tool);
        return (args as { operation?: string }).operation === 'read';
      },
    };
    registry.register(tool);

    expect(
      registry.isConcurrencySafe('query_tool', { operation: 'read' }),
    ).toBe(true);
    expect(
      registry.isConcurrencySafe('query_tool', { operation: 'write' }),
    ).toBe(false);
    expect(registry.getDefinitions()).toEqual([definition]);
    expect(registry.getDefinitions()[0]).not.toHaveProperty(
      'isConcurrencySafe',
    );
  });

  it('keeps unknown and undeclared tools serial', () => {
    const registry = new AgentToolRegistryService();
    registry.register(createTool());

    expect(registry.isConcurrencySafe('unknown', {})).toBe(false);
    expect(registry.isConcurrencySafe('query_tool', {})).toBe(false);
  });

  it('keeps a throwing classifier serial', () => {
    const registry = new AgentToolRegistryService();
    registry.register({
      ...createTool(),
      isConcurrencySafe: () => {
        throw new Error('cannot classify');
      },
    });

    expect(registry.isConcurrencySafe('query_tool', {})).toBe(false);
  });

  it.each([false, undefined, null, 1, 'true', Promise.resolve(true)])(
    'requires literal true rather than a classifier result of %p',
    (result) => {
      const registry = new AgentToolRegistryService();
      registry.register({
        ...createTool(),
        // Exercise malformed runtime metadata from a JavaScript integration.
        isConcurrencySafe: (() => result) as AgentTool['isConcurrencySafe'],
      });

      expect(registry.isConcurrencySafe('query_tool', {})).toBe(false);
    },
  );
});
import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';

describe('AgentToolRegistryService tool contracts', () => {
  const context = { sessionKey: 'session', messageId: 'message' };
  const definition = {
    name: 'safe_tool',
    description: 'Test tool',
    parameters: {
      type: 'object' as const,
      required: ['query'],
      properties: { query: { type: 'string' as const, minLength: 1 } },
      additionalProperties: false,
    },
  };

  it('validates arguments before classification and execution without coercion', async () => {
    const registry = new AgentToolRegistryService();
    const execute = jest.fn(async () => ({ content: 'result' }));
    const classify = jest.fn(() => true);
    registry.register({ definition, execute, isConcurrencySafe: classify });

    expect(registry.isConcurrencySafe('safe_tool', { query: 42 })).toBe(false);
    const result = await registry.execute('safe_tool', { query: 42 }, context);
    expect(result).toMatchObject({
      isError: true,
      error: { code: 'INVALID_ARGS', retryable: false },
    });
    expect(JSON.parse(result.content).error.details).toContainEqual(
      expect.objectContaining({ path: '$/query', keyword: 'type' }),
    );
    expect(classify).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(registry.isConcurrencySafe('safe_tool', { query: 'valid' })).toBe(
      true,
    );
  });

  it('reports unknown tools and ordinary failures without exposing sensitive errors in logs', async () => {
    const registry = new AgentToolRegistryService();
    const errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    registry.register({
      definition,
      execute: async () => {
        throw new Error('private key and user text');
      },
    });
    try {
      const unknown = await registry.execute('unknown', {}, context);
      expect(unknown.error?.code).toBe('UNKNOWN_TOOL');
      const result = await registry.execute(
        'safe_tool',
        { query: 'secret input' },
        context,
      );
      expect(result).toMatchObject({
        isError: true,
        error: { code: 'UPSTREAM_ERROR', retryable: false },
      });
      expect(result.content).not.toContain('private key');
      expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(
        /private key|secret input/u,
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it('preserves cancellation reasons instead of converting them to tool errors', async () => {
    const registry = new AgentToolRegistryService();
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    registry.register({
      definition,
      execute: async () => {
        controller.abort(reason);
        throw new Error('late transport failure');
      },
    });
    await expect(
      registry.execute(
        'safe_tool',
        { query: 'valid' },
        { ...context, signal: controller.signal },
      ),
    ).rejects.toBe(reason);
  });

  it('rejects unknown schema keywords at registration', () => {
    const registry = new AgentToolRegistryService();
    expect(() =>
      registry.register({
        definition: {
          ...definition,
          parameters: { type: 'object', $ref: '#/secret' } as never,
        },
        execute: async () => ({ content: 'unused' }),
      }),
    ).toThrow('Unsupported tool schema keyword: $ref');
  });
});
