import type { AgentToolResult } from '../../interfaces/index.js';
import {
  createExecutor,
  deferred,
  toolCall,
} from './agent-tool-executor.fixture.js';

describe('AgentToolExecutorService', () => {
  it.each([
    { configuredLimit: undefined, legacyLimit: undefined, expectedLimit: 3 },
    { configuredLimit: 2, legacyLimit: undefined, expectedLimit: 2 },
    { configuredLimit: undefined, legacyLimit: 2, expectedLimit: 2 },
    { configuredLimit: 2, legacyLimit: 1, expectedLimit: 2 },
    { configuredLimit: 2, legacyLimit: 0, expectedLimit: 2 },
  ])(
    'starts up to $expectedLimit searches and releases slots without reordering results',
    async ({ configuredLimit, legacyLimit, expectedLimit }) => {
      const { executor, context, cache, register } = createExecutor(
        configuredLimit,
        legacyLimit,
      );
      const queries = ['one', 'two', 'three', 'four'];
      const started = queries.map(() => deferred<void>());
      const results = queries.map(() => deferred<AgentToolResult>());
      const starts: string[] = [];
      let active = 0;
      let peak = 0;
      register(
        'web_search',
        async (args) => {
          const query = (args as { query: string }).query;
          const index = queries.indexOf(query);
          starts.push(query);
          active += 1;
          peak = Math.max(peak, active);
          started[index].resolve();
          const result = await results[index].promise;
          active -= 1;
          return result;
        },
        () => true,
      );
      const execution = executor.execute(
        queries.map((query) => toolCall(query)),
        context,
        cache,
        0,
      );

      await Promise.all(
        started.slice(0, expectedLimit).map((entry) => entry.promise),
      );
      expect(starts).toEqual(queries.slice(0, expectedLimit));
      results[1].resolve({ content: 'second completed first' });
      await started[expectedLimit].promise;
      expect(starts).toEqual(queries.slice(0, expectedLimit + 1));
      for (const index of [3, 2, 0]) {
        results[index].resolve({ content: `answer-${queries[index]}` });
      }
      const result = await execution;

      expect(peak).toBe(expectedLimit);
      expect(active).toBe(0);
      expect(result.executedToolCalls).toBe(4);
      expect(
        result.messages.map((message) => [
          message.tool_call_id,
          message.content,
        ]),
      ).toEqual([
        ['one', 'answer-one'],
        ['two', 'second completed first'],
        ['three', 'answer-three'],
        ['four', 'answer-four'],
      ]);
    },
  );

  it('keeps a free search slot available when another call shares a pending result', async () => {
    const { executor, context, cache, logs, register } = createExecutor(2);
    const started = [deferred<void>(), deferred<void>()];
    const results = [deferred<AgentToolResult>(), deferred<AgentToolResult>()];
    const starts: string[] = [];
    register(
      'web_search',
      (args) => {
        const query = (args as { query: string }).query;
        starts.push(query);
        const index = query === 'a' ? 0 : 1;
        started[index].resolve();
        return results[index].promise;
      },
      () => true,
    );
    const execution = executor.execute(
      [
        toolCall('a-first', 'web_search', { query: 'a' }),
        toolCall('a-duplicate', 'web_search', { query: 'a' }),
        toolCall('b', 'web_search', { query: 'b' }),
      ],
      context,
      cache,
      0,
    );

    await Promise.all(started.map((entry) => entry.promise));
    expect(starts).toEqual(['a', 'b']);
    results[0].resolve({ content: 'evidence-a' });
    results[1].resolve({ content: 'evidence-b' });
    const result = await execution;
    expect(result.executedToolCalls).toBe(2);
    expect(
      result.messages.map((message) => [message.tool_call_id, message.content]),
    ).toEqual([
      ['a-first', 'evidence-a'],
      ['a-duplicate', 'evidence-a'],
      ['b', 'evidence-b'],
    ]);
    expect(logs.map((entry) => entry.metadata?.cached).sort()).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('coalesces matching pending calls and reuses their result in later rounds', async () => {
    const { executor, context, cache, logs, register } = createExecutor();
    const started = deferred<void>();
    const result = deferred<AgentToolResult>();
    let calls = 0;
    register(
      'web_search',
      () => {
        calls += 1;
        started.resolve();
        return result.promise;
      },
      () => true,
    );
    const execution = executor.execute(
      [
        toolCall('first', 'web_search', { query: 'same', count: 2 }),
        toolCall('second', 'web_search', { count: 2, query: 'same' }),
      ],
      context,
      cache,
      0,
    );

    await started.promise;
    expect(calls).toBe(1);
    result.resolve({ content: 'shared evidence' });
    const firstRound = await execution;
    expect(calls).toBe(1);
    expect(firstRound.executedToolCalls).toBe(1);
    expect(firstRound.messages.map((message) => message.tool_call_id)).toEqual([
      'first',
      'second',
    ]);
    expect(firstRound.messages.map((message) => message.content)).toEqual([
      'shared evidence',
      'shared evidence',
    ]);

    const nextRound = await executor.execute(
      [toolCall('third', 'web_search', { count: 2, query: 'same' })],
      context,
      cache,
      1,
    );
    expect(calls).toBe(1);
    expect(nextRound.executedToolCalls).toBe(0);
    expect(nextRound.messages[0]).toMatchObject({
      tool_call_id: 'third',
      content: 'shared evidence',
    });
    expect(logs.map((entry) => entry.metadata?.cached).sort()).toEqual([
      false,
      true,
      true,
    ]);
  });

  it('keeps ordinary search failures as tool results and completes the other searches', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const goodStarted = deferred<void>();
    const failed = deferred<AgentToolResult>();
    const good = deferred<AgentToolResult>();
    register(
      'web_search',
      (args) => {
        if ((args as { query: string }).query === 'bad') return failed.promise;
        goodStarted.resolve();
        return good.promise;
      },
      () => true,
    );
    const execution = executor.execute(
      [toolCall('bad'), toolCall('good')],
      context,
      cache,
      0,
    );

    await goodStarted.promise;
    failed.reject(new Error('search unavailable'));
    good.resolve({ content: 'useful evidence' });
    const result = await execution;
    expect(result.executedToolCalls).toBe(2);
    expect(result.messages[0]).toMatchObject({ tool_call_id: 'bad' });
    expect(JSON.parse(result.messages[0].content!).error.code).toBe(
      'UPSTREAM_ERROR',
    );
    expect(result.messages[1]).toMatchObject({
      tool_call_id: 'good',
      content: 'useful evidence',
    });
  });

  it('waits for both earlier searches and a side effect before starting later searches', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const starts: string[] = [];
    const initialStarted = [deferred<void>(), deferred<void>()];
    const initialResults = [
      deferred<AgentToolResult>(),
      deferred<AgentToolResult>(),
    ];
    const sideEffectStarted = deferred<void>();
    const sideEffectResult = deferred<AgentToolResult>();
    const laterStarted = deferred<void>();
    register(
      'web_search',
      (args) => {
        const query = (args as { query: string }).query;
        starts.push(query);
        if (query === 'later') {
          laterStarted.resolve();
          return Promise.resolve({ content: 'later evidence' });
        }
        const index = query === 'one' ? 0 : 1;
        initialStarted[index].resolve();
        return initialResults[index].promise;
      },
      () => true,
    );
    register('text_to_speech', () => {
      starts.push('tts');
      sideEffectStarted.resolve();
      return sideEffectResult.promise;
    });
    const execution = executor.execute(
      [
        toolCall('one'),
        toolCall('two'),
        toolCall('tts', 'text_to_speech'),
        toolCall('later'),
      ],
      context,
      cache,
      0,
    );

    await Promise.all(initialStarted.map((entry) => entry.promise));
    initialResults[1].resolve({ content: 'second' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(starts).toEqual(['one', 'two']);
    initialResults[0].resolve({ content: 'first' });
    await sideEffectStarted.promise;
    expect(starts).toEqual(['one', 'two', 'tts']);
    sideEffectResult.resolve({ content: 'sent' });
    await laterStarted.promise;
    const result = await execution;
    expect(starts).toEqual(['one', 'two', 'tts', 'later']);
    expect(result.messages.map((message) => message.tool_call_id)).toEqual([
      'one',
      'two',
      'tts',
      'later',
    ]);
    expect(result.executedToolCalls).toBe(4);
  });

  it.each(['resolve', 'reject'])(
    'stops queued searches and side effects when a late search will %s after cancellation',
    async (settlement) => {
      const { executor, context, cache, logs, register } = createExecutor(2);
      const controller = new AbortController();
      const started = [deferred<void>(), deferred<void>()];
      const results = [
        deferred<AgentToolResult>(),
        deferred<AgentToolResult>(),
      ];
      const starts: string[] = [];
      let sideEffects = 0;
      let committed = false;
      let settled = false;
      register(
        'web_search',
        (args, toolContext) => {
          expect(toolContext.signal).toBe(controller.signal);
          const query = (args as { query: string }).query;
          starts.push(query);
          const index = query === 'one' ? 0 : 1;
          started[index].resolve();
          return results[index].promise;
        },
        () => true,
      );
      register('text_to_speech', async () => {
        sideEffects += 1;
        return { content: 'sent' };
      });
      const execution = executor
        .execute(
          [
            toolCall('one'),
            toolCall('two'),
            toolCall('queued'),
            toolCall('tts', 'text_to_speech'),
          ],
          { ...context, signal: controller.signal },
          cache,
          0,
        )
        .then(
          (result) => {
            committed = true;
            settled = true;
            return result;
          },
          (error: unknown) => {
            settled = true;
            throw error;
          },
        );

      await Promise.all(started.map((entry) => entry.promise));
      const reason = new DOMException('Stopped', 'AbortError');
      const rejection = expect(execution).rejects.toBe(reason);
      controller.abort(reason);
      results[0].resolve({ content: 'late first answer' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      if (settlement === 'resolve') {
        results[1].resolve({ content: 'late second answer' });
      } else {
        results[1].reject(new Error('late transport failure'));
      }
      await rejection;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(starts).toEqual(['one', 'two']);
      expect(sideEffects).toBe(0);
      expect(committed).toBe(false);
      expect(logs).toEqual([]);
    },
  );

  it('does not invoke tools for a request cancelled before execution', async () => {
    const { executor, context, cache, register } = createExecutor();
    let calls = 0;
    register('web_search', async () => {
      calls += 1;
      return { content: 'unexpected' };
    });
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    controller.abort(reason);

    await expect(
      executor.execute(
        [toolCall('one')],
        { ...context, signal: controller.signal },
        cache,
        0,
      ),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it.each([0, -1, 1.5, Infinity, NaN])(
    'rejects invalid search concurrency %p',
    (limit) => {
      expect(() => createExecutor(limit)).toThrow('agent.maxParallelToolCalls');
    },
  );
});
