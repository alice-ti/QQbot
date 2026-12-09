import { toolErrorResult } from '../../tools/tool-error-result.js';
import type { AgentToolResult } from '../../interfaces/index.js';
import {
  createExecutor,
  deferred,
  toolCall,
} from './agent-tool-executor.fixture.js';

describe('AgentToolExecutorService result caching', () => {
  it('lets an explicit later read recover after a transient failure without retrying automatically', async () => {
    const { executor, context, cache, register, logs } = createExecutor();
    let calls = 0;
    register(
      'reader',
      async () => {
        calls += 1;
        return calls === 1
          ? toolErrorResult('UPSTREAM_ERROR', 'temporarily unavailable', {
              retryable: true,
            })
          : { content: 'recovered evidence' };
      },
      () => true,
    );
    await executor.execute(
      [toolCall('first', 'reader', {})],
      context,
      cache,
      0,
    );
    expect(calls).toBe(1);
    expect(cache.size).toBe(0);
    const recovered = await executor.execute(
      [toolCall('second', 'reader', {})],
      context,
      cache,
      1,
    );
    expect(calls).toBe(2);
    expect(recovered.messages[0].content).toBe('recovered evidence');
    await executor.execute(
      [toolCall('third', 'reader', {})],
      context,
      cache,
      2,
    );
    expect(calls).toBe(2);
    expect(logs.map((entry) => entry.metadata?.cached)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('shares pending failures and removes them only after their shared execution settles', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const pending = deferred<AgentToolResult>();
    let calls = 0;
    register(
      'reader',
      () => {
        calls += 1;
        return pending.promise;
      },
      () => true,
    );
    const result = executor.execute(
      [toolCall('one', 'reader', {}), toolCall('two', 'reader', {})],
      context,
      cache,
      0,
    );
    expect(calls).toBe(1);
    expect(cache.size).toBe(1);
    pending.resolve(
      toolErrorResult('UPSTREAM_ERROR', 'unavailable', { retryable: true }),
    );
    expect((await result).executedToolCalls).toBe(1);
    expect(cache.size).toBe(0);
  });

  it('caches a non-retryable TTS failure so repeated calls cannot replay the side effect', async () => {
    const { executor, context, cache, register } = createExecutor();
    let sends = 0;
    register('text_to_speech', async () => {
      sends += 1;
      throw new Error('send status uncertain');
    });
    await executor.execute(
      [toolCall('one', 'text_to_speech', {})],
      context,
      cache,
      0,
    );
    const repeated = await executor.execute(
      [toolCall('two', 'text_to_speech', {})],
      context,
      cache,
      1,
    );
    expect(sends).toBe(1);
    expect(repeated.executedToolCalls).toBe(0);
    expect(JSON.parse(repeated.messages[0].content!).error.retryable).toBe(
      false,
    );
  });

  it('never invokes a side effect for invalid JSON or confuses it with valid empty arguments', async () => {
    const { executor, context, cache, register } = createExecutor();
    let calls = 0;
    register('side_effect', async () => {
      calls += 1;
      return { content: 'valid empty call' };
    });
    const malformed = toolCall('invalid', 'side_effect', {});
    malformed.function.arguments = '{broken';
    const invalid = await executor.execute([malformed], context, cache, 0);
    expect(calls).toBe(0);
    expect(JSON.parse(invalid.messages[0].content!).error.code).toBe(
      'INVALID_ARGS',
    );
    const valid = await executor.execute(
      [toolCall('valid', 'side_effect', {})],
      context,
      cache,
      1,
    );
    expect(calls).toBe(1);
    expect(valid.messages[0].content).toBe('valid empty call');
  });
});
