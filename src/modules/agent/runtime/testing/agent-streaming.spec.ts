import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { AgentCompletion } from '../../interfaces/index.js';
import {
  createHarness,
  deferred,
  harnessConfig,
} from './agent-harness.fixture.js';
import { toolCompletion } from './agent.fixture.js';

describe('Agent streamed replies', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const request = {
    scope: 'user' as const,
    userOpenid: 'stream-user',
    messageId: 'stream-message',
    content: '请给出详细解释',
  };

  it('forwards public text before the model completes and archives only the completed answer', async () => {
    const started = deferred<void>();
    const completion = deferred<AgentCompletion>();
    const received: string[] = [];
    const harness = createHarness({
      complete: async (_messages, _tools, options) => {
        await options?.onContentDelta?.('第一段。');
        started.resolve();
        return completion.promise;
      },
    });
    const reply = harness.agent.reply({
      ...request,
      onContentDelta: (delta) => {
        received.push(delta);
      },
    });
    await started.promise;
    expect(received).toEqual(['第一段。']);
    expect(harness.historyWrites).toEqual([]);
    completion.resolve({
      message: {
        role: 'assistant',
        content: '第一段。第二段。',
        reasoning_content: '内部推理',
      },
      finishReason: 'stop',
      firstTokenLatencyMs: 12,
    });
    await expect(reply).resolves.toBe('第一段。第二段。');
    expect(harness.historyWrites[0].assistantContent).toBe('第一段。第二段。');
    expect(
      JSON.stringify(harness.memory.get('qqbot:harness-app:user:stream-user')),
    ).not.toContain('内部推理');
  });

  it('opens a new public stream for each tool round and keeps only the final answer in memory', async () => {
    const rounds: string[][] = [];
    let round = 0;
    const harness = createHarness({
      complete: async (_messages, _tools, options) => {
        round += 1;
        await options?.onContentDelta?.(
          round === 1 ? '先读取网页。' : '这是网页的结论。',
        );
        if (round === 1) {
          const completion = toolCompletion('fetch', '{}');
          completion.message.content = '先读取网页。';
          return completion;
        }
        return {
          message: { role: 'assistant', content: '这是网页的结论。' },
          finishReason: 'stop',
        };
      },
    });
    harness.registry.register({
      definition: {
        name: 'test_tool',
        description: 'Read evidence',
        parameters: { type: 'object' },
      },
      execute: async () => ({ content: '网页证据' }),
    });
    await expect(
      harness.agent.reply({
        ...request,
        onRoundStart: () => {
          rounds.push([]);
        },
        onContentDelta: (delta) => {
          rounds.at(-1)!.push(delta);
        },
      }),
    ).resolves.toBe('这是网页的结论。');
    expect(rounds).toEqual([['先读取网页。'], ['这是网页的结论。']]);
    expect(harness.historyWrites[0].assistantContent).toBe('这是网页的结论。');
  });

  it('uses the regular completion path when streaming is disabled', async () => {
    const config = harnessConfig();
    config.set('agent.streamingEnabled', false);
    const delta = jest.fn();
    const start = jest.fn();
    const harness = createHarness(
      {
        complete: async (_messages, _tools, options) => {
          expect(options?.onContentDelta).toBeUndefined();
          return { message: { role: 'assistant', content: '完整回复' } };
        },
      },
      { config },
    );
    await expect(
      harness.agent.reply({
        ...request,
        onContentDelta: delta,
        onRoundStart: start,
      }),
    ).resolves.toBe('完整回复');
    expect(start).not.toHaveBeenCalled();
    expect(delta).not.toHaveBeenCalled();
  });
});
