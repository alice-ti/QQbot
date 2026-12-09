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

interface DeepSeekSearchResponse {
  results?: Array<{
    title?: string;
    url?: string;
    snippet?: string;
    summary?: string;
    content?: string;
    site_name?: string | null;
    date?: string | null;
    rerank_score?: number;
  }>;
}

@Injectable()
export class DeepSeekSearchProvider implements WebSearchProvider {
  readonly name = 'deepseek';
  private readonly logger = new Logger(DeepSeekSearchProvider.name);
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly httpService: HttpService,
    configService: ConfigService,
  ) {
    const baseUrl = (
      configService.get<string>('search.deepseek.baseUrl') ?? ''
    ).replace(/\/$/, '');
    this.endpoint = `${baseUrl}/v1/tools/search`;
    this.apiKey = configService.get<string>('deepseek.apiKey')?.trim();
    this.timeoutMs =
      configService.get<number>('search.deepseek.timeoutMs') ?? 0;
    if (!baseUrl) {
      throw new Error('search.deepseek.baseUrl is required');
    }
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('search.deepseek.timeoutMs must be a positive integer');
    }
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(request: WebSearchRequest): Promise<WebSearchResult[]> {
    throwIfAborted(request.signal);
    if (!this.apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post<DeepSeekSearchResponse>(
          this.endpoint,
          {
            query: request.query,
            count: Math.min(Math.max(request.count, 1), 50),
            ...(request.originalQuestion
              ? { ori_question: request.originalQuestion }
              : {}),
            need_content: false,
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
        `DeepSeek search failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      throw error;
    }
  }

  private normalizeResult(
    result: NonNullable<DeepSeekSearchResponse['results']>[number],
  ): WebSearchResult | undefined {
    const title = result.title?.trim();
    const url = result.url?.trim();
    if (!title || !url || !this.isHttpUrl(url)) {
      return undefined;
    }

    const snippet = result.snippet?.trim() || result.summary?.trim() || '';
    return {
      title,
      url,
      snippet: this.limitText(snippet, 1_000),
      ...(result.summary?.trim()
        ? { summary: this.limitText(result.summary.trim(), 1_500) }
        : {}),
      source: this.name,
      ...(result.site_name?.trim() ? { source: result.site_name.trim() } : {}),
      ...(result.date ? { publishedAt: result.date } : {}),
      ...(typeof result.rerank_score === 'number'
        ? { score: result.rerank_score }
        : {}),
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
}
