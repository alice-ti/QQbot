import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { estimateMessagesTokens } from '../../context/agent-token-estimator.js';
import type {
  AgentCompletion,
  AgentMessage,
  AgentProvider,
  AgentTool,
} from '../../interfaces/index.js';
import { config, createService } from './agent.fixture.js';

describe('AgentService', () => {
  it('keeps the current question and tool pairing when a large tool result needs trimming', async () => {
    const memory = new ConversationMemoryService(config);
    memory.append(
      'qqbot:test-app:user:budget-user',
      { role: 'user', content: 'previous question' },
      { role: 'assistant', content: 'previous answer' },
    );
    const registry = new AgentToolRegistryService();
    registry.register({
      definition: {
        name: 'test_tool',
        description: 'Returns a long result',
        parameters: { type: 'object' },
      },
      execute: async () => ({ content: '查询结果'.repeat(8_000) }),
    });
    const requests: AgentMessage[][] = [];
    const provider: AgentProvider = {
      complete: async (messages) => {
        requests.push(messages.map((message) => ({ ...message })));
        return requests.length === 1
          ? {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'large-result',
                    type: 'function',
                    function: { name: 'test_tool', arguments: '{}' },
                  },
                ],
              },
            }
          : {
              message: { role: 'assistant', content: 'Answer from the result' },
            };
      },
    };
    const service = createService(provider, memory, registry);

    await expect(
      service.reply({
        scope: 'user',
        userOpenid: 'budget-user',
        messageId: 'large-result-message',
        content: 'What does the result say?',
      }),
    ).resolves.toBe('Answer from the result');

    expect(requests).toHaveLength(2);
    expect(requests[1]).toContainEqual({
      role: 'user',
      content: 'What does the result say?',
    });
    expect(requests[1].map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(requests[1].at(-1)).toEqual(
      expect.objectContaining({ role: 'tool', tool_call_id: 'large-result' }),
    );
    expect(
      estimateMessagesTokens(requests[1], registry.getDefinitions()),
    ).toBeLessThanOrEqual(8_000);
  });

  it('executes a registered tool and keeps the final answer in session memory', async () => {
    const completions: AgentCompletion[] = [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: {
                name: 'test_tool',
                arguments: JSON.stringify({ value: 'hello' }),
              },
            },
          ],
        },
      },
      {
        message: {
          role: 'assistant',
          content: 'Tool execution complete',
        },
      },
    ];
    let completionIndex = 0;
    const provider: AgentProvider = {
      complete: async () => completions[completionIndex++],
    };
    const memory = new ConversationMemoryService(config);
    const registry = new AgentToolRegistryService();
    let executedArgs: unknown;
    const tool: AgentTool = {
      definition: {
        name: 'test_tool',
        description: 'test tool',
        parameters: { type: 'object' },
      },
      execute: async (args) => {
        executedArgs = args;
        return { content: 'tool result' };
      },
    };
    registry.register(tool);
    const service = createService(provider, memory, registry);

    await expect(
      service.reply({
        content: 'call the tool',
        groupOpenid: 'group-1',
        messageId: 'message-1',
      }),
    ).resolves.toBe('Tool execution complete');

    expect(executedArgs).toEqual({ value: 'hello' });
    expect(completionIndex).toBe(2);
    expect(memory.get('qqbot:test-app:group:group-1')).toEqual({
      summary: undefined,
      messages: [
        { role: 'user', content: 'call the tool' },
        { role: 'assistant', content: 'Tool execution complete' },
      ],
    });
  });

  it('keeps a short tool result intact after a long question fills the input budget', async () => {
    const registry = new AgentToolRegistryService();
    const evidence = 'The factual answer is 42.';
    registry.register({
      definition: {
        name: 'test_tool',
        description: 'Returns a fact',
        parameters: { type: 'object' },
      },
      execute: async () => ({ content: evidence }),
    });
    const requests: AgentMessage[][] = [];
    const provider: AgentProvider = {
      complete: async (messages) => {
        requests.push(structuredClone(messages));
        return requests.length === 1
          ? {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'fact-result',
                    type: 'function',
                    function: { name: 'test_tool', arguments: '{}' },
                  },
                ],
              },
            }
          : { message: { role: 'assistant', content: 'The answer is 42.' } };
      },
    };
    const service = createService(
      provider,
      new ConversationMemoryService(config),
      registry,
    );

    await expect(
      service.reply({
        scope: 'user',
        userOpenid: 'long-question-user',
        messageId: 'short-fact-message',
        content: 'Question details '.repeat(4_000),
      }),
    ).resolves.toBe('The answer is 42.');

    expect(requests).toHaveLength(2);
    expect(requests[1].at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'fact-result',
      name: 'test_tool',
      content: evidence,
    });
    expect(
      requests[1].find((message) => message.role === 'user')?.content,
    ).toContain('Question details');
    expect(
      estimateMessagesTokens(requests[1], registry.getDefinitions()),
    ).toBeLessThanOrEqual(8_000);
  });
});
