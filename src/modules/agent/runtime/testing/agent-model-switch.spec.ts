import { ConfigService } from '@nestjs/config';
import { of } from 'rxjs';
import { AgentService } from '../agent.service.js';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { AgentUsageLogger } from '../../context/agent-usage-logger.service.js';
import { estimateMessagesTokens } from '../../context/agent-token-estimator.js';
import { ConversationContextService } from '../../context/conversation-context.service.js';
import { ConversationSummaryService } from '../../context/conversation-summary.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import { DeepSeekProvider } from '../../providers/deepseek.provider.js';
import type { AgentMessage } from '../../interfaces/index.js';

interface ModelRequest {
  model: string;
  messages: AgentMessage[];
  max_tokens?: number;
  tool_choice?: string;
}

describe('Agent model switching', () => {
  let previousModel: string | undefined;

  beforeEach(() => {
    previousModel = process.env['deepseek.model'];
  });

  afterEach(() => {
    if (previousModel === undefined) delete process.env['deepseek.model'];
    else process.env['deepseek.model'] = previousModel;
  });

  const createAgent = (
    onRequest: (request: ModelRequest) => AgentMessage,
    maxToolRounds = 6,
  ) => {
    const config = new ConfigService({
      qq: { appId: 'test-app' },
      deepseek: {
        model: 'large-model',
        apiKey: 'test-key',
        baseUrl: 'https://example.com',
        timeoutMs: 1_000,
        modelProfiles: {
          'large-model': { contextWindowTokens: 50_000, maxOutputTokens: 512 },
          'small-model': { contextWindowTokens: 3_200, maxOutputTokens: 512 },
        },
      },
      agent: {
        summaryTokenLimit: 256,
        contextSafetyMarginTokens: 128,
        maxToolRounds,
      },
    });
    const models = new AgentModelService(config);
    const requests: ModelRequest[] = [];
    const provider = new DeepSeekProvider(
      {
        post: (_url: string, body: ModelRequest) => {
          requests.push(structuredClone(body));
          return of({ data: { choices: [{ message: onRequest(body) }] } });
        },
      } as never,
      config,
      models,
    );
    const memory = new ConversationMemoryService(config);
    const tools = new AgentToolRegistryService();
    const usage = new AgentUsageLogger();
    const context = new ConversationContextService(
      memory,
      new ConversationSummaryService(provider, usage, models),
      config,
      models,
    );
    const agent = new AgentService(
      provider,
      memory,
      tools,
      config,
      context,
      usage,
      models,
      { appendTurn: async () => undefined } as never,
      new AgentToolExecutorService(tools, usage, config),
    );
    return { agent, config, memory, models, requests, tools };
  };

  const request = {
    scope: 'user' as const,
    userOpenid: 'switch-user',
    messageId: 'first',
    content: 'details '.repeat(4_000),
  };
  const answer: AgentMessage = { role: 'assistant', content: '完成回答。' };

  it('uses the newly selected smaller model for both history summarization and the next answer', async () => {
    const { agent, config, memory, models, requests } = createAgent(
      () => answer,
    );
    await agent.reply(request);
    config.set('deepseek.model', 'small-model');
    const profile = models.resolve();

    await expect(
      agent.reply({
        ...request,
        messageId: 'follow-up',
        content: '继续解释。',
      }),
    ).resolves.toBe(answer.content);

    expect(requests.map((entry) => entry.model)).toEqual([
      'large-model',
      'small-model',
      'small-model',
    ]);
    expect(requests[1].messages[0].content).toContain('维护对话记忆摘要');
    expect(estimateMessagesTokens(requests[1].messages)).toBeLessThanOrEqual(
      profile.summaryInputTokenBudget,
    );
    expect(requests[1].max_tokens).toBe(profile.summaryTokenLimit);
    expect(estimateMessagesTokens(requests[2].messages)).toBeLessThanOrEqual(
      profile.inputTokenBudget,
    );
    expect(requests[2]).not.toHaveProperty('max_tokens');
    expect(requests[2].messages.at(-1)?.content).toBe('继续解释。');
    expect(memory.get('qqbot:test-app:user:switch-user').summary).toBe(
      answer.content,
    );
  });

  it('keeps an in-flight tool round on its original model and budget while another conversation uses the new model', async () => {
    const { agent, config, models, requests, tools } = createAgent((body) => {
      if (body.messages.at(-1)?.role === 'tool') return answer;
      if (body.model === 'small-model') return answer;
      return {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'waiting-tool',
            type: 'function',
            function: { name: 'test_tool', arguments: '{}' },
          },
        ],
      };
    }, 1);
    let markStarted!: () => void;
    let finishTool!: (value: { content: string }) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const toolResult = new Promise<{ content: string }>((resolve) => {
      finishTool = resolve;
    });
    tools.register({
      definition: {
        name: 'test_tool',
        description: 'Returns evidence',
        parameters: { type: 'object' },
      },
      execute: () => {
        markStarted();
        return toolResult;
      },
    });
    const largeReply = agent.reply({ ...request, content: '查询并整理结果。' });
    await started;
    config.set('deepseek.model', 'small-model');
    const smallProfile = models.resolve();
    await expect(
      agent.reply({ ...request, userOpenid: 'other-user' }),
    ).resolves.toBe(answer.content);
    const evidence = 'tool evidence '.repeat(3_000);
    finishTool({ content: evidence });
    await expect(largeReply).resolves.toBe(answer.content);

    expect(requests.map((entry) => entry.model)).toEqual([
      'large-model',
      'small-model',
      'large-model',
    ]);
    expect(
      estimateMessagesTokens(requests[1].messages, tools.getDefinitions()),
    ).toBeLessThanOrEqual(smallProfile.inputTokenBudget);
    expect(requests[1].messages.at(-1)?.content).toContain('截断');
    expect(requests[2].tool_choice).toBe('none');
    expect(requests.every((entry) => !('max_tokens' in entry))).toBe(true);
    expect(requests[2].messages.at(-1)?.content).toBe(evidence);
  });

  it('uses the same model snapshot for summary and answer even if configuration changes during the summary', async () => {
    const app = createAgent((body) => {
      if (body.messages[0].content?.includes('维护对话记忆摘要')) {
        app.config.set('deepseek.model', 'small-model');
      }
      return answer;
    });
    app.memory.append(
      'qqbot:test-app:user:switch-user',
      ...Array.from({ length: 4 }, (_, index) => ({
        role: (index % 2 ? 'assistant' : 'user') as 'assistant' | 'user',
        content: 'history '.repeat(20_000 / 4),
      })),
    );

    await expect(
      app.agent.reply({ ...request, content: '请回顾刚才的讨论。' }),
    ).resolves.toBe(answer.content);

    expect(app.requests[0].messages[0].content).toContain('维护对话记忆摘要');
    expect(app.requests.map((entry) => entry.model)).toEqual([
      'large-model',
      'large-model',
    ]);
    expect(app.models.resolve().model).toBe('small-model');
    expect(app.memory.get('qqbot:test-app:user:switch-user').summary).toBe(
      answer.content,
    );
  });
});
