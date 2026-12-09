import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { PassThrough, Readable } from 'node:stream';
import {
  createStreamingProvider,
  delta,
  done,
  finish,
  flushStream,
  successfulStream,
  transportFailure,
} from './deepseek-stream.fixture.js';

describe('DeepSeekProvider streamed request boundaries', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const messages = [{ role: 'user' as const, content: '请解释' }];
  const fakeTime = () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Math, 'random').mockReturnValue(0);
  };

  it('requests streamed usage and forwards only content deltas without imposing max_tokens', async () => {
    const { provider, bodies, configs } = createStreamingProvider(() =>
      successfulStream(),
    );
    const received: string[] = [];
    const completion = await provider.complete(messages, [], {
      onContentDelta: (text) => {
        received.push(text);
      },
      reasoningEffort: 'low',
    });
    expect(bodies[0]).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'low',
    });
    expect(bodies[0]).not.toHaveProperty('max_tokens');
    expect(configs[0]).toMatchObject({ responseType: 'stream' });
    expect(received).toEqual(['完整答案']);
    expect(completion.message.content).toBe('完整答案');
    expect(completion.firstTokenLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it.each(['transport disconnect', 'missing DONE', 'empty choices'])(
    'retries %s only while no visible content has been delivered',
    async (failure) => {
      fakeTime();
      let calls = 0;
      const { provider, bodies } = createStreamingProvider(() => {
        calls += 1;
        if (calls > 1) return successfulStream();
        if (failure === 'empty choices') return Readable.from([done]);
        return Readable.from(
          (async function* () {
            yield delta({
              reasoning_content: '不能公开，也不能写入下一次重试请求',
            });
            if (failure === 'transport disconnect') throw transportFailure();
          })(),
        );
      });
      const received: string[] = [];
      const execution = provider.complete(messages, [], {
        onContentDelta: (text) => {
          received.push(text);
        },
        reasoningEffort: 'high',
      });
      await flushStream();
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(10);
      await expect(execution).resolves.toMatchObject({
        finishReason: 'stop',
        message: { content: '完整答案' },
      });
      expect(calls).toBe(2);
      expect(received).toEqual(['完整答案']);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('does not retry a disconnect after content delivery or return its unfinished tools', async () => {
    let calls = 0;
    const { provider } = createStreamingProvider(() => {
      calls += 1;
      return Readable.from(
        (async function* () {
          yield delta({ content: '已显示的正文' });
          yield delta({
            tool_calls: [
              {
                index: 0,
                id: 'partial',
                function: { name: 'web_search', arguments: '{' },
              },
            ],
          });
          throw transportFailure();
        })(),
      );
    });
    const received: string[] = [];
    const completion = await provider.complete(messages, [], {
      onContentDelta: (text) => {
        received.push(text);
      },
    });
    expect(calls).toBe(1);
    expect(received).toEqual(['已显示的正文']);
    expect(completion).toMatchObject({
      finishReason: 'aborted',
      message: { content: '已显示的正文' },
    });
    expect(completion.message).not.toHaveProperty('tool_calls');
  });

  it('releases an unread HTTP error response before honoring Retry-After and retrying', async () => {
    fakeTime();
    const errorBody = new PassThrough();
    let calls = 0;
    const { provider } = createStreamingProvider(() => {
      calls += 1;
      if (calls === 1)
        throw {
          response: {
            status: 429,
            headers: { 'retry-after': '0.02' },
            data: errorBody,
          },
        };
      return successfulStream();
    });
    const execution = provider.complete(messages, [], {
      onContentDelta: () => undefined,
    });
    await flushStream();
    expect(errorBody.destroyed).toBe(true);
    await jest.advanceTimersByTimeAsync(20);
    await expect(execution).resolves.toMatchObject({ finishReason: 'stop' });
    expect(calls).toBe(2);
  });

  it('does not retry callback rejection even when the error resembles a transport failure', async () => {
    fakeTime();
    let calls = 0;
    const error = transportFailure();
    const { provider } = createStreamingProvider(() => {
      calls += 1;
      return successfulStream();
    });
    await expect(
      provider.complete(messages, [], {
        onContentDelta: () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(calls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves completed malformed tool arguments to executor validation without another model request', async () => {
    let calls = 0;
    const { provider } = createStreamingProvider(() => {
      calls += 1;
      return Readable.from([
        delta({
          tool_calls: [
            {
              index: 0,
              id: 'call',
              function: { name: 'web_search', arguments: '{' },
            },
          ],
        }),
        finish('tool_calls'),
        done,
      ]);
    });
    const completion = await provider.complete(messages, [], {
      onContentDelta: () => undefined,
    });
    expect(calls).toBe(1);
    expect(completion.finishReason).toBe('tool_calls');
    expect(completion.message.tool_calls?.[0].function.arguments).toBe('{');
  });

  it.each(['length', 'content_filter'])(
    'does not retry a complete %s response',
    async (reason) => {
      let calls = 0;
      const { provider } = createStreamingProvider(() => {
        calls += 1;
        return Readable.from([
          delta({ reasoning_content: '内部思考' }),
          finish(reason),
          done,
        ]);
      });
      const completion = await provider.complete(messages, [], {
        onContentDelta: () => undefined,
      });
      expect(completion.finishReason).toBe(reason);
      expect(calls).toBe(1);
    },
  );

  it('stops an open response on the original cancellation reason without retrying', async () => {
    const source = new PassThrough();
    let calls = 0;
    const { provider } = createStreamingProvider(() => {
      calls += 1;
      return source;
    });
    const controller = new AbortController();
    const reason = new DOMException('stopped', 'AbortError');
    const execution = provider.complete(messages, [], {
      signal: controller.signal,
      onContentDelta: () => undefined,
    });
    const rejection = expect(execution).rejects.toBe(reason);
    source.write(delta({ reasoning_content: '内部思考' }));
    await flushStream();
    controller.abort(reason);
    await rejection;
    expect(calls).toBe(1);
    expect(source.destroyed).toBe(true);
  });

  it('enforces the same absolute request budget while reading a streamed response', async () => {
    fakeTime();
    const source = new PassThrough();
    const { provider, bodies } = createStreamingProvider(() => source);
    const execution = provider.complete(messages, [], {
      deadlineAt: Date.now() + 50,
      onContentDelta: () => undefined,
    });
    const rejection = expect(execution).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    source.write(delta({ reasoning_content: '内部思考' }));
    await flushStream();
    await jest.advanceTimersByTimeAsync(50);
    await rejection;
    expect(bodies).toHaveLength(1);
    expect(source.destroyed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
