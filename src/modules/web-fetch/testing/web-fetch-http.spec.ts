import { jest } from '@jest/globals';
import { Observable, of, throwError } from 'rxjs';
import type { LookupAddress } from 'node:dns';
import { createWebFetch, deferred, response } from './web-fetch.fixture.js';

describe('WebFetchHttpProvider bounded requests', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('pins verified addresses to Node agents and disables proxy and automatic redirect bypasses', async () => {
    const { provider, get, resolve } = createWebFetch();
    await provider.fetch({ url: 'https://example.com/page#fragment' });
    const [url, options] = get.mock.calls[0];
    expect(url).toBe('https://example.com/page');
    expect(options).toMatchObject({
      proxy: false,
      maxRedirects: 0,
      responseType: 'arraybuffer',
      maxContentLength: 1_048_576,
      decompress: true,
    });
    const lookup = options.httpsAgent.options.lookup!;
    const result = await new Promise<{
      address: string | LookupAddress[];
      family?: number;
    }>((accept, reject) => {
      lookup('example.com', { all: true }, (error, address, family) => {
        if (error) reject(error);
        else accept({ address, family });
      });
    });
    expect(result.address).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(resolve).toHaveBeenCalledTimes(1);
    await new Promise<void>((accept) =>
      lookup('other.example.com', {}, (error) => {
        expect(error).toBeInstanceOf(Error);
        accept();
      }),
    );
  });

  it('validates every redirect target and reports the actual final URL', async () => {
    const { provider, get, resolve } = createWebFetch();
    get
      .mockReturnValueOnce(
        of(
          response('', 302, {
            location: 'https://destination.example/article',
          }),
        ),
      )
      .mockReturnValueOnce(
        of(response('source evidence', 200, { 'content-type': 'text/plain' })),
      );
    const result = await provider.fetch({ url: 'https://example.com/start' });
    expect(result.url).toBe('https://destination.example/article');
    expect(resolve.mock.calls).toEqual([
      ['example.com'],
      ['destination.example'],
    ]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it.each([
    'http://127.0.0.1/private',
    'http://169.254.169.254/latest/',
    'https://name:secret@example.com/',
    'http://example.com:8080/',
  ])('blocks a redirect before connecting to %s', async (location) => {
    const { provider, get } = createWebFetch();
    get.mockReturnValue(of(response('', 302, { location })));
    await expect(
      provider.fetch({ url: 'https://example.com/' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rechecks a same-host DNS answer on redirect without reconnecting to a changed private address', async () => {
    const { provider, get, resolve } = createWebFetch();
    get.mockReturnValue(of(response('', 302, { location: '/next' })));
    resolve
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }]);
    await expect(
      provider.fetch({ url: 'https://example.com/start' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('bounds redirect count and decoded response bytes and rejects binary content', async () => {
    const redirects = createWebFetch({ maxRedirects: 1 });
    redirects.get.mockReturnValue(of(response('', 302, { location: '/loop' })));
    await expect(
      redirects.provider.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    expect(redirects.get).toHaveBeenCalledTimes(2);
    const bytes = createWebFetch({ maxResponseBytes: 10 });
    bytes.get.mockReturnValue(of(response('a'.repeat(11))));
    await expect(
      bytes.provider.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
    const binary = createWebFetch();
    binary.get.mockReturnValue(
      of(
        response(Buffer.from([0, 1, 2]), 200, {
          'content-type': 'application/octet-stream',
        }),
      ),
    );
    await expect(
      binary.provider.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'NOT_AVAILABLE' });
  });

  it('includes stalled DNS in the overall fetch timeout and observes its late rejection', async () => {
    jest.useFakeTimers();
    const { provider, get, resolve } = createWebFetch({ timeoutMs: 10 });
    const dns = deferred<never>();
    resolve.mockReturnValue(dns.promise);
    const pending = provider.fetch({ url: 'https://example.com' });
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'TOOL_TIMEOUT',
      retryable: true,
    });
    await jest.advanceTimersByTimeAsync(11);
    await rejected;
    dns.reject(new Error('late DNS error'));
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { status: 408, retryable: true },
    { status: 429, retryable: true },
    { status: 503, retryable: true },
    { status: 501, retryable: false },
    { status: 505, retryable: false },
  ])('classifies HTTP $status retries', async ({ status, retryable }) => {
    const { provider, get } = createWebFetch();
    get.mockReturnValue(of(response('', status)));
    await expect(
      provider.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ retryable });
  });

  it('keeps certificate validation failures permanent', async () => {
    const { provider, get } = createWebFetch();
    get.mockReturnValue(
      throwError(() =>
        Object.assign(new Error('certificate mismatch'), {
          code: 'ERR_TLS_CERT_ALTNAME_INVALID',
        }),
      ),
    );
    await expect(
      provider.fetch({ url: 'https://example.com' }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: false });
  });

  it('preserves caller cancellation during DNS and never starts the request', async () => {
    const { provider, get, resolve } = createWebFetch();
    const dns = deferred<never>();
    const started = deferred<void>();
    resolve.mockImplementation(() => {
      started.resolve();
      return dns.promise;
    });
    const controller = new AbortController();
    const pending = provider.fetch({
      url: 'https://example.com',
      signal: controller.signal,
    });
    await started.promise;
    const reason = new DOMException('User stopped', 'AbortError');
    const rejected = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    dns.reject(new Error('late DNS error'));
    expect(get).not.toHaveBeenCalled();
  });

  it('forwards cancellation to HTTP and does not attempt redirect work afterwards', async () => {
    const { provider, get } = createWebFetch();
    const started = deferred<void>();
    get.mockImplementation(
      (_url, options) =>
        new Observable((subscriber) => {
          const abort = () => subscriber.error(options.signal.reason);
          options.signal.addEventListener('abort', abort, { once: true });
          started.resolve();
          return () => options.signal.removeEventListener('abort', abort);
        }),
    );
    const controller = new AbortController();
    const pending = provider.fetch({
      url: 'https://example.com',
      signal: controller.signal,
    });
    await started.promise;
    const reason = new DOMException('Task deadline exceeded', 'TimeoutError');
    const rejected = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    expect(get).toHaveBeenCalledTimes(1);
  });
});
