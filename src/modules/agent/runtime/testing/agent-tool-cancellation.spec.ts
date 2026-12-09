import { ConfigService } from '@nestjs/config';
import { ConversationTaskService } from '../../../bot/conversations/conversation-task.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import type { AgentToolResult } from '../../interfaces/index.js';
import { config, createService } from './agent.fixture.js';
import { deferred, toolCall } from './agent-tool-executor.fixture.js';

describe('Agent tool cancellation at the conversation boundary', () => {
  it('releases a stopped conversation immediately while the executor drains late tools', async () => {
    const serviceConfig = new ConfigService({
      qq: { appId: 'test-app' },
      agent: { maxParallelToolCalls: 2 },
    });
    const tasks = new ConversationTaskService(serviceConfig);
    const registry = new AgentToolRegistryService();
    const memory = new ConversationMemoryService(config);
    const started = [deferred<void>(), deferred<void>()];
    const results = [deferred<AgentToolResult>(), deferred<AgentToolResult>()];
    const starts: string[] = [];
    let taskSignal: AbortSignal | undefined;
    registry.register({
      definition: {
        name: 'web_search',
        description: 'Controlled search',
        parameters: { type: 'object' },
      },
      isConcurrencySafe: () => true,
      execute: (args, context) => {
        expect(context.signal).toBe(taskSignal);
        const query = (args as { query: string }).query;
        const index = query === 'one' ? 0 : 1;
        starts.push(query);
        started[index].resolve();
        return results[index].promise;
      },
    });
    let modelCalls = 0;
    const service = createService(
      {
        complete: async () => {
          modelCalls += 1;
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: ['one', 'two', 'queued'].map((id) => toolCall(id)),
            },
          };
        },
      },
      memory,
      registry,
      undefined,
      serviceConfig,
    );
    const workFinished = deferred<void>();
    let drainingFinished = false;
    const task = tasks.enqueue('parallel-stop', async ({ signal }) => {
      taskSignal = signal;
      try {
        await service.reply({
          scope: 'user',
          userOpenid: 'stop-user',
          messageId: 'stop-message',
          content: '搜索资料',
          signal,
        });
      } finally {
        drainingFinished = true;
        workFinished.resolve();
      }
    });

    await Promise.all(started.map((entry) => entry.promise));
    tasks.stop('parallel-stop');
    await expect(task).resolves.toMatchObject({ status: 'cancelled' });
    expect(drainingFinished).toBe(false);
    expect(starts).toEqual(['one', 'two']);
    expect(memory.get('qqbot:test-app:user:stop-user').messages).toEqual([]);

    results[0].resolve({ content: 'late first result' });
    results[1].reject(new Error('late transport failure'));
    await workFinished.promise;
    await tasks.drain();
    expect(drainingFinished).toBe(true);
    expect(starts).toEqual(['one', 'two']);
    expect(modelCalls).toBe(1);
    expect(memory.get('qqbot:test-app:user:stop-user').messages).toEqual([]);
  });
});
