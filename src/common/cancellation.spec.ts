import { jest } from '@jest/globals';
import { runWithAbort, throwIfAborted } from './cancellation.js';

describe('cancellation boundaries', () => {
  it('preserves the original reason before work begins', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Task expired', 'TimeoutError');
    controller.abort(reason);
    const work = jest.fn(async () => 'unexpected');

    expect(() => throwIfAborted(controller.signal)).toThrow(reason);
    await expect(runWithAbort(work, controller.signal)).rejects.toBe(reason);
    expect(work).not.toHaveBeenCalled();
  });

  it('stops waiting for uncooperative work while observing its late rejection', async () => {
    let fail!: (error: Error) => void;
    const work = new Promise<string>((_resolve, reject) => {
      fail = reject;
    });
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    const result = runWithAbort(() => work, controller.signal);
    const reason = new DOMException('Stopped', 'AbortError');
    const cancelled = expect(result).rejects.toBe(reason);
    await Promise.resolve();
    controller.abort(reason);
    await cancelled;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    fail(new Error('Late failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('removes the listener after successful work', async () => {
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    await expect(
      runWithAbort(async () => 'done', controller.signal),
    ).resolves.toBe('done');
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
