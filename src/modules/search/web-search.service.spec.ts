import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSearchService } from './web-search.service.js';
import type {
  WebSearchProvider,
  WebSearchResult,
} from './interfaces/web-search.interface.js';

describe('WebSearchService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not start providers for an already cancelled request', async () => {
    const controller = new AbortController();
    controller.abort();
    const search = jest.fn<() => Promise<WebSearchResult[]>>();
    const service = new WebSearchService(
      new ConfigService(),
      { name: 'tavily', isConfigured: () => true, search } as never,
      { name: 'deepseek', isConfigured: () => true, search } as never,
    );

    await expect(
      service.search({ query: 'query', count: 5, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(search).not.toHaveBeenCalled();
  });

  it.each(['failure', 'empty result'])(
    'does not start fallback after cancellation and a late primary %s',
    async (outcome) => {
      let finishPrimary!: (value: WebSearchResult[]) => void;
      let failPrimary!: (reason: Error) => void;
      const primary = new Promise<WebSearchResult[]>((resolve, reject) => {
        finishPrimary = resolve;
        failPrimary = reject;
      });
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const fallback = jest.fn<() => Promise<WebSearchResult[]>>();
      const primarySearch = jest.fn(() => {
        markStarted();
        return primary;
      });
      const service = new WebSearchService(
        new ConfigService(),
        {
          name: 'tavily',
          isConfigured: () => true,
          search: primarySearch,
        } as never,
        {
          name: 'deepseek',
          isConfigured: () => true,
          search: fallback,
        } as never,
      );
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const controller = new AbortController();
      const search = service.search({
        query: 'query',
        count: 5,
        signal: controller.signal,
      });
      const cancelled = expect(search).rejects.toMatchObject({
        name: 'AbortError',
      });
      await started;
      controller.abort();
      expect(primarySearch).toHaveBeenCalledWith(
        expect.objectContaining({ signal: controller.signal }),
      );
      if (outcome === 'failure') {
        failPrimary(new Error('late network failure'));
      } else {
        finishPrimary([]);
      }
      await cancelled;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fallback).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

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
