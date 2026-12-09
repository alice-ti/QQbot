import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { from, of, throwError } from 'rxjs';
import { QqStreamService } from './qq-stream.service.js';
import type { QqStreamFrame } from './qq-stream-session.js';

describe('QqStreamService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_000);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const create = () => {
    const frames: QqStreamFrame[] = [];
    let acknowledged = '';
    const requests: Array<{ url: string; options: unknown }> = [];
    const http = {
      post: jest.fn((url: string, frame: QqStreamFrame, options: unknown) => {
        frames.push(structuredClone(frame));
        requests.push({ url, options });
        if (
          frame.stream_msg_id &&
          !frame.content_raw.startsWith(acknowledged)
        ) {
          return throwError(() =>
            Object.assign(new Error('immutable published prefix'), {
              code: 40007,
            }),
          );
        }
        acknowledged = frame.content_raw;
        return of({ data: { id: 'qq-stream-message' } });
      }),
    };
    const bot = { getValidAccessToken: jest.fn(async () => 'test-token') };
    const service = new QqStreamService(
      http as never,
      bot as never,
      new ConfigService({
        qq: { apiBaseUrl: 'https://qq.example.com', apiTimeoutMs: 12_000 },
      }),
    );
    return { service, frames, requests, http, bot };
  };

  it('coalesces updates into the same C2C message with fixed sequence and increasing index', async () => {
    const { service, frames, requests } = create();
    const session = service.open('user/with/slash', 'incoming-id', 2);
    await session.update('first');
    await session.update('first plus');
    await session.update('first plus latest');
    expect(frames).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(499);
    expect(frames).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    await session.complete('first plus latest complete answer');

    expect(
      frames.map((frame) => [frame.input_state, frame.content_raw]),
    ).toEqual([
      [1, 'first'],
      [1, 'first plus latest'],
      [10, 'first plus latest complete answer'],
    ]);
    expect(frames.map((frame) => frame.index)).toEqual([0, 1, 2]);
    expect(frames.every((frame) => frame.msg_seq === 2)).toBe(true);
    expect(frames[0]).not.toHaveProperty('stream_msg_id');
    expect(frames[1].stream_msg_id).toBe('qq-stream-message');
    expect(frames[2]).toMatchObject({
      input_mode: 'replace',
      content_type: 'markdown',
      msg_id: 'incoming-id',
      stream_msg_id: 'qq-stream-message',
    });
    expect(frames.every((frame) => !('event_id' in frame))).toBe(true);
    expect(requests[0]).toMatchObject({
      url: 'https://qq.example.com/v2/users/user%2Fwith%2Fslash/stream_messages',
      options: {
        timeout: 12_000,
        headers: { Authorization: 'QQBot test-token' },
      },
    });
    expect(session.published).toBe(true);
    expect(session.text).toBe('first plus latest complete answer');
    await session.update('ignored');
    expect(frames).toHaveLength(3);
  });

  it('waits for an in-flight generating frame before sending DONE with the latest text', async () => {
    const { service, http, frames } = create();
    let release!: (response: { data: { id: string } }) => void;
    let started!: () => void;
    const start = new Promise<void>((resolve) => {
      started = resolve;
    });
    const response = new Promise<{ data: { id: string } }>((resolve) => {
      release = resolve;
    });
    http.post.mockImplementationOnce((_url, frame) => {
      frames.push(structuredClone(frame));
      started();
      return from(response);
    });
    const session = service.open('user', 'incoming', 1);
    const first = session.update('draft');
    await start;
    await session.update('draft pending latest');
    const completed = session.complete('draft final');
    expect(frames).toHaveLength(1);
    release({ data: { id: 'qq-stream-message' } });
    await Promise.all([first, completed]);

    expect(frames.map((frame) => frame.input_state)).toEqual([1, 10]);
    expect(frames[1].content_raw).toBe('draft final');
    expect(frames[1].stream_msg_id).toBe('qq-stream-message');
  });

  it('resets pending text while preserving the native message and sequence', async () => {
    const { service, frames } = create();
    const session = service.open('user', 'incoming', 3);
    await session.update('old');
    await session.update('old pending');
    await session.reset();
    await jest.advanceTimersByTimeAsync(500);
    expect(frames).toHaveLength(1);
    await session.update('new attempt');
    await session.complete();

    expect(frames.map((frame) => frame.content_raw)).toEqual([
      'old',
      'old\n\nnew attempt',
      'old\n\nnew attempt',
    ]);
    expect(frames.every((frame) => frame.msg_seq === 3)).toBe(true);
  });

  it('does not publish pending updates or a late DONE after cancellation', async () => {
    const { service, frames } = create();
    const controller = new AbortController();
    const session = service.open('user', 'incoming', 1, controller.signal);
    await session.update('visible');
    await session.update('must not arrive');
    const reason = new DOMException('Stopped', 'AbortError');
    controller.abort(reason);
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(session.complete()).rejects.toBe(reason);
    expect(frames).toHaveLength(1);
  });

  it('waits for an in-flight old round before fixing the next round published prefix', async () => {
    const { service, http, frames } = create();
    let release!: (response: { data: { id: string } }) => void;
    let started!: () => void;
    const start = new Promise<void>((resolve) => {
      started = resolve;
    });
    const response = new Promise<{ data: { id: string } }>((resolve) => {
      release = resolve;
    });
    http.post.mockImplementationOnce((_url, frame) => {
      frames.push(structuredClone(frame));
      started();
      return from(response);
    });
    const session = service.open('user', 'incoming', 1);
    const first = session.update('old published round');
    await start;
    let resetFinished = false;
    const resetting = session.reset().then(() => {
      resetFinished = true;
    });
    await Promise.resolve();
    expect(resetFinished).toBe(false);
    release({ data: { id: 'qq-stream-message' } });
    await Promise.all([first, resetting]);
    await jest.advanceTimersByTimeAsync(500);
    await session.update('new answer');
    await session.complete('new answer complete');

    expect(frames.map((frame) => frame.content_raw)).toEqual([
      'old published round',
      'old published round\n\nnew answer',
      'old published round\n\nnew answer complete',
    ]);
    expect(frames[1].content_raw.startsWith(frames[0].content_raw)).toBe(true);
    expect(frames[2].content_raw.startsWith(frames[1].content_raw)).toBe(true);
  });

  it('appends an explicit complete correction instead of modifying an immutable published prefix', async () => {
    const { service, frames } = create();
    const session = service.open('user', 'incoming', 1);
    await session.update('published draft');
    await session.complete('corrected final answer');

    expect(frames[1].content_raw).toBe(
      'published draft\n\n最终答复已更新，以下为完整内容：\ncorrected final answer',
    );
    expect(frames[1].input_state).toBe(10);
    expect(session.text).toBe('corrected final answer');
  });

  it('retains a submitted prefix accepted by QQ even when the update response failed before a round reset', async () => {
    const { service, http, frames } = create();
    const session = service.open('user', 'incoming', 1);
    await session.update('A');
    await jest.advanceTimersByTimeAsync(500);
    let accepted = 'A';
    http.post.mockImplementationOnce((_url, frame) => {
      expect(frame.content_raw.startsWith(accepted)).toBe(true);
      accepted = frame.content_raw;
      frames.push(structuredClone(frame));
      return throwError(
        () => new Error('response connection closed after acceptance'),
      );
    });
    await expect(session.update('AB')).rejects.toThrow(
      'response connection closed',
    );
    expect(session.text).toBe('A');
    await session.reset();
    http.post.mockImplementationOnce((_url, frame) => {
      frames.push(structuredClone(frame));
      if (!frame.content_raw.startsWith(accepted)) {
        return throwError(() =>
          Object.assign(new Error('immutable published prefix'), {
            code: 40007,
          }),
        );
      }
      accepted = frame.content_raw;
      return of({ data: { id: 'qq-stream-message' } });
    });

    await session.complete('new final answer');

    expect(frames.at(-1)).toMatchObject({
      content_raw: 'AB\n\nnew final answer',
      input_state: 10,
      stream_msg_id: 'qq-stream-message',
      msg_seq: 1,
    });
    expect(session.text).toBe('new final answer');
  });

  it('does not reopen an unconfirmed failed stream and can recover a later failed update with DONE', async () => {
    const first = create();
    const error = new Error('QQ unavailable');
    first.http.post.mockImplementationOnce(() => throwError(() => error));
    const unopened = first.service.open('user', 'incoming', 1);
    await expect(unopened.update('draft')).rejects.toBe(error);
    await expect(unopened.complete('final')).rejects.toBe(error);
    expect(first.http.post).toHaveBeenCalledTimes(1);
    unopened.cancel();

    const second = create();
    const existing = second.service.open('user', 'incoming', 1);
    await existing.update('confirmed');
    await jest.advanceTimersByTimeAsync(500);
    second.http.post.mockImplementationOnce(() => throwError(() => error));
    await expect(existing.update('confirmed uncertain update')).rejects.toBe(
      error,
    );
    await existing.complete('confirmed final');
    expect(second.frames.at(-1)).toMatchObject({
      input_state: 10,
      content_raw:
        'confirmed uncertain update\n\n最终答复已更新，以下为完整内容：\nconfirmed final',
      stream_msg_id: 'qq-stream-message',
      msg_seq: 1,
    });
  });
});
