import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../common/cancellation.js';
import { DeepSeekSearchProvider } from './providers/deepseek-search.provider.js';
import { TavilySearchProvider } from './providers/tavily-search.provider.js';
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResponse,
} from './interfaces/web-search.interface.js';

@Injectable()
export class WebSearchService {
  private readonly logger = new Logger(WebSearchService.name);
  private readonly enabled: boolean;
  private readonly providerOrder: string[];
  private readonly providers: Map<string, WebSearchProvider>;

  constructor(
    configService: ConfigService,
    tavily: TavilySearchProvider,
    deepSeek: DeepSeekSearchProvider,
  ) {
    this.enabled = configService.get<boolean>('search.enabled') ?? true;
    const primary = configService.get<string>('search.provider') ?? 'tavily';
    const fallback =
      configService.get<string>('search.fallbackProvider') ?? 'deepseek';
    this.providerOrder = [...new Set([primary, fallback])];
    this.providers = new Map<string, WebSearchProvider>([
      [tavily.name, tavily],
      [deepSeek.name, deepSeek],
    ]);
  }

  async search(request: WebSearchRequest): Promise<WebSearchResponse> {
    throwIfAborted(request.signal);
    if (!this.enabled) {
      return {
        fallbackUsed: false,
        results: [],
        error: 'web search is disabled',
      };
    }

    let attemptedProvider: string | undefined;
    let emptyResultProvider: string | undefined;
    let lastError: string | undefined;
    for (const providerName of this.providerOrder) {
      throwIfAborted(request.signal);
      const provider = this.providers.get(providerName);
      if (!provider || !provider.isConfigured()) {
        continue;
      }
      attemptedProvider ??= providerName;
      try {
        const results = await provider.search(request);
        throwIfAborted(request.signal);
        if (results.length === 0) {
          emptyResultProvider = providerName;
          continue;
        }
        return {
          provider: providerName,
          fallbackUsed: providerName !== attemptedProvider,
          results,
        };
      } catch (error) {
        throwIfAborted(request.signal);
        lastError = error instanceof Error ? error.message : 'unknown error';
        this.logger.warn(`Search provider ${providerName} failed; trying next`);
      }
    }

    if (emptyResultProvider) {
      return {
        provider: emptyResultProvider,
        fallbackUsed: emptyResultProvider !== attemptedProvider,
        results: [],
      };
    }

    return {
      fallbackUsed: Boolean(attemptedProvider),
      results: [],
      error: lastError ?? 'no configured web search provider',
    };
  }
}
