import { ConfigService } from '@nestjs/config';
import { AgentUsageLogger } from './agent-usage-logger.service.js';
import { ConversationContextService } from './conversation-context.service.js';
import { ConversationSummaryService } from './conversation-summary.service.js';
import { ConversationMemoryService } from '../memory/conversation-memory.service.js';
import type {
  AgentCompletion,
  AgentMessage,
  AgentProvider,
  AgentToolDefinition,
} from '../interfaces/index.js';
import { estimateMessagesTokens } from './agent-token-estimator.js';
import { AgentModelService } from '../models/agent-model.service.js';

describe('ConversationContextService', () => {
  const createConfig = () =>
    new ConfigService({
      agent: {
        outputTokenLimit: 60,
        contextSafetyMarginTokens: 20,
        summaryTokenLimit: 60,
        summaryTriggerRatio: 0.8,
      },
      deepseek: {
        model: 'test-model',
        modelProfiles: { 'test-model': { contextWindowTokens: 260 } },
      },
      memory: {
        maxMessages: 20,
        maxSessions: 1000,
        idleTimeoutMs: 30 * 60 * 1000,
      },
    });

  const createService = (provider: AgentProvider) => {
    const config = createConfig();
    const memory = new ConversationMemoryService(config);
    const usage = new AgentUsageLogger();
    const models = new AgentModelService(config);
    const summary = new ConversationSummaryService(provider, usage, models);
    return {
      memory,
      service: new ConversationContextService(memory, summary, config, models),
    };
  };

  it('summarizes dropped history and keeps the latest messages within budget', async () => {
    const completions: AgentCompletion[] = [
      ...Array.from({ length: 2 }, () => ({
        message: {
          role: 'assistant' as const,
          content: '用户希望保留的事实：已经选择蓝色主题；待完成：发布。',
        },
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      })),
    ];
    const provider: AgentProvider = {
      complete: async () => completions.shift()!,
    };
    const { memory, service } = createService(provider);
    const sessionKey = 'session-1';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `历史消息 ${index}，包含一些需要被摘要保留的内容。`,
      })),
    );

    const prepared = await service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
    );

    expect(prepared.summarized).toBe(true);
    expect(memory.get(sessionKey).summary).toContain('蓝色主题');
    expect(prepared.messages.at(-1)).toEqual({
      role: 'user',
      content: '当前问题',
    });
  });

  it('drops old messages when summary generation fails', async () => {
    const provider: AgentProvider = {
      complete: async () => {
        throw new Error('summary unavailable');
      },
    };
    const { memory, service } = createService(provider);
    const sessionKey = 'session-2';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `很长的历史消息 ${index}。`,
      })),
    );

    const prepared = await service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
    );

    expect(prepared.truncated).toBe(true);
    expect(memory.get(sessionKey).messages.length).toBeLessThan(8);
  });

  it('does not compact a new conversation when a cancelled summary resolves late', async () => {
    let markStarted!: () => void;
    let resolveSummary!: (value: AgentCompletion) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const completion = new Promise<AgentCompletion>((resolve) => {
      resolveSummary = resolve;
    });
    const controller = new AbortController();
    const { memory, service } = createService({
      complete: (_messages, _tools, options) => {
        expect(options?.signal).toBe(controller.signal);
        markStarted();
        return completion;
      },
    });
    const sessionKey = 'cancelled-summary';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `需要被摘要的历史消息 ${index}，保留这些事实。`,
      })),
    );
    const prepared = service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
      controller.signal,
    );
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    memory.clear(sessionKey);
    memory.append(sessionKey, { role: 'user', content: '新会话' });
    resolveSummary({ message: { role: 'assistant', content: '过期摘要' } });
    await expect(prepared).rejects.toBe(reason);
    expect(memory.get(sessionKey)).toEqual({
      summary: undefined,
      messages: [{ role: 'user', content: '新会话' }],
    });
  });

  const runtimeService = (budget = 8_000) => {
    const config = new ConfigService({
      agent: { outputTokenLimit: 2_048, contextSafetyMarginTokens: 8_192 },
      deepseek: {
        model: 'test-model',
        modelProfiles: {
          'test-model': { contextWindowTokens: budget + 2_048 + 8_192 },
        },
      },
    });
    return new ConversationContextService(
      new ConversationMemoryService(config),
      {} as never,
      config,
      new AgentModelService(config),
    );
  };

  const toolCall = (id: string) => ({
    id,
    type: 'function' as const,
    function: { name: 'web_search', arguments: '{"query":"latest news"}' },
  });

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
    { outputTokenLimit: 128, contextSafetyMarginTokens: 0, inputBudget: 1_872 },
    {
      outputTokenLimit: 256,
      contextSafetyMarginTokens: 400,
      inputBudget: 1_344,
    },
  ])(
    'reserves $outputTokenLimit output tokens and $contextSafetyMarginTokens safety tokens from the model window',
    ({ outputTokenLimit, contextSafetyMarginTokens, inputBudget }) => {
      const config = new ConfigService({
        deepseek: {
          model: 'test-model',
          modelProfiles: { 'test-model': { contextWindowTokens: 2_000 } },
        },
        agent: { outputTokenLimit, contextSafetyMarginTokens },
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
        outputTokenLimit: 128,
        summaryTokenLimit: 64,
        contextSafetyMarginTokens: 128,
      },
      deepseek: {
        modelProfiles: {
          'large-model': { contextWindowTokens: 20_000 },
          'small-model': { contextWindowTokens: 2_000 },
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
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(1_744);
    expect(service.fitRuntimeMessages(messages, [], snapshot).messages).toEqual(
      messages,
    );
    expect(service.fitRuntimeMessages(messages, []).truncated).toBe(true);
  });

  it('keeps concurrent summary and context requests on their own model snapshots', async () => {
    let selectedModel = 'small-model';
    const configured = new ConfigService({
      agent: {
        outputTokenLimit: 100,
        summaryTokenLimit: 100,
        contextSafetyMarginTokens: 100,
      },
      deepseek: {
        modelProfiles: {
          'small-model': { contextWindowTokens: 1_000 },
          'large-model': { contextWindowTokens: 4_000 },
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

  it.each([1, 2])(
    'keeps %s short tool results complete after a long question fills the budget',
    async (count) => {
      const service = runtimeService();
      const prepared = await service.prepare(
        'long-question',
        { role: 'system', content: 'system' },
        { role: 'user', content: 'current question ' + 'a'.repeat(40_000) },
        [],
      );
      expect(prepared.estimatedPromptTokens).toBe(8_000);
      const calls = Array.from({ length: count }, (_, index) =>
        toolCall(`short-${index}`),
      );
      const results: AgentMessage[] = calls.map((call) => ({
        role: 'tool',
        tool_call_id: call.id,
        content: 'The factual answer is 42.',
      }));
      const messages: AgentMessage[] = [
        ...prepared.messages,
        { role: 'assistant', content: null, tool_calls: calls },
        ...results,
      ];
      const original = structuredClone(messages);

      const fitted = service.fitRuntimeMessages(messages, []);

      expect(fitted.messages.slice(-count)).toEqual(results);
      expect(
        fitted.messages.find((message) => message.role === 'user')?.content,
      ).toContain('current question');
      expect(
        fitted.messages.find((message) => message.tool_calls)?.tool_calls,
      ).toEqual(calls);
      expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(8_000);
      expect(messages).toEqual(original);
    },
  );

  it('keeps short evidence complete alongside a much longer result and question', () => {
    const service = runtimeService();
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'current question ' + 'a'.repeat(40_000) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [toolCall('short'), toolCall('long')],
      },
      {
        role: 'tool',
        tool_call_id: 'short',
        content: 'The factual answer is 42.',
      },
      {
        role: 'tool',
        tool_call_id: 'long',
        content: 'long result '.repeat(8_000),
      },
    ];

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.messages[3]).toEqual(messages[3]);
    expect(fitted.messages[4].content).toContain('long result');
    expect(fitted.messages[4].content).toContain('截断');
    expect(fitted.messages[1].content).toContain('current question');
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(8_000);
  });

  it('releases an oversized summary before discarding short tool evidence', () => {
    const service = runtimeService();
    const result: AgentMessage = {
      role: 'tool',
      tool_call_id: 'summary-pressure',
      content: 'The factual answer is 42.',
    };
    const fitted = service.fitRuntimeMessages(
      [
        { role: 'system', content: 'system' },
        { role: 'system', content: 'old summary '.repeat(8_000) },
        { role: 'user', content: 'current question ' + 'a'.repeat(40_000) },
        {
          role: 'assistant',
          content: null,
          tool_calls: [toolCall('summary-pressure')],
        },
        result,
      ],
      [],
    );

    expect(fitted.messages.at(-1)).toEqual(result);
    expect(
      fitted.messages.find((message) => message.role === 'user')?.content,
    ).toContain('current question');
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(8_000);
  });

  it('rechecks the complete budget after generating a fresh summary', async () => {
    let summaries = 0;
    const { memory, service } = createService({
      complete: async () => {
        summaries += 1;
        return {
          message: {
            role: 'assistant',
            content: '新摘要中的已确认事实'.repeat(100),
          },
        };
      },
    });
    memory.append(
      'fresh-summary',
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `older conversation ${index} `.repeat(20),
      })),
    );

    const prepared = await service.prepare(
      'fresh-summary',
      { role: 'system', content: 'system' },
      { role: 'user', content: 'current question' },
      [],
    );

    expect(summaries).toBeGreaterThan(0);
    expect(prepared.summarized).toBe(true);
    expect(prepared.messages.at(-1)).toEqual({
      role: 'user',
      content: 'current question',
    });
    expect(estimateMessagesTokens(prepared.messages)).toBeLessThanOrEqual(180);
  });

  it('preserves the current question and tool response when search results exceed the configured budget', () => {
    const service = runtimeService();
    const messages: AgentMessage[] = [
      { role: 'system', content: '系统说明。'.repeat(100) },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: '请根据搜索结果回答当前问题' },
      { role: 'assistant', content: null, tool_calls: [toolCall('search-1')] },
      {
        role: 'tool',
        tool_call_id: 'search-1',
        content: JSON.stringify(
          Array.from({ length: 5 }, (_, index) => ({
            title: `网页 ${index}`,
            snippet: '中'.repeat(1000),
          })),
        ),
      },
    ];
    const original = structuredClone(messages);

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(fitted.messages[1]).toEqual(messages[3]);
    expect(fitted.messages[2].tool_calls).toEqual([toolCall('search-1')]);
    expect(fitted.messages[3]).toEqual(
      expect.objectContaining({ role: 'tool', tool_call_id: 'search-1' }),
    );
    expect(fitted.messages[3].content).toContain('消息因上下文预算被截断');
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(8_000);
    expect(messages).toEqual(original);
  });

  it('keeps every parallel tool call paired and budgets their escaped results without history', () => {
    const service = runtimeService(800);
    const calls = [toolCall('first'), toolCall('second')];
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'current question' },
      { role: 'assistant', content: null, tool_calls: calls },
      { role: 'tool', tool_call_id: 'first', content: '"\\\n😀'.repeat(3000) },
      {
        role: 'tool',
        tool_call_id: 'second',
        content: '另一份结果'.repeat(2000),
      },
    ];

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.messages).toHaveLength(messages.length);
    expect(fitted.messages[1]).toEqual(messages[1]);
    expect(fitted.messages[2].tool_calls).toEqual(calls);
    expect(
      fitted.messages.slice(3).map((message) => message.tool_call_id),
    ).toEqual(['first', 'second']);
    for (const message of fitted.messages.slice(3)) {
      expect(message.content).toContain('消息因上下文预算被截断');
    }
    expect(estimateMessagesTokens(fitted.messages)).toBeLessThanOrEqual(800);
  });

  it('drops complete old tool turns without leaving orphaned responses', () => {
    const service = runtimeService(250);
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: null, tool_calls: [toolCall('old')] },
      { role: 'tool', tool_call_id: 'old', content: 'old result '.repeat(500) },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'current question' },
      { role: 'assistant', content: null, tool_calls: [toolCall('current')] },
      { role: 'tool', tool_call_id: 'current', content: 'current result' },
    ];

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.messages).toEqual([messages[0], ...messages.slice(5)]);
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(250);
  });

  it('retains a tool truncation notice when an oversized summary and user message also need fitting', () => {
    const service = runtimeService(400);
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'system', content: 'summary '.repeat(1000) },
      { role: 'user', content: 'current question '.repeat(1000) },
      { role: 'assistant', content: null, tool_calls: [toolCall('current')] },
      {
        role: 'tool',
        tool_call_id: 'current',
        content: 'tool result '.repeat(1000),
      },
    ];

    const fitted = service.fitRuntimeMessages(messages, []);

    expect(fitted.messages.find((message) => message.role === 'tool')).toEqual(
      expect.objectContaining({
        tool_call_id: 'current',
        content: expect.stringContaining('截断'),
      }),
    );
    expect(
      fitted.messages.find((message) => message.role === 'user')?.content,
    ).toContain('current question');
    expect(fitted.estimatedPromptTokens).toBeLessThanOrEqual(400);
  });

  it('fails promptly when fixed instructions or tool metadata cannot fit', () => {
    const service = runtimeService(100);
    const messages: AgentMessage[] = [
      { role: 'system', content: 'system '.repeat(1000) },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'current question' },
    ];
    expect(() => service.fitRuntimeMessages(messages, [])).toThrow(
      'cannot fit system instructions and tool metadata',
    );
    const tools: AgentToolDefinition[] = [
      {
        name: 'test_tool',
        description: 'metadata '.repeat(1000),
        parameters: { type: 'object' },
      },
    ];
    expect(() =>
      service.fitRuntimeMessages(
        [
          { role: 'system', content: 'system' },
          { role: 'user', content: 'current question' },
        ],
        tools,
      ),
    ).toThrow('cannot fit system instructions and tool metadata');
  });

  it('fits prepared input using its serialized size and retains the current user message', async () => {
    const { service } = createService({
      complete: async () => {
        throw new Error('no history should need summarizing');
      },
    });
    const prepared = await service.prepare(
      'escaped-input',
      { role: 'system', content: 'system' },
      { role: 'user', content: '"\\\n😀'.repeat(3000) },
      [],
    );
    expect(prepared.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
    expect(prepared.messages[1].content).toContain('消息因上下文预算被截断');
    expect(estimateMessagesTokens(prepared.messages)).toBeLessThanOrEqual(180);
    expect(prepared.truncated).toBe(true);
  });
});
