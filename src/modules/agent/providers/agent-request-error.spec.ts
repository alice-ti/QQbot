import {
  AgentEmptyCompletionError,
  normalizeAgentRequestError,
} from './agent-request-error.js';

describe('model request failure classification', () => {
  it.each(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE'])(
    'retries the explicit transport failure %s',
    (code) => {
      expect(normalizeAgentRequestError({ code })).toMatchObject({
        retryable: true,
        code,
      });
    },
  );

  it('recognizes a wrapped stream failure without relying on its message', () => {
    expect(
      normalizeAgentRequestError({ cause: { code: 'ECONNRESET' } }),
    ).toMatchObject({
      retryable: true,
      code: 'ECONNRESET',
    });
    expect(normalizeAgentRequestError(new Error('aborted')).retryable).toBe(
      false,
    );
  });

  it.each([408, 429, 500, 502, 503, 504, 529])('retries HTTP %s', (status) => {
    expect(normalizeAgentRequestError({ response: { status } })).toMatchObject({
      retryable: true,
      status,
    });
  });

  it.each([400, 401, 403, 404, 413, 422, 501, 505])(
    'does not retry HTTP %s, including when a nested transport code is present',
    (status) => {
      expect(
        normalizeAgentRequestError({
          code: 'ECONNRESET',
          response: { status },
        }).retryable,
      ).toBe(false);
    },
  );

  it.each([
    new DOMException('stopped', 'AbortError'),
    new DOMException('deadline', 'TimeoutError'),
    { code: 'ERR_CANCELED' },
  ])('does not retry cancellation %p', (error) => {
    expect(normalizeAgentRequestError(error).retryable).toBe(false);
  });

  it('only retries an explicitly identified empty choices response', () => {
    expect(
      normalizeAgentRequestError(new AgentEmptyCompletionError()),
    ).toMatchObject({
      retryable: true,
      code: 'EMPTY_CHOICES',
    });
    expect(
      normalizeAgentRequestError(
        new Error('DeepSeek returned an invalid response'),
      ).retryable,
    ).toBe(false);
  });

  it.each([
    { header: '2', expected: 2_000 },
    { header: '0.25', expected: 250 },
    { header: 3, expected: 3_000 },
    { header: ['2'], expected: 2_000 },
    { header: 'Wed, 09 Dec 2026 00:00:04 GMT', expected: 4_000 },
    { header: 'Wed, 09 Dec 2026 00:00:00 GMT', expected: 0 },
    { header: 'not a date', expected: undefined },
    { header: '', expected: undefined },
  ])('normalizes Retry-After $header', ({ header, expected }) => {
    const error = {
      response: { status: 429, headers: { 'Retry-After': header } },
    };
    expect(
      normalizeAgentRequestError(error, Date.parse('2026-12-09T00:00:00Z'))
        .retryAfterMs,
    ).toBe(expected);
  });

  it('reads an AxiosHeaders style accessor', () => {
    const error = {
      response: {
        status: 503,
        headers: {
          get: (name: string) => (name === 'retry-after' ? '1' : undefined),
        },
      },
    };
    expect(normalizeAgentRequestError(error).retryAfterMs).toBe(1_000);
  });
});
