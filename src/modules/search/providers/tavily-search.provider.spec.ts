import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { finalize, of, Subject } from 'rxjs';
import { TavilySearchProvider } from './tavily-search.provider.js';

describe('TavilySearchProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  const config = {
    get: (key: string) =>
      ({
        'search.tavily.apiKey': 'test-key',
        'search.tavily.baseUrl': 'https://api.tavily.com',
        'search.tavily.timeoutMs': 5000,
      })[key],
  };

  it('maps Tavily results to the application search contract', async () => {
    const controller = new AbortController();
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          results: [
            {
              title: 'Example',
              url: 'https://example.com/article',
              content: 'A short result',
              score: 0.9,
              published_date: '2026-01-01T00:00:00Z',
            },
            { title: 'Invalid URL', url: 'javascript:alert(1)' },
          ],
        },
      }),
    );
    const provider = new TavilySearchProvider(
      { post } as never,
      config as never,
    );

    await expect(
      provider.search({
        query: 'example',
        count: 5,
        signal: controller.signal,
      }),
    ).resolves.toEqual([
      {
        title: 'Example',
        url: 'https://example.com/article',
        snippet: 'A short result',
        source: 'tavily',
        publishedAt: '2026-01-01T00:00:00Z',
        score: 0.9,
      },
    ]);
    expect(post).toHaveBeenCalledWith(
      'https://api.tavily.com/search',
      expect.objectContaining({ query: 'example', max_results: 5 }),
      expect.objectContaining({ timeout: 5000, signal: controller.signal }),
    );
    expect(post.mock.calls[0][1]).not.toHaveProperty('signal');
  });

  it('does not start an HTTP request when already cancelled', async () => {
    const post = jest.fn();
    const provider = new TavilySearchProvider(
      { post } as never,
      config as never,
    );
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.search({
        query: 'example',
        count: 5,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['result', 'error'])(
    'cancels a pending HTTP request without logging its late %s',
    async (completion) => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const response = new Subject<{ data: { results: [] } }>();
      let requestStarted: () => void;
      const started = new Promise<void>((resolve) => {
        requestStarted = resolve;
      });
      const post = jest
        .fn()
        .mockImplementation(
          (_url: string, _body: unknown, options: { signal: AbortSignal }) => {
            const onAbort = () => response.error(options.signal.reason);
            options.signal.addEventListener('abort', onAbort, { once: true });
            requestStarted();
            return response
              .asObservable()
              .pipe(
                finalize(() =>
                  options.signal.removeEventListener('abort', onAbort),
                ),
              );
          },
        );
      const provider = new TavilySearchProvider(
        { post } as never,
        config as never,
      );
      const controller = new AbortController();
      const pending = provider.search({
        query: 'example',
        count: 5,
        signal: controller.signal,
      });
      const cancelled = expect(pending).rejects.toMatchObject({
        name: 'AbortError',
      });
      await started;
      controller.abort();
      await cancelled;

      if (completion === 'error')
        response.error(new Error('late HTTP failure'));
      else response.next({ data: { results: [] } });
      response.complete();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
