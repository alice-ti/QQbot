import { jest } from '@jest/globals';
import { of } from 'rxjs';
import { TavilySearchProvider } from './tavily-search.provider.js';

describe('TavilySearchProvider', () => {
  it('maps Tavily results to the application search contract', async () => {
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
      {
        get: (key: string) =>
          ({
            'search.tavily.apiKey': 'test-key',
            'search.tavily.baseUrl': 'https://api.tavily.com',
            'search.tavily.timeoutMs': 5000,
          })[key],
      } as never,
    );

    await expect(
      provider.search({ query: 'example', count: 5 }),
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
      expect.objectContaining({ timeout: 5000 }),
    );
  });
});
