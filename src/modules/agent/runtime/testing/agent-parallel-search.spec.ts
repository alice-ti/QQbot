import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import type { AgentToolCall, AgentToolResult } from '../../interfaces/index.js';
import { config, createService } from './agent.fixture.js';

describe('Agent parallel search integration', () => {
  it('preserves tool call order and finishes when subsequent searches all reuse results', async () => {
    const registry = new AgentToolRegistryService();
    const memory = new ConversationMemoryService(config);
    const releases = new Map<string, (result: AgentToolResult) => void>();
    const started: string[] = [];
    let markStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    registry.register({
      isConcurrencySafe: () => true,
      definition: {
        name: 'web_search',
        description: 'Search for evidence',
        parameters: { type: 'object' },
      },
      execute: (args) => {
        const { query } = args as { query: string };
        started.push(query);
        const result = new Promise<AgentToolResult>((resolve) => {
          releases.set(query, resolve);
        });
        if (started.length === 2) markStarted();
        return result;
      },
    });
    let modelCalls = 0;
    const service = createService(
      {
        complete: async (messages, _tools, options) => {
          modelCalls += 1;
          if (modelCalls === 3) {
            expect(options?.toolChoice).toBe('none');
            expect(
              messages.filter((message) => message.role === 'tool'),
            ).toHaveLength(5);
            return { message: { role: 'assistant', content: '整理完成' } };
          }
          if (modelCalls === 2) {
            expect(messages.slice(-3)).toEqual([
              {
                role: 'tool',
                name: 'web_search',
                tool_call_id: 'search-1-0',
                content: '证据 A',
              },
              {
                role: 'tool',
                name: 'web_search',
                tool_call_id: 'search-1-1',
                content: '证据 B',
              },
              {
                role: 'tool',
                name: 'web_search',
                tool_call_id: 'search-1-2',
                content: '证据 A',
              },
            ]);
          }
          const queries = modelCalls === 1 ? ['a', 'b', 'a'] : ['a', 'b'];
          const toolCalls: AgentToolCall[] = queries.map((query, index) => ({
            id: `search-${modelCalls}-${index}`,
            type: 'function',
            function: {
              name: 'web_search',
              arguments: JSON.stringify({ query }),
            },
          }));
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: toolCalls,
            },
          };
        },
      },
      memory,
      registry,
    );

    const reply = service.reply({
      scope: 'user',
      userOpenid: 'parallel-user',
      messageId: 'parallel-message',
      content: '搜索并整理资料',
    });
    await bothStarted;
    expect(started).toEqual(['a', 'b']);
    releases.get('b')!({ content: '证据 B' });
    releases.get('a')!({ content: '证据 A' });

    await expect(reply).resolves.toBe('整理完成');
    expect(started).toEqual(['a', 'b']);
    expect(modelCalls).toBe(3);
    expect(memory.get('qqbot:test-app:user:parallel-user').messages).toEqual([
      { role: 'user', content: '搜索并整理资料' },
      { role: 'assistant', content: '整理完成' },
    ]);
  });
});
