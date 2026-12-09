import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import {
  createStreamingReply,
  message,
  nativeFixture,
  remainingText,
} from './bot-streaming-reply.fixture.js';

describe('BotStreamingReplyService native C2C', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('updates the same C2C stream beyond ordinary fragment quotas while reserving just one sequence', async () => {
    const native = nativeFixture();
    const { service, delivered, delivery } = createStreamingReply(
      native.native,
    );
    let sequence = 0;
    const sink = service.create(message('user'), 'session', undefined, {
      getSequence: () => sequence,
      reserveSequence: () => ++sequence,
    })!;
    let full = '';
    for (let i = 0; i < 12; i += 1) {
      full += `answer-${i} `;
      await sink.onContentDelta(`answer-${i} `);
    }
    await sink.finish(full);

    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.session.update).toHaveBeenCalledTimes(12);
    expect(native.session.complete).toHaveBeenCalledWith(full);
    expect(sequence).toBe(1);
    expect(delivered).toEqual([]);
    expect(delivery.has('session')).toBe(false);
  });

  it('replaces a previous round in the same native message instead of appending a second answer', async () => {
    const native = nativeFixture();
    const { service } = createStreamingReply(native.native);
    const sink = service.create(message('user'), 'session')!;
    await sink.onContentDelta('old prelude');
    await sink.reset();
    await sink.onContentDelta('new answer');
    await sink.finish('new answer');

    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.session.reset).toHaveBeenCalledTimes(1);
    expect(native.session.update).toHaveBeenLastCalledWith('new answer');
    expect(native.session.complete).toHaveBeenCalledWith('new answer');
  });

  it('falls back to ordinary fragments only when the native stream has never confirmed a frame', async () => {
    const native = nativeFixture();
    jest
      .mocked(native.session.update)
      .mockRejectedValue(new Error('unsupported'));
    const { service, delivered, delivery } = createStreamingReply(
      native.native,
    );
    const sink = service.create(message('user'), 'session')!;
    const full = '答'.repeat(400);
    await sink.onContentDelta(full);
    await sink.finish(full);

    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.session.complete).not.toHaveBeenCalled();
    expect(delivered.map((entry) => entry.sequence)).toEqual([2, 3, 4]);
    expect(delivered.at(-1)!.content).toContain('/MORE');
    const initial = delivered
      .slice(0, -1)
      .map((entry) => entry.content)
      .join('');
    expect(initial + (await remainingText(delivery, 'session'))).toBe(full);
  });

  it('preserves the native confirmed prefix when final publication fails and keeps the remaining answer for MORE', async () => {
    const native = nativeFixture();
    jest
      .mocked(native.session.complete)
      .mockRejectedValue(new Error('QQ unavailable'));
    const { service, delivered, delivery } = createStreamingReply(
      native.native,
    );
    const sink = service.create(message('user'), 'session')!;
    const prefix = '确'.repeat(32);
    const suffix = '余'.repeat(400);
    await sink.onContentDelta(prefix);
    await sink.finish(prefix + suffix);

    expect(delivered.at(-1)!.content).toContain('/MORE');
    const following =
      delivered
        .slice(0, -1)
        .map((entry) => entry.content)
        .join('') + (await remainingText(delivery, 'session'));
    expect(following).toBe(suffix);
    expect(following).not.toContain('确');
  });

  it('disables every stream path when the shared agent streaming setting is false', () => {
    const native = nativeFixture();
    const { service, delivered, delivery } = createStreamingReply(
      native.native,
      {
        agent: { streamingEnabled: false },
      },
    );
    delivery.queue('session', ['existing'], true);

    expect(service.create(message('user'), 'session')).toBeUndefined();
    expect(native.open).not.toHaveBeenCalled();
    expect(delivered).toEqual([]);
    expect(delivery.has('session')).toBe(true);
  });

  it('does not spend a native stream sequence when the model emitted no public text', async () => {
    const native = nativeFixture();
    const { service, delivered, bodies } = createStreamingReply(native.native);
    const sink = service.create(message('user'), 'session')!;
    await sink.finish('**完整答复**');

    expect(native.open).not.toHaveBeenCalled();
    expect(delivered).toEqual([{ content: '**完整答复**', sequence: 1 }]);
    expect(bodies[0]).toMatchObject({
      msg_type: 2,
      markdown: { content: '**完整答复**' },
    });
  });

  it('does not attempt native updates for groups and cancels native timers on STOP', async () => {
    const native = nativeFixture();
    const { service, delivered, delivery } = createStreamingReply(
      native.native,
    );
    const group = service.create(message(), 'group')!;
    await group.onContentDelta('群'.repeat(32));
    await group.finish('群'.repeat(32));
    expect(native.open).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);

    const controller = new AbortController();
    const sink = service.create(message('user'), 'private', controller.signal)!;
    await sink.onContentDelta('visible');
    const reason = new DOMException('Stopped', 'AbortError');
    controller.abort(reason);
    await expect(sink.finish('late')).rejects.toBe(reason);
    expect(native.session.cancel).toHaveBeenCalled();
    expect(native.session.complete).not.toHaveBeenCalled();
    expect(delivery.has('private')).toBe(false);
  });
});
