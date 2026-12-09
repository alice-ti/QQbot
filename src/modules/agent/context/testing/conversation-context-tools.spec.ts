import type {
  AgentMessage,
  AgentToolDefinition,
} from '../../interfaces/index.js';
import { estimateMessagesTokens } from '../agent-token-estimator.js';
import { runtimeService, toolCall } from './conversation-context.fixture.js';

describe('ConversationContextService', () => {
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
});
