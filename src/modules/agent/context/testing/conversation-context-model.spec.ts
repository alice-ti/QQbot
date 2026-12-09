import { ConfigService } from '@nestjs/config';
import { AgentUsageLogger } from '../agent-usage-logger.service.js';
import { ConversationContextService } from '../conversation-context.service.js';
import { ConversationSummaryService } from '../conversation-summary.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import type {
  AgentCompletion,
  AgentMessage,
  AgentProvider,
} from '../../interfaces/index.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import { toolCall } from './conversation-context.fixture.js';

describe('ConversationContextService', () => {
  it('keeps tool evidence above 64k when it fits the model context window', () => {
    const config = new ConfigService({});
    const service = new ConversationContextService(
      new ConversationMemoryService(config),
      {} as never,
      config,
      new AgentModelService(config),
    );
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'current question' },
      { role: 'assistant', content: null, tool_calls: [toolCall('large')] },
      { role: 'tool', tool_call_id: 'large', content: '中'.repeat(50_000) },
    ];

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.estimatedPromptTokens).toBeGreaterThan(64_000);
    expect(fitted.truncated).toBe(false);
    expect(fitted.messages).toEqual(messages);
  });

  it.each([
    { maxOutputTokens: 128, contextSafetyMarginTokens: 0, inputBudget: 1_872 },
    {
      maxOutputTokens: 256,
      contextSafetyMarginTokens: 400,
      inputBudget: 1_344,
    },
  ])(
    'reserves the model maximum of $maxOutputTokens output tokens and $contextSafetyMarginTokens safety tokens',
    ({ maxOutputTokens, contextSafetyMarginTokens, inputBudget }) => {
      const config = new ConfigService({
        deepseek: {
          model: 'test-model',
          modelProfiles: {
            'test-model': { contextWindowTokens: 2_000, maxOutputTokens },
          },
        },
        agent: { contextSafetyMarginTokens },
      });
      const service = new ConversationContextService(
        new ConversationMemoryService(config),
        {} as never,
        config,
        new AgentModelService(config),
      );
      const messages: AgentMessage[] = [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'current question ' + 'a'.repeat(12_000) },
        {
          role: 'assistant',
          content: null,
          tool_calls: [toolCall('reserved')],
        },
        {
          role: 'tool',
          tool_call_id: 'reserved',
          content: 'The answer is 42.',
        },
      ];

      const fitted = service.fitRuntimeMessages(messages, []);

      expect(fitted.truncated).toBe(true);
      expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(inputBudget);
      expect(fitted.estimatedPromptTokens).toBeGreaterThan(inputBudget - 4);
      expect(fitted.messages[1].content).toContain('current question');
      expect(fitted.messages[2].tool_calls).toEqual(messages[2].tool_calls);
      expect(fitted.messages[3]).toEqual(messages[3]);
    },
  );

  it('resolves the newly selected model while retaining an explicit request snapshot', () => {
    let selectedModel = 'large-model';
    const configured = new ConfigService({
      agent: {
        summaryTokenLimit: 64,
        contextSafetyMarginTokens: 128,
      },
      deepseek: {
        modelProfiles: {
          'large-model': {
            contextWindowTokens: 20_000,
            maxOutputTokens: 2_000,
          },
          'small-model': { contextWindowTokens: 2_000, maxOutputTokens: 256 },
        },
      },
    });
    const config = {
      get: (key: string) =>
        key === 'deepseek.model' ? selectedModel : configured.get(key),
    } as ConfigService;
    const models = new AgentModelService(config);
    const service = new ConversationContextService(
      new ConversationMemoryService(config),
      {} as never,
      config,
      models,
    );
    const snapshot = models.resolve();
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'a'.repeat(12_000) },
    ];
    expect(service.fitRuntimeMessages(messages, []).truncated).toBe(false);

    selectedModel = 'small-model';
    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(1_616);
    expect(service.fitRuntimeMessages(messages, [], snapshot).messages).toEqual(
      messages,
    );
    expect(service.fitRuntimeMessages(messages, []).truncated).toBe(true);
  });

  it('keeps concurrent summary and context requests on their own model snapshots', async () => {
    let selectedModel = 'small-model';
    const configured = new ConfigService({
      agent: {
        summaryTokenLimit: 100,
        contextSafetyMarginTokens: 100,
      },
      deepseek: {
        modelProfiles: {
          'small-model': { contextWindowTokens: 1_000, maxOutputTokens: 100 },
          'large-model': { contextWindowTokens: 4_000, maxOutputTokens: 400 },
        },
      },
    });
    const config = {
      get: (key: string) =>
        key === 'deepseek.model' ? selectedModel : configured.get(key),
    } as ConfigService;
    const models = new AgentModelService(config);
    const memory = new ConversationMemoryService(config);
    memory.append(
      'small-session',
      ...Array.from({ length: 8 }, (_, index) => ({
        role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: 'old fact '.repeat(70),
      })),
    );
    let markStarted!: () => void;
    let finishSummary!: (completion: AgentCompletion) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const completion = new Promise<AgentCompletion>((resolve) => {
      finishSummary = resolve;
    });
    const provider: AgentProvider = {
      complete: async (_messages, _tools, options) => {
        expect(options?.model).toBe('small-model');
        markStarted();
        return completion;
      },
    };
    const usage = new AgentUsageLogger();
    const summary = new ConversationSummaryService(provider, usage, models);
    const service = new ConversationContextService(
      memory,
      summary,
      config,
      models,
    );
    const small = service.prepare(
      'small-session',
      { role: 'system', content: 'system' },
      { role: 'user', content: 'small question' },
      [],
    );
    await started;
    selectedModel = 'large-model';
    const question: AgentMessage = {
      role: 'user',
      content: 'a'.repeat(10_000),
    };
    const large = await service.prepare(
      'large-session',
      { role: 'system', content: 'system' },
      question,
      [],
    );
    finishSummary({ message: { role: 'assistant', content: 'known fact' } });

    expect((await small).estimatedPromptTokens).toBeLessThanOrEqual(800);
    expect(large.truncated).toBe(false);
    expect(large.messages.at(-1)).toEqual(question);
  });
});
