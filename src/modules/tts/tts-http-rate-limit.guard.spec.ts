import { ConfigService } from '@nestjs/config';
import { TtsHttpRateLimitGuard } from './tts-http-rate-limit.guard.js';

describe('TtsHttpRateLimitGuard configuration', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid request limit: %s',
    (value) => {
      expect(
        () =>
          new TtsHttpRateLimitGuard(
            new ConfigService({ 'tts.httpRateLimitMax': value }),
            {} as never,
          ),
      ).toThrow('tts.httpRateLimitMax must be a positive integer');
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid request window: %s',
    (value) => {
      expect(
        () =>
          new TtsHttpRateLimitGuard(
            new ConfigService({ 'tts.httpRateLimitWindowMs': value }),
            {} as never,
          ),
      ).toThrow('tts.httpRateLimitWindowMs must be a positive integer');
    },
  );
});
