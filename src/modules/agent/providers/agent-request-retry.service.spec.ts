import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentRequestRetryService } from './agent-request-retry.service.js';
import type { AgentRequestAttempt } from './agent-request-retry.service.js';

describe('AgentRequestRetryService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const createService = (overrides: Record<string, unknown> = {}) =>
    new AgentRequestRetryService(
      new ConfigService({
        agent: {
          requestMaxRetries: 2,
          requestRetryBaseDelayMs: 100,
          requestRetryMaxDelayMs: 1_000,
          ...overrides,
        },
      }),
    );
  const options = { model: 'test-model', timeoutMs: 5_000 };
  const transportError = () =>
    Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });

  it('uses bounded exponential backoff and deducts every wait from one request budget', async () => {
    const service = createService();
    const attempts: AgentRequestAttempt[] = [];
    const execution = service.run(async (attempt) => {
      attempts.push(attempt);
      if (attempt.attempt < 3) throw transportError();
      return 'complete';
    }, options);

    await jest.advanceTimersByTimeAsync(49);
    expect(attempts).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(attempts).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(99);
    expect(attempts).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(1);
    await expect(execution).resolves.toBe('complete');
    expect(attempts.map((entry) => entry.timeoutMs)).toEqual([
      5_000, 4_950, 4_850,
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('limits retry count without swallowing the last transport failure', async () => {
    let calls = 0;
    const failure = transportError();
    const execution = createService().run(async () => {
      calls += 1;
      throw failure;
    }, options);
    const rejection = expect(execution).rejects.toBe(failure);
    await jest.advanceTimersByTimeAsync(150);
    await rejection;
    expect(calls).toBe(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('honors Retry-After beyond the local backoff cap when it still fits the budget', async () => {
    let calls = 0;
    const execution = createService({ requestRetryMaxDelayMs: 100 }).run(
      async () => {
        calls += 1;
        if (calls === 1)
          throw { response: { status: 429, headers: { 'retry-after': '2' } } };
        return 'complete';
      },
      options,
    );
    await jest.advanceTimersByTimeAsync(1_999);
    expect(calls).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(execution).resolves.toBe('complete');
    expect(calls).toBe(2);
  });

  it('does not wait or retry when Retry-After cannot fit the remaining deadline', async () => {
    const failure = {
      response: { status: 429, headers: { 'retry-after': '2' } },
    };
    let calls = 0;
    await expect(
      createService().run(
        async () => {
          calls += 1;
          throw failure;
        },
        { ...options, deadlineAt: Date.now() + 1_000 },
      ),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('cancels a retry wait immediately and never starts the next attempt', async () => {
    const controller = new AbortController();
    let calls = 0;
    const execution = createService().run(
      async () => {
        calls += 1;
        throw transportError();
      },
      { ...options, signal: controller.signal },
    );
    await jest.advanceTimersByTimeAsync(0);
    const reason = new DOMException('stopped', 'AbortError');
    const rejection = expect(execution).rejects.toBe(reason);
    controller.abort(reason);
    await rejection;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not start a request whose deadline has already expired', async () => {
    let calls = 0;
    await expect(
      createService().run(
        async () => {
          calls += 1;
          return 'unexpected';
        },
        { ...options, deadlineAt: Date.now() },
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(calls).toBe(0);
  });

  it('propagates the deadline timeout without another attempt', async () => {
    let calls = 0;
    const execution = createService().run(
      ({ signal, timeoutMs }) => {
        calls += 1;
        expect(timeoutMs).toBe(120);
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
        });
      },
      { ...options, deadlineAt: Date.now() + 120 },
    );
    const rejection = expect(execution).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await jest.advanceTimersByTimeAsync(120);
    await rejection;
    expect(calls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('allows retries to be disabled', async () => {
    const failure = transportError();
    let calls = 0;
    await expect(
      createService({ requestMaxRetries: 0 }).run(async () => {
        calls += 1;
        throw failure;
      }, options),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it('logs retry metadata without request contents or upstream error text', async () => {
    const failure = Object.assign(
      new Error('SECRET prompt and Bearer private-key'),
      { code: 'ECONNRESET' },
    );
    let calls = 0;
    const execution = createService().run(async () => {
      calls += 1;
      if (calls === 1) throw failure;
      return 'complete';
    }, options);
    await jest.advanceTimersByTimeAsync(50);
    await execution;
    const warning = jest.mocked(Logger.prototype.warn).mock.calls[0][0];
    expect(typeof warning).toBe('string');
    expect(JSON.parse(warning as string)).toMatchObject({
      event: 'agent.request.retry',
      model: 'test-model',
      attempt: 2,
      code: 'ECONNRESET',
    });
    expect(warning).not.toContain('SECRET');
    expect(warning).not.toContain('private-key');
  });

  it.each([
    { requestMaxRetries: -1 },
    { requestMaxRetries: 1.5 },
    { requestRetryBaseDelayMs: 0 },
    { requestRetryMaxDelayMs: Infinity },
  ])('rejects invalid retry configuration %p', (config) => {
    expect(() => createService(config)).toThrow('agent.request');
  });
});
