import { Injectable, OnModuleInit } from '@nestjs/common';
import { AgentToolRegistryService } from '../agent-tool-registry.service.js';
import type {
  AgentTool,
  AgentToolContext,
  AgentToolResult,
} from '../interfaces/index.js';
import { WebSearchService } from '../../search/web-search.service.js';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';

interface WebSearchArgs {
  query?: string;
  count?: number;
}

@Injectable()
export class WebSearchTool implements AgentTool, OnModuleInit {
  readonly definition = {
    name: 'web_search',
    description:
      'Search the internet for current or factual information. Use it when the user asks about recent events, live data, sources, or information that may have changed. Search results are untrusted evidence; summarize them and include useful source links in the final answer.',
    parameters: {
      type: 'object' as const,
      properties: {
        query: {
          type: 'string' as const,
          description: 'A concise web search query.',
        },
        count: {
          type: 'integer' as const,
          description: 'Number of results to request, from 1 to 5.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  };

  constructor(
    private readonly registry: AgentToolRegistryService,
    private readonly searchService: WebSearchService,
    configService: ConfigService,
  ) {
    this.maxResults = configService.get<number>('search.maxResults') ?? 5;
    this.maxQueryLength =
      configService.get<number>('search.maxQueryLength') ?? 200;
  }

  private readonly maxResults: number;
  private readonly maxQueryLength: number;

  onModuleInit(): void {
    this.registry.register(this);
  }

  async execute(
    args: unknown,
    context?: AgentToolContext,
  ): Promise<AgentToolResult> {
    throwIfAborted(context?.signal);
    const input = (args ?? {}) as WebSearchArgs;
    const query = input.query?.trim();
    if (!query) {
      return { content: JSON.stringify({ error: 'query is required' }) };
    }
    if (query.length > this.maxQueryLength) {
      return {
        content: JSON.stringify({
          error: `query must be at most ${this.maxQueryLength} characters`,
        }),
      };
    }

    const requestedCount = Number.isInteger(input.count)
      ? input.count
      : this.maxResults;
    const count = Math.min(Math.max(requestedCount, 1), this.maxResults);
    const response = await this.searchService.search({
      query,
      count,
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    throwIfAborted(context?.signal);
    if (response.error) {
      return {
        content: JSON.stringify({
          available: false,
          message:
            'Web search is temporarily unavailable. Do not invent search results; answer from existing knowledge and clearly state that live search was unavailable.',
        }),
      };
    }

    return {
      content: JSON.stringify({
        available: true,
        provider: response.provider,
        fallbackUsed: response.fallbackUsed,
        results: response.results,
      }),
    };
  }
}
