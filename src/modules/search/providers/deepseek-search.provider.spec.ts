import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { finalize, of, Subject } from 'rxjs';
import { DeepSeekSearchProvider } from './deepseek-search.provider.js';

describe('DeepSeekSearchProvider', () => {
  afterEach(() => jest.restoreAllMocks());

  const config = {
    get: (key: string) =>
      ({
        'deepseek.apiKey': 'test-key',
        'search.deepseek.baseUrl': 'https://api.deepseek.com',
        'search.deepseek.timeoutMs': 4000,
      })[key],
  };

  it('uses the Search API and maps summaries and metadata', async () => {
    const controller = new AbortController();
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          results: [
            {
              title: 'DeepSeek Search',
              url: 'https://example.com/deepseek',
              snippet: 'Snippet',
              summary: 'Summary',
              site_name: 'Example',
              date: '2026-01-01T00:00:00Z',
              rerank_score: 2.4,
            },
          ],
        },
      }),
    );
    const provider = new DeepSeekSearchProvider(
      { post } as never,
      config as never,
    );

    await expect(
      provider.search({
        query: 'DeepSeek Search',
        count: 3,
        originalQuestion: 'What is DeepSeek Search?',
        signal: controller.signal,
      }),
    ).resolves.toEqual([
      {
        title: 'DeepSeek Search',
        url: 'https://example.com/deepseek',
        snippet: 'Snippet',
        summary: 'Summary',
        source: 'Example',
        publishedAt: '2026-01-01T00:00:00Z',
        score: 2.4,
      },
    ]);
    expect(post).toHaveBeenCalledWith(
      'https://api.deepseek.com/v1/tools/search',
      expect.objectContaining({
        query: 'DeepSeek Search',
        count: 3,
        ori_question: 'What is DeepSeek Search?',
        need_content: false,
      }),
      expect.objectContaining({ timeout: 4000, signal: controller.signal }),
    );
    expect(post.mock.calls[0][1]).not.toHaveProperty('signal');
  });

  it('does not start an HTTP request when already cancelled', async () => {
    const post = jest.fn();
    const provider = new DeepSeekSearchProvider(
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
      const provider = new DeepSeekSearchProvider(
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
