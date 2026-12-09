import type { AgentToolResult } from '../../interfaces/index.js';
import {
  createExecutor,
  deferred,
  flushTasks,
  toolCall,
} from './agent-tool-executor.fixture.js';

describe('AgentToolExecutorService concurrency classification', () => {
  it('runs safe tools with different names concurrently and returns their original call order', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const names = ['web_search', 'read_document'];
    const started = names.map(() => deferred<void>());
    const results = names.map(() => deferred<AgentToolResult>());
    for (const [index, name] of names.entries()) {
      register(
        name,
        () => {
          started[index].resolve();
          return results[index].promise;
        },
        () => true,
      );
    }
    const execution = executor.execute(
      names.map((name) => toolCall(`call-${name}`, name)),
      context,
      cache,
      0,
    );

    await Promise.all(started.map((entry) => entry.promise));
    results[1].resolve({ content: 'document evidence' });
    results[0].resolve({ content: 'search evidence' });
    const result = await execution;
    expect(result.executedToolCalls).toBe(2);
    expect(
      result.messages.map((message) => [message.tool_call_id, message.content]),
    ).toEqual([
      ['call-web_search', 'search evidence'],
      ['call-read_document', 'document evidence'],
    ]);
  });

  it('uses arguments to make writes exclusive barriers between parallel reads of the same tool', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const ids = ['first', 'second', 'write', 'last'];
    const starts: string[] = [];
    const started = ids.map(() => deferred<void>());
    const results = ids.map(() => deferred<AgentToolResult>());
    register(
      'document',
      (args) => {
        const id = (args as { id: string }).id;
        const index = ids.indexOf(id);
        starts.push(id);
        started[index].resolve();
        return results[index].promise;
      },
      (args) => (args as { operation: string }).operation === 'read',
    );
    const execution = executor.execute(
      ids.map((id) =>
        toolCall(id, 'document', {
          id,
          operation: id === 'write' ? 'write' : 'read',
        }),
      ),
      context,
      cache,
      0,
    );

    await Promise.all(started.slice(0, 2).map((entry) => entry.promise));
    results[1].resolve({ content: 'second read' });
    await flushTasks();
    expect(starts).toEqual(['first', 'second']);
    results[0].resolve({ content: 'first read' });
    await started[2].promise;
    expect(starts).toEqual(['first', 'second', 'write']);
    await flushTasks();
    expect(starts).toEqual(['first', 'second', 'write']);
    results[2].resolve({ content: 'write complete' });
    await started[3].promise;
    results[3].resolve({ content: 'last read' });
    const result = await execution;
    expect(result.messages.map((message) => message.tool_call_id)).toEqual(ids);
    expect(result.executedToolCalls).toBe(4);
  });

  it.each([
    { name: 'missing', classify: undefined },
    { name: 'false', classify: () => false },
    {
      name: 'throwing',
      classify: () => {
        throw new Error('classification failed');
      },
    },
    { name: 'truthy string', classify: () => 'true' as never },
    { name: 'truthy number', classify: () => 1 as never },
    { name: 'async return', classify: () => Promise.resolve(true) as never },
  ])(
    'runs a tool with a $name classifier exclusively even when named web_search',
    async ({ classify }) => {
      const { executor, context, cache, register } = createExecutor(2);
      const unsafeStarted = deferred<void>();
      const unsafeResult = deferred<AgentToolResult>();
      const safeStarted = deferred<void>();
      const starts: string[] = [];
      register(
        'web_search',
        () => {
          starts.push('unclassified');
          unsafeStarted.resolve();
          return unsafeResult.promise;
        },
        classify,
      );
      register(
        'safe_reader',
        async () => {
          starts.push('safe');
          safeStarted.resolve();
          return { content: 'reader result' };
        },
        () => true,
      );
      const execution = executor.execute(
        [toolCall('unsafe', 'web_search'), toolCall('safe', 'safe_reader')],
        context,
        cache,
        0,
      );

      await unsafeStarted.promise;
      await flushTasks();
      expect(starts).toEqual(['unclassified']);
      unsafeResult.resolve({ content: 'exclusive result' });
      await safeStarted.promise;
      const result = await execution;
      expect(starts).toEqual(['unclassified', 'safe']);
      expect(result.messages.map((message) => message.tool_call_id)).toEqual([
        'unsafe',
        'safe',
      ]);
    },
  );

  it('rejects invalid JSON without invoking the tool and keeps later calls in order', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const laterStarted = deferred<void>();
    const starts: string[] = [];
    register(
      'reader',
      (args) => {
        expect('query' in (args as object)).toBe(true);
        starts.push('later');
        laterStarted.resolve();
        return Promise.resolve({ content: 'later result' });
      },
      () => true,
    );
    const malformed = toolCall('malformed', 'reader');
    malformed.function.arguments = '{invalid JSON';
    const execution = executor.execute(
      [malformed, toolCall('later', 'reader')],
      context,
      cache,
      0,
    );

    await laterStarted.promise;
    const result = await execution;
    expect(starts).toEqual(['later']);
    expect(JSON.parse(result.messages[0].content!).error.code).toBe(
      'INVALID_ARGS',
    );
    expect(result.messages.map((message) => message.tool_call_id)).toEqual([
      'malformed',
      'later',
    ]);
  });

  it('rechecks a waiting tool after earlier work changes whether it is safe to overlap', async () => {
    const { executor, context, cache, register } = createExecutor(2);
    const starts: string[] = [];
    const ids = ['first', 'second', 'changed', 'later'];
    const started = ids.map(() => deferred<void>());
    const results = ids.map(() => deferred<AgentToolResult>());
    let concurrent = true;
    register(
      'reader',
      async (args) => {
        const id = (args as { query: string }).query;
        const index = ids.indexOf(id);
        starts.push(id);
        started[index].resolve();
        const result = await results[index].promise;
        if (id === 'first') concurrent = false;
        return result;
      },
      () => true,
    );
    register(
      'changing_tool',
      () => {
        starts.push('changed');
        started[2].resolve();
        return results[2].promise;
      },
      () => concurrent,
    );
    const execution = executor.execute(
      [
        toolCall('first', 'reader'),
        toolCall('second', 'reader'),
        toolCall('changed', 'changing_tool'),
        toolCall('later', 'reader'),
      ],
      context,
      cache,
      0,
    );

    await Promise.all(started.slice(0, 2).map((entry) => entry.promise));
    expect(starts).toEqual(['first', 'second']);
    results[0].resolve({ content: 'first result' });
    await flushTasks();
    expect(starts).toEqual(['first', 'second']);
    results[1].resolve({ content: 'second result' });
    await started[2].promise;
    await flushTasks();
    expect(starts).toEqual(['first', 'second', 'changed']);
    results[2].resolve({ content: 'exclusive result' });
    await started[3].promise;
    results[3].resolve({ content: 'later result' });
    const result = await execution;
    expect(result.messages.map((message) => message.tool_call_id)).toEqual(ids);
  });

  it('waits for running tools before executing an unknown tool and then continues safely', async () => {
    const { executor, context, cache, logs, register } = createExecutor(2);
    const firstStarted = deferred<void>();
    const firstResult = deferred<AgentToolResult>();
    const laterStarted = deferred<void>();
    register(
      'reader',
      (args) => {
        if ((args as { query: string }).query === 'first') {
          firstStarted.resolve();
          return firstResult.promise;
        }
        laterStarted.resolve();
        return Promise.resolve({ content: 'later result' });
      },
      () => true,
    );
    const execution = executor.execute(
      [
        toolCall('first', 'reader'),
        toolCall('unknown', 'not_registered'),
        toolCall('later', 'reader'),
      ],
      context,
      cache,
      0,
    );

    await firstStarted.promise;
    await flushTasks();
    expect(logs).toEqual([]);
    firstResult.resolve({ content: 'first result' });
    await laterStarted.promise;
    const result = await execution;
    expect(result.messages[1]).toMatchObject({
      tool_call_id: 'unknown',
    });
    expect(JSON.parse(result.messages[1].content!).error.code).toBe(
      'UNKNOWN_TOOL',
    );
    expect(result.messages.map((message) => message.tool_call_id)).toEqual([
      'first',
      'unknown',
      'later',
    ]);
  });
});
