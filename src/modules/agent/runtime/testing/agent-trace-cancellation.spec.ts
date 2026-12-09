import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { createHarness, deferred } from './agent-harness.fixture.js';

describe('Agent cancellation trace', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['AbortError', 'cancelled'],
    ['TimeoutError', 'timed-out'],
  ])(
    'preserves a %s terminal state without archiving the turn',
    async (name, status) => {
      const started = deferred<void>();
      const controller = new AbortController();
      const harness = createHarness({
        complete: async (_messages, _tools, options) => {
          started.resolve();
          return await new Promise((_resolve, reject) => {
            options!.signal!.addEventListener(
              'abort',
              () => reject(options!.signal!.reason),
              { once: true },
            );
          });
        },
      });
      const reply = harness.agent.reply({
        scope: 'user',
        userOpenid: 'cancel-user',
        messageId: 'cancel-message',
        content: '等待模型时取消',
        signal: controller.signal,
      });
      const reason = new DOMException('Stopped', name);
      const assertion = expect(reply).rejects.toBe(reason);
      await started.promise;
      controller.abort(reason);
      await assertion;

      const key = 'qqbot:harness-app:user:cancel-user';
      expect(harness.trace.getStatus(key)?.status).toBe(status);
      expect(harness.historyWrites).toEqual([]);
      expect(harness.memory.get(key).messages).toEqual([]);
    },
  );
});
