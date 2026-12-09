import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import type { AgentCompletion } from '../../interfaces/index.js';
import { config, createService } from './agent.fixture.js';

describe('AgentService', () => {
  it('does not start a model request after the operation was cancelled', async () => {
    let calls = 0;
    const service = createService({
      complete: async () => {
        calls += 1;
        return { message: { role: 'assistant', content: 'unexpected' } };
      },
    });
    const controller = new AbortController();
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);

    await expect(
      service.reply({
        scope: 'user',
        userOpenid: 'user-1',
        messageId: 'cancelled-1',
        content: 'hello',
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(calls).toBe(0);
  });

  it('does not write a late model answer after cancellation', async () => {
    let resolveCompletion!: (value: AgentCompletion) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const completion = new Promise<AgentCompletion>((resolve) => {
      resolveCompletion = resolve;
    });
    const controller = new AbortController();
    const memory = new ConversationMemoryService(config);
    const service = createService(
      {
        complete: (_messages, _tools, options) => {
          expect(options?.signal).toBe(controller.signal);
          markStarted();
          return completion;
        },
      },
      memory,
    );
    const reply = service.reply({
      scope: 'user',
      userOpenid: 'user-1',
      messageId: 'cancelled-2',
      content: 'hello',
      signal: controller.signal,
    });
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    resolveCompletion({
      message: { role: 'assistant', content: 'late answer' },
    });
    await expect(reply).rejects.toBe(reason);
    expect(memory.get('qqbot:test-app:user:user-1').messages).toEqual([]);
  });

  it('does not execute more tools or model rounds after cancellation during a tool', async () => {
    let modelCalls = 0;
    let toolCalls = 0;
    let markStarted!: () => void;
    let rejectTool!: (error: Error) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const toolResult = new Promise<{ content: string }>((_resolve, reject) => {
      rejectTool = reject;
    });
    const registry = new AgentToolRegistryService();
    registry.register({
      definition: {
        name: 'slow_tool',
        description: 'test tool',
        parameters: { type: 'object' },
      },
      execute: () => {
        toolCalls += 1;
        markStarted();
        return toolResult;
      },
    });
    const memory = new ConversationMemoryService(config);
    const service = createService(
      {
        complete: async () => {
          modelCalls += 1;
          return {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: ['call-1', 'call-2'].map((id) => ({
                id,
                type: 'function' as const,
                function: { name: 'slow_tool', arguments: '{}' },
              })),
            },
          };
        },
      },
      memory,
      registry,
    );
    const controller = new AbortController();
    const reply = service.reply({
      groupOpenid: 'group-1',
      messageId: 'cancelled-tool',
      content: 'run tools',
      signal: controller.signal,
    });
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    rejectTool(new Error('late tool failure'));
    await expect(reply).rejects.toBe(reason);
    expect(modelCalls).toBe(1);
    expect(toolCalls).toBe(1);
    expect(memory.get('qqbot:test-app:group:group-1').messages).toEqual([]);
  });

  it('preserves a cooperative provider timeout instead of returning an ordinary error reply', async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const controller = new AbortController();
    const memory = new ConversationMemoryService(config);
    const service = createService(
      {
        complete: (_messages, _tools, options) =>
          new Promise<AgentCompletion>((_resolve, reject) => {
            const signal = options!.signal!;
            signal.throwIfAborted();
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
            markStarted();
          }),
      },
      memory,
    );

    const reply = service.reply({
      scope: 'user',
      userOpenid: 'timeout-user',
      messageId: 'timeout-message',
      content: 'hello',
      signal: controller.signal,
    });
    await started;
    const reason = new DOMException('Task deadline exceeded', 'TimeoutError');
    controller.abort(reason);

    await expect(reply).rejects.toBe(reason);
    expect(memory.get('qqbot:test-app:user:timeout-user').messages).toEqual([]);
  });

  it('forwards cancellation to image understanding and never starts a model after a late image result', async () => {
    let modelCalls = 0;
    let resolveImage!: (value: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const imageResult = new Promise<string>((resolve) => {
      resolveImage = resolve;
    });
    const controller = new AbortController();
    const memory = new ConversationMemoryService(config);
    const service = createService(
      {
        complete: async () => {
          modelCalls += 1;
          return { message: { role: 'assistant', content: 'unexpected' } };
        },
      },
      memory,
      new AgentToolRegistryService(),
      {
        describe: (_images, _prompt, signal) => {
          expect(signal).toBe(controller.signal);
          markStarted();
          return imageResult;
        },
      },
    );
    const reply = service.reply({
      scope: 'user',
      userOpenid: 'image-user',
      messageId: 'cancel-image',
      content: 'describe image',
      images: [{ url: 'https://example.com/image.png' }],
      signal: controller.signal,
    });
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    resolveImage('late image description');

    await expect(reply).rejects.toBe(reason);
    expect(modelCalls).toBe(0);
    expect(memory.get('qqbot:test-app:user:image-user').messages).toEqual([]);
  });
});
