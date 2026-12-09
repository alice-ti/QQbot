import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { throwIfAborted } from '../../../common/cancellation.js';
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '../interfaces/web-search.interface.js';

type TavilySearchDepth = 'basic' | 'advanced' | 'fast' | 'ultra-fast';

interface TavilyResponse {
  results?: Array<{
    title?: string;
    url?: string;
    content?: string;
    score?: number;
    published_date?: string | null;
  }>;
}

@Injectable()
export class TavilySearchProvider implements WebSearchProvider {
  readonly name = 'tavily';
  private readonly logger = new Logger(TavilySearchProvider.name);
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly searchDepth: TavilySearchDepth;

  constructor(
    private readonly httpService: HttpService,
    configService: ConfigService,
  ) {
    this.baseUrl = (
      configService.get<string>('search.tavily.baseUrl') ?? ''
    ).replace(/\/$/, '');
    this.apiKey = configService.get<string>('search.tavily.apiKey')?.trim();
    this.timeoutMs = configService.get<number>('search.tavily.timeoutMs') ?? 0;
    const configuredDepth = configService
      .get<string>('search.tavily.searchDepth')
      ?.trim();
    if (!this.baseUrl) {
      throw new Error('search.tavily.baseUrl is required');
    }
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('search.tavily.timeoutMs must be a positive integer');
    }
    this.searchDepth = this.isSearchDepth(configuredDepth)
      ? configuredDepth
      : 'basic';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(request: WebSearchRequest): Promise<WebSearchResult[]> {
    throwIfAborted(request.signal);
    if (!this.apiKey) {
      throw new Error('TAVILY_API_KEY is not configured');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post<TavilyResponse>(
          `${this.baseUrl}/search`,
          {
            query: request.query,
            search_depth: this.searchDepth,
            max_results: Math.min(Math.max(request.count, 1), 20),
            include_answer: false,
            include_raw_content: false,
            include_published_date: true,
          },
          {
            timeout: this.timeoutMs,
            ...(request.signal ? { signal: request.signal } : {}),
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              'Content-Type': 'application/json',
            },
          },
        ),
      );
      throwIfAborted(request.signal);

      return (response.data?.results ?? [])
        .map((result) => this.normalizeResult(result))
        .filter((result): result is WebSearchResult => result !== undefined);
    } catch (error) {
      throwIfAborted(request.signal);
      this.logger.warn(
        `Tavily search failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      throw error;
    }
  }

  private normalizeResult(
    result: NonNullable<TavilyResponse['results']>[number],
  ): WebSearchResult | undefined {
    const title = result.title?.trim();
    const url = result.url?.trim();
    if (!title || !url || !this.isHttpUrl(url)) {
      return undefined;
    }

    return {
      title,
      url,
      snippet: this.limitText(result.content?.trim() ?? '', 1_000),
      source: this.name,
      ...(result.published_date ? { publishedAt: result.published_date } : {}),
      ...(typeof result.score === 'number' ? { score: result.score } : {}),
    };
  }

  private isHttpUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  private limitText(value: string, maxLength: number): string {
    return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
  }

  private isSearchDepth(value: string | undefined): value is TavilySearchDepth {
    return (
      value === 'basic' ||
      value === 'advanced' ||
      value === 'fast' ||
      value === 'ultra-fast'
    );
  }
}
