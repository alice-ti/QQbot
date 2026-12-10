import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import {
  createStreamingReply,
  message,
  remainingText,
} from './bot-streaming-reply.fixture.js';

describe('BotStreamingReplyService fragments', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('batches small deltas, sends a first fragment early, and never repeats the confirmed prefix', async () => {
    const { service, delivered, delivery } = createStreamingReply();
    const sink = service.create(message(), 'session')!;
    for (let i = 0; i < 31; i += 1) await sink.onContentDelta('甲');
    expect(delivered).toEqual([]);
    await sink.onContentDelta('。');
    const prefix = `${'甲'.repeat(31)}。`;
    expect(delivered.map((entry) => entry.content)).toEqual([prefix]);
    const full = prefix + '甲'.repeat(218);
    await sink.onContentDelta(full.slice(32));
    await sink.finish(full);
    await sink.finish(full);

    expect(delivered.map((entry) => entry.content).join('')).toBe(full);
    expect(delivered.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(delivery.has('session')).toBe(false);
  });

  it.each(['group', 'user'] as const)(
    'reserves final slots and retains all long %s content for MORE',
    async (scope) => {
      const { service, delivered, delivery } = createStreamingReply();
      const sink = service.create(message(scope), 'session')!;
      const full = '文'.repeat(600);
      await sink.onContentDelta(full);
      await sink.finish(full);

      const quota = scope === 'group' ? 5 : 4;
      expect(delivered).toHaveLength(quota);
      expect(delivered.at(-1)!.content).toContain('/MORE');
      const initial = delivered
        .slice(0, -1)
        .map((entry) => entry.content)
        .join('');
      expect(initial + (await remainingText(delivery, 'session'))).toBe(full);
      expect(delivered.at(-1)!.sequence).toBe(quota);
    },
  );

  it('shares sequence with earlier TTS and preserves two remaining slots', async () => {
    const { service, delivered, delivery } = createStreamingReply();
    let sequence = 3;
    const sink = service.create(message(), 'session', undefined, {
      getSequence: () => sequence,
      reserveSequence: () => ++sequence,
    })!;
    const full = '答'.repeat(300);
    await sink.onContentDelta(full);
    expect(delivered).toEqual([]);
    await sink.finish(full);

    expect(delivered.map((entry) => entry.sequence)).toEqual([4, 5]);
    expect(delivered[1].content).toContain('/MORE');
    expect(
      delivered[0].content + (await remainingText(delivery, 'session')),
    ).toBe(full);
  });

  it('retains the failed fragment and subsequent content without retrying this message or replaying the agent', async () => {
    const { service, send, delivered, delivery } = createStreamingReply();
    const sink = service.create(message(), 'session')!;
    const full = `${'证'.repeat(31)}。${'证'.repeat(128)}`;
    await sink.onContentDelta(full.slice(0, 32));
    send.mockRejectedValueOnce(new Error('uncertain send'));
    await sink.onContentDelta(full.slice(32));
    await sink.finish(full);

    expect(send).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveLength(1);
    expect(
      delivered[0].content + (await remainingText(delivery, 'session')),
    ).toBe(full);
  });

  it('keeps full final content explicitly when it differs from an already published prefix', async () => {
    const { service, delivered } = createStreamingReply();
    const sink = service.create(message(), 'session')!;
    await sink.onContentDelta(`${'旧'.repeat(31)}。`);
    const final = '新'.repeat(80);
    await sink.finish(final);

    const correction = delivered
      .slice(1)
      .map((entry) => entry.content)
      .join('');
    expect(correction).toContain('最终答复已更新');
    expect(correction).toContain(final);
  });

  it('resets per-round pending text without resetting the QQ sequence or replaying prior public prelude', async () => {
    const { service, delivered } = createStreamingReply();
    const sink = service.create(message(), 'session')!;
    await sink.reset();
    const prelude = `${'前'.repeat(31)}。`;
    await sink.onContentDelta(prelude);
    await sink.reset();
    await sink.onContentDelta('后'.repeat(64));
    await sink.finish('后'.repeat(64));

    expect(delivered).toEqual([
      { content: prelude, sequence: 1 },
      { content: '后'.repeat(64), sequence: 2 },
    ]);
  });

  it('discards late content after STOP without deleting a newer reply continuation', async () => {
    const { service, send, delivery } = createStreamingReply();
    let release!: () => void;
    let started!: () => void;
    const start = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    send.mockImplementationOnce(async () => {
      started();
      await pending;
    });
    const controller = new AbortController();
    const old = service.create(message(), 'session', controller.signal)!;
    const sending = old.onContentDelta(`${'旧'.repeat(31)}。`);
    const reason = new DOMException('Stopped', 'AbortError');
    const rejection = expect(sending).rejects.toBe(reason);
    await start;
    controller.abort(reason);
    const latest = service.create(message(), 'session')!;
    const full = '新'.repeat(600);
    await latest.onContentDelta(full);
    await latest.finish(full);
    release();
    await rejection;
    await expect(old.finish('must not return')).rejects.toBe(reason);

    expect(delivery.has('session')).toBe(true);
    expect(await remainingText(delivery, 'session')).not.toContain('旧');
  });

  it('does not retain failed legacy group replies for unidentified members', async () => {
    const { service, send, delivery } = createStreamingReply();
    send.mockRejectedValue(new Error('QQ unavailable'));
    const sink = service.create(
      { ...message(), userOpenid: undefined },
      'legacy',
    )!;
    await sink.onContentDelta('文'.repeat(100));
    await sink.finish('文'.repeat(100));
    expect(delivery.has('legacy')).toBe(false);
  });
});
