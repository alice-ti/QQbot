import { ConfigService } from '@nestjs/config';
import { AgentUsageLogger } from './agent-usage-logger.service.js';
import { ConversationSummaryService } from './conversation-summary.service.js';
import {
  estimateMessagesTokens,
  estimateTextTokens,
} from './agent-token-estimator.js';
import { AgentModelService } from '../models/agent-model.service.js';
import type {
  AgentCompletion,
  AgentMessage,
  AgentProvider,
} from '../interfaces/index.js';

describe('ConversationSummaryService', () => {
  it('fits escaped source to the selected model window while keeping summary instructions', async () => {
    const config = new ConfigService({
      deepseek: {
        model: 'small-model',
        modelProfiles: { 'small-model': { contextWindowTokens: 1_200 } },
      },
      agent: {
        outputTokenLimit: 128,
        summaryTokenLimit: 64,
        contextSafetyMarginTokens: 128,
      },
    });
    const models = new AgentModelService(config);
    const profile = models.resolve();
    const calls: AgentMessage[][] = [];
    const provider: AgentProvider = {
      complete: async (messages, tools, options) => {
        calls.push(structuredClone(messages));
        expect(tools).toEqual([]);
        expect(options).toEqual({ model: 'small-model', maxTokens: 64 });
        expect(estimateMessagesTokens(messages)).toBeLessThanOrEqual(
          profile.summaryInputTokenBudget,
        );
        return {
          message: { role: 'assistant', content: '已确认的事实'.repeat(100) },
        };
      },
    };
    const service = new ConversationSummaryService(
      provider,
      new AgentUsageLogger(),
      models,
    );
    const messages: AgentMessage[] = [
      { role: 'user', content: '"\\\n😀'.repeat(3_000) },
      { role: 'assistant', content: 'existing answer'.repeat(300) },
    ];
    const original = structuredClone(messages);

    const summary = await service.summarize(
      'escaped-source',
      undefined,
      messages,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0][0].content).toContain('不要编造信息');
    expect(calls[0][1].content).toContain('摘要来源因模型窗口限制被截断');
    expect(estimateTextTokens(summary)).toBeLessThanOrEqual(64);
    expect(messages).toEqual(original);
  });

  it('keeps concurrent summaries on their request model and output limit', async () => {
    let selectedModel = 'small-model';
    const configured = new ConfigService({
      deepseek: {
        modelProfiles: {
          'small-model': { contextWindowTokens: 1_000, maxOutputTokens: 32 },
          'large-model': { contextWindowTokens: 4_000, maxOutputTokens: 256 },
        },
      },
      agent: {
        outputTokenLimit: 128,
        summaryTokenLimit: 128,
        contextSafetyMarginTokens: 64,
      },
    });
    const config = {
      get: (key: string) =>
        key === 'deepseek.model' ? selectedModel : configured.get(key),
    } as ConfigService;
    const models = new AgentModelService(config);
    const smallProfile = models.resolve();
    let markStarted!: () => void;
    let finishSmall!: (value: AgentCompletion) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const smallCompletion = new Promise<AgentCompletion>((resolve) => {
      finishSmall = resolve;
    });
    const answer: AgentCompletion = {
      message: { role: 'assistant', content: '事实'.repeat(100) },
    };
    const calls: string[] = [];
    const provider: AgentProvider = {
      complete: async (messages, _tools, options) => {
        calls.push(options!.model!);
        const profile =
          options?.model === 'small-model' ? smallProfile : models.resolve();
        expect(estimateMessagesTokens(messages)).toBeLessThanOrEqual(
          profile.summaryInputTokenBudget,
        );
        expect(options?.maxTokens).toBe(profile.summaryTokenLimit);
        if (options?.model === 'small-model') {
          markStarted();
          return smallCompletion;
        }
        return answer;
      },
    };
    const service = new ConversationSummaryService(
      provider,
      new AgentUsageLogger(),
      models,
    );
    const source: AgentMessage[] = [
      { role: 'user', content: 'fact '.repeat(2_000) },
    ];
    const small = service.summarize(
      'small',
      undefined,
      source,
      undefined,
      smallProfile,
    );
    await started;
    selectedModel = 'large-model';

    const large = await service.summarize('large', undefined, source);
    finishSmall(answer);
    const smallAnswer = await small;

    expect(calls).toEqual(['small-model', 'large-model']);
    expect(estimateTextTokens(smallAnswer)).toBeLessThanOrEqual(32);
    expect(estimateTextTokens(large)).toBeLessThanOrEqual(128);
    expect(large.length).toBeGreaterThan(smallAnswer.length);
  });

  it('fails before the request when the model window cannot fit summary instructions', async () => {
    const config = new ConfigService({
      deepseek: {
        model: 'tiny-model',
        modelProfiles: { 'tiny-model': { contextWindowTokens: 100 } },
      },
      agent: {
        outputTokenLimit: 1,
        summaryTokenLimit: 1,
        contextSafetyMarginTokens: 0,
      },
    });
    let calls = 0;
    const service = new ConversationSummaryService(
      {
        complete: async () => {
          calls += 1;
          return { message: { role: 'assistant', content: 'unexpected' } };
        },
      },
      new AgentUsageLogger(),
      new AgentModelService(config),
    );

    await expect(
      service.summarize('tiny', undefined, [
        { role: 'user', content: 'long source'.repeat(100) },
      ]),
    ).rejects.toThrow(
      'Model summary input budget cannot fit system instructions',
    );
    expect(calls).toBe(0);
  });

  it.each(['AbortError', 'TimeoutError'])(
    'preserves %s when a summary arrives after cancellation',
    async (name) => {
      const config = new ConfigService({});
      const controller = new AbortController();
      let markStarted!: () => void;
      let finish!: (value: AgentCompletion) => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const completion = new Promise<AgentCompletion>((resolve) => {
        finish = resolve;
      });
      const service = new ConversationSummaryService(
        {
          complete: async (_messages, _tools, options) => {
            expect(options?.signal).toBe(controller.signal);
            markStarted();
            return completion;
          },
        },
        new AgentUsageLogger(),
        new AgentModelService(config),
      );
      const summary = service.summarize(
        'cancelled',
        undefined,
        [{ role: 'user', content: 'fact' }],
        controller.signal,
      );
      await started;
      const reason = new DOMException('Operation cancelled', name);
      controller.abort(reason);
      finish({ message: { role: 'assistant', content: 'late summary' } });

      await expect(summary).rejects.toBe(reason);
    },
  );
});
