import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { ConversationTaskService } from './conversation-task.service.js';

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
};

describe('ConversationTaskService', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const createService = (taskTimeoutMs = 120_000) =>
    new ConversationTaskService(new ConfigService({ qq: { taskTimeoutMs } }));

  it('defers work, serializes each conversation, and runs other conversations concurrently', async () => {
    const service = createService();
    const started = deferred();
    const firstWork = deferred();
    const calls: string[] = [];
    const first = service.enqueue('first', async () => {
      calls.push('first');
      started.resolve();
      await firstWork.promise;
    });
    const second = service.enqueue('first', async () => {
      calls.push('second');
    });
    expect(calls).toEqual([]);
    expect(service.has('first')).toBe(true);
    await started.promise;

    const unrelated = service.enqueue('other', async () => {
      calls.push('other');
    });
    await expect(unrelated).resolves.toEqual({ status: 'completed' });
    expect(calls).toEqual(['first', 'other']);
    firstWork.resolve();
    await expect(first).resolves.toEqual({ status: 'completed' });
    await expect(second).resolves.toEqual({ status: 'completed' });
    expect(calls).toEqual(['first', 'other', 'second']);
    expect(service.has('first')).toBe(false);
    expect(service.has('other')).toBe(false);
  });

  it('cancels running and queued work without letting old cleanup remove the next batch', async () => {
    const service = createService();
    const started = deferred();
    const oldWork = deferred();
    const newWork = deferred();
    const newStarted = deferred();
    const queuedWork = jest.fn(async () => undefined);
    let stoppedSignal: AbortSignal;
    const old = service.enqueue('conversation', async ({ signal }) => {
      stoppedSignal = signal;
      started.resolve();
      await oldWork.promise;
    });
    const queued = service.enqueue('conversation', queuedWork);
    await started.promise;

    service.stop('conversation');
    expect(stoppedSignal!.aborted).toBe(true);
    expect(stoppedSignal!.reason).toMatchObject({ name: 'AbortError' });
    expect(service.has('conversation')).toBe(false);
    const next = service.enqueue('conversation', async ({ signal }) => {
      expect(signal.aborted).toBe(false);
      newStarted.resolve();
      await newWork.promise;
    });
    await newStarted.promise;
    await expect(old).resolves.toMatchObject({ status: 'cancelled' });
    await expect(queued).resolves.toMatchObject({ status: 'cancelled' });
    expect(queuedWork).not.toHaveBeenCalled();
    expect(service.has('conversation')).toBe(true);

    // The task boundary keeps observing a late failure of abandoned work.
    oldWork.reject(new Error('late failure after stop'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(service.has('conversation')).toBe(true);
    newWork.resolve();
    await expect(next).resolves.toEqual({ status: 'completed' });
    expect(service.has('conversation')).toBe(false);
  });

  it('skips a batch stopped before the deferred work starts', async () => {
    const service = createService();
    const work = jest.fn(async () => undefined);
    const result = service.enqueue('conversation', work);
    service.stop('conversation');

    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
    expect(work).not.toHaveBeenCalled();
    await service.drain();
  });

  it('reports ordinary failures without rejecting or poisoning the queue', async () => {
    const service = createService();
    const failure = new Error('work failed');
    const failed = service.enqueue('conversation', async () => {
      throw failure;
    });
    const recovered = service.enqueue('conversation', async () => undefined);

    await expect(failed).resolves.toEqual({ status: 'failed', error: failure });
    await expect(recovered).resolves.toEqual({ status: 'completed' });
  });

  it('times out only the running task, releases its queue, and clears its timer', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const service = createService(100);
    const started = deferred();
    const lateWork = deferred();
    let signal: AbortSignal;
    const first = service.enqueue('conversation', async (context) => {
      signal = context.signal;
      started.resolve();
      await lateWork.promise;
    });
    const second = service.enqueue('conversation', async (context) => {
      expect(context.signal.aborted).toBe(false);
    });
    await started.promise;
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(100);
    await expect(first).resolves.toMatchObject({
      status: 'timed-out',
      error: expect.objectContaining({ name: 'TimeoutError' }),
    });
    await expect(second).resolves.toEqual({ status: 'completed' });
    expect(signal!.reason).toMatchObject({ name: 'TimeoutError' });
    expect(jest.getTimerCount()).toBe(0);
    lateWork.resolve();
  });

  it('clears deadlines after normal completion and user cancellation', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const service = createService(100);
    await service.enqueue('completed', async () => undefined);
    expect(jest.getTimerCount()).toBe(0);

    const started = deferred();
    const result = service.enqueue('cancelled', async () => {
      started.resolve();
      await new Promise<void>(() => undefined);
    });
    await started.promise;
    expect(jest.getTimerCount()).toBe(1);
    service.stop('cancelled');
    await expect(result).resolves.toMatchObject({ status: 'cancelled' });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('assigns an execution deadline and unique trace when work actually starts', async () => {
    const service = createService(500);
    const contexts: { deadlineAt: number; traceId: string }[] = [];
    await service.enqueue('one', async (context) => {
      contexts.push(context);
      expect(context.deadlineAt).toBeGreaterThanOrEqual(Date.now());
      expect(context.deadlineAt).toBeLessThanOrEqual(Date.now() + 500);
    });
    await service.enqueue('two', async (context) => {
      contexts.push(context);
    });
    expect(contexts[0].traceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(contexts[0].traceId).not.toBe(contexts[1].traceId);
  });

  it('finishes the trace promptly on stop even when work ignores cancellation', async () => {
    const config = new ConfigService({ qq: { taskTimeoutMs: 1_000 } });
    const finished: unknown[][] = [];
    const service = new ConversationTaskService(config, {
      finish: (...args: unknown[]) => finished.push(args),
    } as never);
    const started = deferred();
    const ignored = deferred();
    let traceId: string;
    const task = service.enqueue('one', async (context) => {
      traceId = context.traceId;
      started.resolve();
      await ignored.promise;
    });
    await started.promise;
    service.stop('one');
    await expect(task).resolves.toMatchObject({ status: 'cancelled' });
    expect(finished).toEqual([
      [
        traceId!,
        'cancelled',
        expect.objectContaining({
          errorCode: 'AbortError',
          queueWaitMs: expect.any(Number),
        }),
      ],
    ]);
    ignored.resolve();
  });

  it('rejects tasks beyond the shared pending capacity without starting them', async () => {
    const service = new ConversationTaskService(
      new ConfigService({ qq: { maxPendingMessages: 1 } }),
    );
    const started = deferred();
    const finish = deferred();
    const active = service.enqueue('one', async () => {
      started.resolve();
      await finish.promise;
    });
    await started.promise;
    const rejected = jest.fn(async () => undefined);
    await expect(service.enqueue('two', rejected)).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ name: 'ConversationQueueFullError' }),
    });
    expect(rejected).not.toHaveBeenCalled();
    finish.resolve();
    await active;
    await expect(service.enqueue('two', rejected)).resolves.toEqual({
      status: 'completed',
    });
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it('reserves bounded control capacity when the ordinary queue is full', async () => {
    const service = new ConversationTaskService(
      new ConfigService({
        qq: { maxPendingMessages: 1, maxPendingControlMessages: 1 },
      }),
    );
    const ordinaryStarted = deferred();
    const ordinaryFinish = deferred();
    const controlStarted = deferred();
    const controlFinish = deferred();
    const ordinary = service.enqueue('ordinary', async () => {
      ordinaryStarted.resolve();
      await ordinaryFinish.promise;
    });
    await ordinaryStarted.promise;
    const control = service.enqueue(
      'control',
      async () => {
        controlStarted.resolve();
        await controlFinish.promise;
      },
      { control: true },
    );
    await controlStarted.promise;
    await expect(
      service.enqueue('extra-control', async () => undefined, {
        control: true,
      }),
    ).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({ name: 'ConversationQueueFullError' }),
    });
    ordinaryFinish.resolve();
    controlFinish.resolve();
    await Promise.all([ordinary, control]);
  });

  it('drains accepted work and returns promptly after an uncooperative task is stopped', async () => {
    const service = createService();
    const started = deferred();
    const work = deferred();
    service.enqueue('conversation', async () => {
      started.resolve();
      await work.promise;
    });
    let drained = false;
    const draining = service.drain().then(() => {
      drained = true;
    });
    await started.promise;
    expect(drained).toBe(false);
    service.stop('conversation');
    await draining;
    expect(drained).toBe(true);
    work.resolve();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid task timeout: %s',
    (value) => {
      expect(() => createService(value)).toThrow(
        'qq.taskTimeoutMs must be a positive integer',
      );
    },
  );
});
