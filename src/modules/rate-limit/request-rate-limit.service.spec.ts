import { jest } from '@jest/globals';
import { RequestRateLimitService } from './request-rate-limit.service.js';

describe('RequestRateLimitService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('allows the configured allowance and only notifies on the first rejection', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1000);
    const service = new RequestRateLimitService();

    expect(service.consume('user-1', 2, 60_000)).toEqual({
      allowed: true,
      retryAfterMs: 0,
      notify: false,
    });
    expect(service.consume('user-1', 2, 60_000).allowed).toBe(true);
    expect(service.consume('user-1', 2, 60_000)).toEqual({
      allowed: false,
      retryAfterMs: 60_000,
      notify: true,
    });
    expect(service.consume('user-1', 2, 60_000).notify).toBe(false);
    expect(service.consume('user-2', 2, 60_000).allowed).toBe(true);
    expect(service.consume('tts:user-1', 2, 60_000).allowed).toBe(true);
  });

  it('does not extend the window on rejection and resets at its exact boundary', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const service = new RequestRateLimitService();
    service.consume('user-1', 1, 60_000);

    now.mockReturnValue(60_999);
    expect(service.consume('user-1', 1, 60_000)).toEqual({
      allowed: false,
      retryAfterMs: 1,
      notify: true,
    });
    now.mockReturnValue(61_000);
    expect(service.consume('user-1', 1, 60_000).allowed).toBe(true);
    expect(service.consume('user-1', 1, 60_000).notify).toBe(true);
  });

  it('allows disabling a limit with zero', () => {
    const service = new RequestRateLimitService();
    for (let index = 0; index < 3; index += 1) {
      expect(service.consume('user-1', 0, 60_000).allowed).toBe(true);
    }
    // Disabling did not consume a later enabled allowance.
    expect(service.consume('user-1', 1, 60_000).allowed).toBe(true);
  });

  it('preserves active limits at capacity and admits new keys after expiry', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const service = new RequestRateLimitService();
    for (let index = 0; index < 10_000; index += 1) {
      expect(service.consume(`user-${index}`, 1, 60_000).allowed).toBe(true);
    }

    expect(service.consume('overflow', 1, 60_000)).toEqual({
      allowed: false,
      retryAfterMs: 60_000,
      notify: false,
    });
    expect(service.consume('user-0', 1, 60_000).allowed).toBe(false);

    now.mockReturnValue(61_000);
    expect(service.consume('overflow', 1, 60_000).allowed).toBe(true);
    expect(service.consume('user-0', 1, 60_000).allowed).toBe(true);
  });

  it('expires each key according to its own window', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const service = new RequestRateLimitService();
    service.consume('short', 1, 1000);
    service.consume('long', 1, 60_000);

    now.mockReturnValue(2000);
    expect(service.consume('short', 1, 1000).allowed).toBe(true);
    expect(service.consume('long', 1, 60_000)).toMatchObject({
      allowed: false,
      retryAfterMs: 59_000,
    });
  });

  it.each([-1, 1.5, Infinity, NaN])('rejects invalid limit %s', (limit) => {
    const service = new RequestRateLimitService();
    expect(() => service.consume('user', limit, 60_000)).toThrow('Rate limit');
  });

  it.each([0, -1, 1.5, Infinity, NaN])(
    'rejects invalid window %s',
    (windowMs) => {
      const service = new RequestRateLimitService();
      expect(() => service.consume('user', 1, windowMs)).toThrow(
        'Rate limit window',
      );
    },
  );
});
