import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationHistoryService } from '../../../history/conversation-history.service.js';
import { AgentService } from '../agent.service.js';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { AgentUsageLogger } from '../../context/agent-usage-logger.service.js';
import { ConversationContextService } from '../../context/conversation-context.service.js';
import { ConversationSummaryService } from '../../context/conversation-summary.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { SearchHistoryTool } from '../../tools/search-history/search-history.tool.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import type { AgentProvider } from '../../interfaces/index.js';

describe('Agent history integration', () => {
  let directory: string;
  let config: ConfigService;
  let stores: ConversationHistoryService[];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'qq-agent-history-'));
    config = new ConfigService({
      qq: { appId: 'test-app' },
      history: { storageDir: directory },
    });
    stores = [];
  });

  afterEach(async () => {
    await Promise.all(stores.map((store) => store.onModuleDestroy()));
    await rm(directory, { recursive: true, force: true });
  });

  const createStore = () => {
    const store = new ConversationHistoryService(config);
    stores.push(store);
    return store;
  };

  const createAgent = (
    provider: AgentProvider,
    history: ConversationHistoryService,
  ) => {
    const memory = new ConversationMemoryService(config);
    const registry = new AgentToolRegistryService();
    new SearchHistoryTool(
      registry,
      history,
      config,
      {} as never,
    ).onModuleInit();
    const usage = new AgentUsageLogger();
    const models = new AgentModelService(config);
    const context = new ConversationContextService(
      memory,
      new ConversationSummaryService(provider, usage, models),
      config,
      models,
    );
    return {
      memory,
      agent: new AgentService(
        provider,
        memory,
        registry,
        config,
        context,
        usage,
        models,
        history,
        new AgentToolExecutorService(registry, usage, config),
      ),
    };
  };

  const request = {
    scope: 'group-member' as const,
    groupOpenid: 'group-1',
    userOpenid: 'user-1',
    messageId: 'decision-1',
    content: '我们决定周五发布。',
  };
  const sessionKey = 'qqbot:test-app:group:group-1:user:user-1';
  const provider: AgentProvider = {
    complete: async () => ({
      message: { role: 'assistant', content: '好的，定在周五发布。' },
    }),
  };

  it('retrieves a completed conversation after recreating the store and losing recent memory', async () => {
    const original = createAgent(provider, createStore());
    await original.agent.reply(request);
    const restored = createStore();
    let calls = 0;
    const restarted = createAgent(
      {
        complete: async (messages, tools) => {
          calls += 1;
          expect(tools.some((tool) => tool.name === 'search_history')).toBe(
            true,
          );
          if (calls === 1) {
            expect(messages).toHaveLength(2);
            return {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'history-1',
                    type: 'function',
                    function: {
                      name: 'search_history',
                      arguments: '{"query":"周五"}',
                    },
                  },
                ],
              },
            };
          }
          const result = JSON.parse(messages.at(-1)!.content!);
          expect(result.matches).toEqual([
            expect.objectContaining({
              messageId: request.messageId,
              userContent: request.content,
              assistantContent: '好的，定在周五发布。',
            }),
          ]);
          expect(messages.at(-1)?.tool_call_id).toBe('history-1');
          return {
            message: { role: 'assistant', content: '之前决定的是周五发布。' },
          };
        },
      },
      restored,
    );

    await expect(
      restarted.agent.reply({
        ...request,
        messageId: 'recall-1',
        content: '之前决定什么时候发布？',
      }),
    ).resolves.toBe('之前决定的是周五发布。');
    expect(calls).toBe(2);
    expect((await restored.search(sessionKey, {})).matches).toHaveLength(2);
    expect(await restored.search('qqbot:test-app:user:user-1', {})).toEqual({
      matches: [],
      truncated: false,
    });
  });

  it('clears the persisted archive and recent memory only for the selected conversation', async () => {
    const history = createStore();
    const { agent, memory } = createAgent(provider, history);
    await agent.reply(request);
    await agent.reply({ ...request, userOpenid: 'user-2' });

    await agent.clearSession('group-1', 'user-1');

    expect(memory.get(sessionKey).messages).toEqual([]);
    const restarted = createStore();
    expect((await restarted.search(sessionKey, {})).matches).toEqual([]);
    expect(
      (await restarted.search('qqbot:test-app:group:group-1:user:user-2', {}))
        .matches,
    ).toHaveLength(1);
  });

  it('returns the model answer when the archive cannot be written and propagates a failed clear', async () => {
    const error = new Error('archive unavailable');
    const history = {
      appendTurn: async () => {
        throw error;
      },
      clear: async () => {
        throw error;
      },
    } as unknown as ConversationHistoryService;
    const { agent, memory } = createAgent(provider, history);

    await expect(agent.reply(request)).resolves.toBe('好的，定在周五发布。');
    expect(memory.get(sessionKey).messages).toHaveLength(2);
    await expect(agent.clearSession('group-1', 'user-1')).rejects.toBe(error);
  });

  it('does not commit recent memory when cancellation occurs during archiving', async () => {
    let markStarted!: () => void;
    let resolveWrite!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const write = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });
    const controller = new AbortController();
    const history = {
      appendTurn: async (
        _session: string,
        _turn: unknown,
        signal?: AbortSignal,
      ) => {
        expect(signal).toBe(controller.signal);
        markStarted();
        await write;
      },
    } as unknown as ConversationHistoryService;
    const { agent, memory } = createAgent(provider, history);
    const reply = agent.reply({ ...request, signal: controller.signal });
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    resolveWrite();

    await expect(reply).rejects.toBe(reason);
    expect(memory.get(sessionKey).messages).toEqual([]);
  });
});
