import { jest } from '@jest/globals';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import { toolErrorResult } from '../../tools/tool-error-result.js';
import { createExecutor, toolCall } from './agent-tool-executor.fixture.js';

describe('AgentToolExecutorService artifact storage', () => {
  it('retains one successful execution once while preserving each duplicate call id', async () => {
    const fixture = createExecutor(2);
    fixture.register(
      'reader',
      async () => ({ content: 'full evidence' }),
      () => true,
    );
    const retain = jest.fn(async () => ({
      content: '{"result_id":"opaque-preview"}',
    }));
    const executor = new AgentToolExecutorService(
      fixture.registry,
      fixture.usage,
      fixture.config,
      { retain } as never,
    );
    const result = await executor.execute(
      [toolCall('one', 'reader', {}), toolCall('two', 'reader', {})],
      fixture.context,
      fixture.cache,
      0,
    );
    expect(retain).toHaveBeenCalledTimes(1);
    expect(retain).toHaveBeenCalledWith(
      'reader',
      { content: 'full evidence' },
      fixture.context,
    );
    expect(result.messages.map((message) => message.tool_call_id)).toEqual([
      'one',
      'two',
    ]);
    expect(
      result.messages.every(
        (message) => message.content === '{"result_id":"opaque-preview"}',
      ),
    ).toBe(true);
  });

  it('does not spill errors or the reader itself, and retains inline evidence on storage failure', async () => {
    const fixture = createExecutor();
    fixture.register('failed', async () =>
      toolErrorResult('UPSTREAM_ERROR', 'failure'),
    );
    fixture.register(
      'read_tool_result',
      async () => ({ content: 'read page' }),
      () => true,
    );
    fixture.register(
      'reader',
      async () => ({ content: 'original evidence' }),
      () => true,
    );
    const retain = jest.fn(async () => {
      throw new Error('storage unavailable');
    });
    const executor = new AgentToolExecutorService(
      fixture.registry,
      fixture.usage,
      fixture.config,
      { retain } as never,
    );
    const result = await executor.execute(
      [
        toolCall('error', 'failed'),
        toolCall('page', 'read_tool_result'),
        toolCall('read', 'reader'),
      ],
      fixture.context,
      fixture.cache,
      0,
    );
    expect(retain).toHaveBeenCalledTimes(1);
    expect(result.messages[2].content).toBe('original evidence');
  });
});
