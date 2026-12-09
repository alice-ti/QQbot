import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { ConfigService } from '@nestjs/config';
import type { AgentCompletion } from '../../interfaces/index.js';
import { config, createService, toolCompletion } from './agent.fixture.js';

describe('AgentService', () => {
  it.each([
    { configuredRounds: undefined, expectedRounds: 6 },
    { configuredRounds: 2, expectedRounds: 2 },
  ])(
    'reserves a final text response after $expectedRounds tool rounds',
    async ({ configuredRounds, expectedRounds }) => {
      const serviceConfig = new ConfigService({
        qq: { appId: 'test-app' },
        agent: { maxToolRounds: configuredRounds },
      });
      const memory = new ConversationMemoryService(config);
      const registry = new AgentToolRegistryService();
      let executions = 0;
      registry.register({
        definition: {
          name: 'test_tool',
          description: 'Returns a fact',
          parameters: { type: 'object' },
        },
        execute: async () => ({ content: `fact ${++executions}` }),
      });
      let modelCalls = 0;
      const service = createService(
        {
          complete: async (messages, tools, options) => {
            modelCalls += 1;
            expect(tools).toEqual(registry.getDefinitions());
            expect(options).not.toHaveProperty('maxTokens');
            if (modelCalls <= expectedRounds) {
              expect(options?.toolChoice).not.toBe('none');
              return toolCompletion(
                `call-${modelCalls}`,
                JSON.stringify({ query: modelCalls }),
              );
            }
            expect(options?.toolChoice).toBe('none');
            expect(messages[0].content).toContain('QQ 机器人');
            expect(messages.at(-1)).toEqual({
              role: 'tool',
              name: 'test_tool',
              tool_call_id: `call-${expectedRounds}`,
              content: `fact ${expectedRounds}`,
            });
            return { message: { role: 'assistant', content: '整理后的回答' } };
          },
        },
        memory,
        registry,
        undefined,
        serviceConfig,
      );

      await expect(
        service.reply({
          scope: 'user',
          userOpenid: 'limit-user',
          messageId: 'limit-message',
          content: '查找并整理资料',
        }),
      ).resolves.toBe('整理后的回答');
      expect(executions).toBe(expectedRounds);
      expect(modelCalls).toBe(expectedRounds + 1);
      expect(memory.get('qqbot:test-app:user:limit-user').messages).toEqual([
        { role: 'user', content: '查找并整理资料' },
        { role: 'assistant', content: '整理后的回答' },
      ]);
    },
  );

  it('returns and remembers a long answer without truncating its content', async () => {
    const content = '这是完整的长回复。'.repeat(1_000);
    const memory = new ConversationMemoryService(config);
    const service = createService(
      {
        complete: async (_messages, _tools, options) => {
          expect(options).not.toHaveProperty('maxTokens');
          return { message: { role: 'assistant', content } };
        },
      },
      memory,
    );

    await expect(
      service.reply({
        scope: 'user',
        userOpenid: 'long-answer-user',
        messageId: 'long-answer-message',
        content: '请详细解释',
      }),
    ).resolves.toBe(content);
    expect(
      memory.get('qqbot:test-app:user:long-answer-user').messages.at(-1),
    ).toEqual({ role: 'assistant', content });
  });

  it('reuses equivalent tool results within and across rounds without repeating side effects', async () => {
    let executions = 0;
    let modelCalls = 0;
    const registry = new AgentToolRegistryService();
    registry.register({
      definition: {
        name: 'text_to_speech',
        description: 'Sends speech',
        parameters: { type: 'object' },
      },
      execute: async () => {
        executions += 1;
        return { content: '语音已发送' };
      },
    });
    const service = createService(
      {
        complete: async (messages, _tools, options) => {
          modelCalls += 1;
          const first = toolCompletion(
            'first',
            '{"text":"hello","settings":{"voice":"voice-1","speed":1}}',
            'text_to_speech',
          );
          const duplicate = toolCompletion(
            modelCalls === 1 ? 'same-round' : 'next-round',
            '{"settings":{"speed":1,"voice":"voice-1"},"text":"hello"}',
            'text_to_speech',
          );
          if (modelCalls === 1) {
            first.message.tool_calls!.push(duplicate.message.tool_calls![0]);
            return first;
          }
          if (modelCalls === 2) {
            expect(options?.toolChoice).not.toBe('none');
            return duplicate;
          }
          expect(options?.toolChoice).toBe('none');
          expect(messages.filter((message) => message.role === 'tool')).toEqual(
            ['first', 'same-round', 'next-round'].map((id) => ({
              role: 'tool',
              name: 'text_to_speech',
              tool_call_id: id,
              content: '语音已发送',
            })),
          );
          return { message: { role: 'assistant', content: '已发送语音' } };
        },
      },
      new ConversationMemoryService(config),
      registry,
    );

    await expect(
      service.reply({
        groupOpenid: 'tts-group',
        messageId: 'tts-message',
        content: '用语音说 hello',
      }),
    ).resolves.toBe('已发送语音');
    expect(executions).toBe(1);
    expect(modelCalls).toBe(3);
  });

  it('allows fresh tool arguments after a duplicate and resets cached results for the next reply', async () => {
    let executions = 0;
    let modelCalls = 0;
    const registry = new AgentToolRegistryService();
    registry.register({
      definition: {
        name: 'test_tool',
        description: 'Reads an ordered list',
        parameters: { type: 'object' },
      },
      execute: async () => ({ content: `result ${++executions}` }),
    });
    const service = createService(
      {
        complete: async (_messages, _tools, options) => {
          modelCalls += 1;
          expect(options?.toolChoice).not.toBe('none');
          if (modelCalls === 1 || modelCalls === 4) {
            return toolCompletion('initial', '{"values":[1,2]}');
          }
          if (modelCalls === 2) {
            const repeated = toolCompletion('repeated', '{"values":[1,2]}');
            repeated.message.tool_calls!.push(
              toolCompletion('fresh', '{"values":[2,1]}').message
                .tool_calls![0],
            );
            return repeated;
          }
          return { message: { role: 'assistant', content: 'done' } };
        },
      },
      new ConversationMemoryService(config),
      registry,
    );
    const request = {
      groupOpenid: 'ordered-group',
      messageId: 'ordered-message',
      content: 'check these values',
    };

    await expect(service.reply(request)).resolves.toBe('done');
    expect(executions).toBe(2);
    await expect(
      service.reply({ ...request, messageId: 'next-message' }),
    ).resolves.toBe('done');
    expect(executions).toBe(3);
    expect(modelCalls).toBe(5);
  });

  it.each(['empty', 'tool-call', 'provider-error'])(
    'returns a stored incomplete-answer fallback for %s during finalization',
    async (finalizationResult) => {
      const memory = new ConversationMemoryService(config);
      const registry = new AgentToolRegistryService();
      let executions = 0;
      let modelCalls = 0;
      registry.register({
        definition: {
          name: 'test_tool',
          description: 'Returns a fact',
          parameters: { type: 'object' },
        },
        execute: async () => ({ content: `fact ${++executions}` }),
      });
      const service = createService(
        {
          complete: async (_messages, _tools, options) => {
            modelCalls += 1;
            if (options?.toolChoice !== 'none') {
              return toolCompletion(`call-${modelCalls}`, '{}');
            }
            if (finalizationResult === 'provider-error') {
              throw new Error('final request failed');
            }
            return finalizationResult === 'empty'
              ? { message: { role: 'assistant', content: '  ' } }
              : toolCompletion('must-not-execute', '{"query":"more"}');
          },
        },
        memory,
        registry,
      );

      const reply = await service.reply({
        scope: 'user',
        userOpenid: 'incomplete-user',
        messageId: 'incomplete-message',
        content: '查找资料',
      });

      expect(reply).toContain('未能完成');
      expect(executions).toBe(1);
      expect(modelCalls).toBe(3);
      expect(
        memory.get('qqbot:test-app:user:incomplete-user').messages,
      ).toEqual([
        { role: 'user', content: '查找资料' },
        { role: 'assistant', content: reply },
      ]);
    },
  );

  it.each(['AbortError', 'TimeoutError'])(
    'preserves %s during finalization without committing the late answer',
    async (errorName) => {
      const memory = new ConversationMemoryService(config);
      const controller = new AbortController();
      const registry = new AgentToolRegistryService();
      registry.register({
        definition: {
          name: 'test_tool',
          description: 'Returns a fact',
          parameters: { type: 'object' },
        },
        execute: async () => ({ content: 'fact' }),
      });
      let markStarted!: () => void;
      let resolveFinal!: (value: AgentCompletion) => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const final = new Promise<AgentCompletion>((resolve) => {
        resolveFinal = resolve;
      });
      const service = createService(
        {
          complete: async (_messages, _tools, options) => {
            expect(options?.signal).toBe(controller.signal);
            if (options?.toolChoice === 'none') {
              markStarted();
              return final;
            }
            return toolCompletion('same-query', '{}');
          },
        },
        memory,
        registry,
      );
      const reply = service.reply({
        scope: 'user',
        userOpenid: 'final-cancel-user',
        messageId: 'final-cancel-message',
        content: '查找资料',
        signal: controller.signal,
      });
      await started;
      const reason = new DOMException('Operation cancelled', errorName);
      controller.abort(reason);
      resolveFinal({ message: { role: 'assistant', content: 'late answer' } });

      await expect(reply).rejects.toBe(reason);
      expect(
        memory.get('qqbot:test-app:user:final-cancel-user').messages,
      ).toEqual([]);
    },
  );

  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid maximum tool round count of %s',
    (maxToolRounds) => {
      expect(() =>
        createService(
          {
            complete: async () => ({
              message: { role: 'assistant', content: 'unused' },
            }),
          },
          new ConversationMemoryService(config),
          new AgentToolRegistryService(),
          undefined,
          new ConfigService({ agent: { maxToolRounds } }),
        ),
      ).toThrow('agent.maxToolRounds must be a positive integer');
    },
  );
});
