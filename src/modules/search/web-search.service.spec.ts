import { jest } from '@jest/globals';
import { WebSearchService } from './web-search.service.js';
import type { WebSearchProvider } from './interfaces/web-search.interface.js';

describe('WebSearchService', () => {
  it('falls back to DeepSeek when Tavily fails', async () => {
    const tavily: WebSearchProvider = {
      name: 'tavily',
      isConfigured: () => true,
      search: jest.fn().mockRejectedValue(new Error('network unavailable')),
    };
    const deepSeek: WebSearchProvider = {
      name: 'deepseek',
      isConfigured: () => true,
      search: jest.fn().mockResolvedValue([
        {
          title: 'Fallback result',
          url: 'https://example.com',
          snippet: 'result',
        },
      ]),
    };
    const service = new WebSearchService(
      {
        get: (key: string) =>
          ({
            'search.enabled': true,
            'search.provider': 'tavily',
            'search.fallbackProvider': 'deepseek',
          })[key],
      } as never,
      tavily,
      deepSeek,
    );

    await expect(service.search({ query: 'query', count: 5 })).resolves.toEqual(
      {
        provider: 'deepseek',
        fallbackUsed: true,
        results: [
          {
            title: 'Fallback result',
            url: 'https://example.com',
            snippet: 'result',
          },
        ],
      },
    );
  });

  it('returns a safe unavailable response when no provider is configured', async () => {
    const unavailable: WebSearchProvider = {
      name: 'tavily',
      isConfigured: () => false,
      search: jest.fn(),
    };
    const service = new WebSearchService(
      { get: () => 'true' } as never,
      unavailable,
      {
        name: 'deepseek',
        isConfigured: () => false,
        search: jest.fn(),
      },
    );

    await expect(service.search({ query: 'query', count: 5 })).resolves.toEqual(
      {
        fallbackUsed: false,
        results: [],
        error: 'no configured web search provider',
      },
    );
  });

  it('tries the fallback when the primary provider returns no results', async () => {
    const tavily: WebSearchProvider = {
      name: 'tavily',
      isConfigured: () => true,
      search: jest.fn().mockResolvedValue([]),
    };
    const deepSeek: WebSearchProvider = {
      name: 'deepseek',
      isConfigured: () => true,
      search: jest
        .fn()
        .mockResolvedValue([
          { title: 'Result', url: 'https://example.com', snippet: 'content' },
        ]),
    };
    const service = new WebSearchService(
      {
        get: (key: string) =>
          ({
            'search.enabled': true,
            'search.provider': 'tavily',
            'search.fallbackProvider': 'deepseek',
          })[key],
      } as never,
      tavily,
      deepSeek,
    );

    await expect(
      service.search({ query: 'query', count: 5 }),
    ).resolves.toMatchObject({
      provider: 'deepseek',
      fallbackUsed: true,
    });
  });
});
