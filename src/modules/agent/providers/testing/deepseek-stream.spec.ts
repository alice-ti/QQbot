import { jest } from '@jest/globals';
import { PassThrough, Readable } from 'node:stream';
import { readDeepSeekStream } from '../deepseek-stream.js';
import {
  AgentIncompleteStreamError,
  normalizeAgentRequestError,
} from '../agent-request-error.js';
import {
  delta,
  done,
  event,
  finish,
  flushStream,
  transportFailure,
} from './deepseek-stream.fixture.js';

describe('DeepSeek streamed completions', () => {
  afterEach(() => jest.restoreAllMocks());

  it('emits only visible content and includes final usage and first-content latency', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(180);
    const content: string[] = [];
    const completion = await readDeepSeekStream(
      Readable.from([
        ': keepalive\n\n',
        delta({ reasoning_content: '内部思考，不应发送' }),
        delta({ content: '你好' }),
        delta({ content: '🙂' }),
        finish(),
        event({
          choices: [],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 10,
            total_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 6 },
          },
        }),
        done,
      ]),
      {
        startedAt: 100,
        onContentDelta: (text) => {
          content.push(text);
        },
      },
    );
    expect(content).toEqual(['你好', '🙂']);
    expect(completion.message).toMatchObject({
      content: '你好🙂',
      reasoning_content: '内部思考，不应发送',
    });
    expect(completion).toMatchObject({
      finishReason: 'stop',
      firstTokenLatencyMs: 80,
      usage: {
        promptTokens: 20,
        completionTokens: 10,
        reasoningTokens: 6,
        totalTokens: 30,
      },
    });
  });

  it('assembles tool deltas by index and retains reasoning for the next tool round', async () => {
    const content: string[] = [];
    const completion = await readDeepSeekStream(
      Readable.from([
        delta({ reasoning_content: '先搜索，' }),
        delta({ reasoning_content: '再读取来源。' }),
        delta({
          tool_calls: [
            {
              index: 1,
              id: 'call_1',
              function: { name: 'read_document', arguments: '{}' },
            },
          ],
        }),
        delta({
          tool_calls: [
            {
              index: 0,
              id: 'call_',
              function: { name: 'web_', arguments: '{"query":' },
            },
          ],
        }),
        delta({
          tool_calls: [
            {
              index: 0,
              id: '0',
              function: { name: 'search', arguments: '"news"}' },
            },
          ],
        }),
        finish('tool_calls'),
        done,
      ]),
      {
        startedAt: Date.now(),
        onContentDelta: (text) => {
          content.push(text);
        },
      },
    );
    expect(content).toEqual([]);
    expect(completion.firstTokenLatencyMs).toBeUndefined();
    expect(completion.message).toEqual({
      role: 'assistant',
      content: null,
      reasoning_content: '先搜索，再读取来源。',
      tool_calls: [
        {
          id: 'call_0',
          type: 'function',
          function: { name: 'web_search', arguments: '{"query":"news"}' },
        },
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_document', arguments: '{}' },
        },
      ],
    });
  });

  it.each(['length', 'content_filter', 'aborted'])(
    'never publishes partial tool calls for a terminal %s reason',
    async (reason) => {
      const completion = await readDeepSeekStream(
        Readable.from([
          delta({
            tool_calls: [
              {
                index: 0,
                id: 'call',
                function: { name: 'web_search', arguments: '{"query":' },
              },
            ],
          }),
          finish(reason),
          done,
        ]),
        { startedAt: Date.now(), onContentDelta: () => undefined },
      );
      expect(completion.finishReason).toBe(reason);
      expect(completion.message).not.toHaveProperty('tool_calls');
    },
  );

  it('rejects tool fragments without a complete stream and does not release partial calls', async () => {
    const stream = Readable.from([
      delta({
        tool_calls: [
          {
            index: 0,
            id: 'call',
            function: { name: 'web_search', arguments: '{"query":' },
          },
        ],
      }),
    ]);
    await expect(
      readDeepSeekStream(stream, {
        startedAt: Date.now(),
        onContentDelta: () => undefined,
      }),
    ).rejects.toBeInstanceOf(AgentIncompleteStreamError);
    expect(stream.destroyed).toBe(true);
  });

  it('preserves completed tool arguments for the executor to validate instead of inferring a disconnect', async () => {
    const completion = await readDeepSeekStream(
      Readable.from([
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
      ]),
      { startedAt: Date.now(), onContentDelta: () => undefined },
    );
    expect(completion.finishReason).toBe('tool_calls');
    expect(completion.message.tool_calls?.[0].function.arguments).toBe('{');
  });

  it('does not release complete-looking tools when the DONE frame never arrived', async () => {
    await expect(
      readDeepSeekStream(
        Readable.from([
          delta({
            tool_calls: [
              {
                index: 0,
                id: 'call',
                function: { name: 'web_search', arguments: '{}' },
              },
            ],
          }),
          finish('tool_calls'),
        ]),
        { startedAt: Date.now(), onContentDelta: () => undefined },
      ),
    ).rejects.toBeInstanceOf(AgentIncompleteStreamError);
  });

  it('marks delivered content incomplete if DONE arrives without a finish reason', async () => {
    const completion = await readDeepSeekStream(
      Readable.from([delta({ content: '正文片段' }), done]),
      { startedAt: Date.now(), onContentDelta: () => undefined },
    );
    expect(completion).toMatchObject({
      finishReason: 'aborted',
      message: { content: '正文片段' },
    });
  });

  it('discards filtered completion content so the caller can clear its unsent buffer', async () => {
    const completion = await readDeepSeekStream(
      Readable.from([
        delta({ content: '尚未提交的正文' }),
        finish('content_filter'),
        done,
      ]),
      { startedAt: Date.now(), onContentDelta: () => undefined },
    );
    expect(completion).toMatchObject({
      finishReason: 'content_filter',
      message: { content: null },
    });
    expect(completion.message).not.toHaveProperty('tool_calls');
  });

  it('returns already delivered text as incomplete without exposing unfinished tool calls on disconnect', async () => {
    const text: string[] = [];
    const stream = Readable.from(
      (async function* () {
        yield delta({ content: '已经生成的部分' });
        yield delta({
          tool_calls: [
            {
              index: 0,
              id: 'call',
              function: { name: 'web_search', arguments: '{' },
            },
          ],
        });
        throw transportFailure();
      })(),
    );
    const completion = await readDeepSeekStream(stream, {
      startedAt: Date.now(),
      onContentDelta: (value) => {
        text.push(value);
      },
    });
    expect(text).toEqual(['已经生成的部分']);
    expect(completion).toMatchObject({
      finishReason: 'aborted',
      message: { content: '已经生成的部分' },
    });
    expect(completion.message).not.toHaveProperty('tool_calls');
    expect(stream.destroyed).toBe(true);
  });

  it('preserves a rejected callback error and marks it non-retryable even if its code looks transient', async () => {
    const error = Object.freeze(transportFailure());
    const stream = Readable.from([delta({ content: '正文' }), finish(), done]);
    await expect(
      readDeepSeekStream(stream, {
        startedAt: Date.now(),
        onContentDelta: () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(normalizeAgentRequestError(error).retryable).toBe(false);
    expect(stream.destroyed).toBe(true);
  });

  it('cancels an open stream with the original reason and releases the response', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const reason = new DOMException('stopped', 'AbortError');
    const execution = readDeepSeekStream(stream, {
      startedAt: Date.now(),
      signal: controller.signal,
      onContentDelta: () => undefined,
    });
    const rejection = expect(execution).rejects.toBe(reason);
    stream.write(delta({ reasoning_content: '不应公开' }));
    await flushStream();
    controller.abort(reason);
    await rejection;
    expect(stream.destroyed).toBe(true);
  });

  it('destroys an already cancelled stream before any data can be delivered', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const reason = new DOMException('stopped', 'AbortError');
    controller.abort(reason);
    await expect(
      readDeepSeekStream(stream, {
        startedAt: Date.now(),
        signal: controller.signal,
        onContentDelta: () => undefined,
      }),
    ).rejects.toBe(reason);
    expect(stream.destroyed).toBe(true);
  });

  it('stops waiting for an uncooperative delivery callback and observes its late rejection', async () => {
    const source = Readable.from([delta({ content: '正文' }), finish(), done]);
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let rejectLate!: (reason: Error) => void;
    const callback = new Promise<void>((_resolve, reject) => {
      rejectLate = reject;
    });
    const execution = readDeepSeekStream(source, {
      startedAt: Date.now(),
      signal: controller.signal,
      onContentDelta: () => {
        markStarted();
        return callback;
      },
    });
    await started;
    const reason = new DOMException('stopped', 'AbortError');
    const rejection = expect(execution).rejects.toBe(reason);
    controller.abort(reason);
    await rejection;
    expect(source.destroyed).toBe(true);
    rejectLate(new Error('late callback failure'));
    await flushStream();
  });
});
