import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { throwIfAborted } from '../../../common/cancellation.js';
import { AgentModelService } from '../models/agent-model.service.js';
import type {
  AgentCompletionOptions,
  AgentCompletion,
  AgentMessage,
} from '../interfaces/agent-message.interface.js';
import type {
  AgentProvider,
  AgentToolDefinition,
} from '../interfaces/index.js';

interface DeepSeekResponse {
  choices?: Array<{
    message?: AgentMessage;
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
}

@Injectable()
export class DeepSeekProvider implements AgentProvider {
  private readonly logger = new Logger(DeepSeekProvider.name);
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly models: AgentModelService,
  ) {
    this.baseUrl = (
      this.configService.get<string>('deepseek.baseUrl') ?? ''
    ).replace(/\/$/, '');
    this.apiKey = this.configService.get<string>('deepseek.apiKey');
    this.timeoutMs = this.configService.get<number>('deepseek.timeoutMs') ?? 0;
    if (!this.baseUrl) {
      throw new Error('deepseek.baseUrl is required');
    }
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('deepseek.timeoutMs must be a positive integer');
    }
  }

  async complete(
    messages: AgentMessage[],
    tools: AgentToolDefinition[],
    options?: AgentCompletionOptions,
  ): Promise<AgentCompletion> {
    throwIfAborted(options?.signal);
    if (!this.apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured');
    }

    try {
      const model = options?.model ?? this.models.resolve().model;
      const response = await firstValueFrom(
        this.httpService.post<DeepSeekResponse>(
          `${this.baseUrl}/chat/completions`,
          {
            model,
            messages,
            temperature: 0.7,
            ...(options?.maxTokens ? { max_tokens: options.maxTokens } : {}),
            ...(tools.length > 0
              ? {
                  tools: tools.map((tool) => ({
                    type: 'function',
                    function: tool,
                  })),
                  tool_choice: options?.toolChoice ?? 'auto',
                }
              : {}),
          },
          {
            timeout: this.timeoutMs,
            ...(options?.signal ? { signal: options.signal } : {}),
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              'Content-Type': 'application/json',
            },
          },
        ),
      );

      throwIfAborted(options?.signal);
      const choice = response.data?.choices?.[0];
      if (!choice?.message) {
        throw new Error('DeepSeek returned an empty response');
      }
      return {
        message: choice.message,
        finishReason: choice.finish_reason,
        usage: response.data?.usage
          ? {
              promptTokens: response.data.usage.prompt_tokens,
              completionTokens: response.data.usage.completion_tokens,
              reasoningTokens:
                response.data.usage.completion_tokens_details?.reasoning_tokens,
              totalTokens: response.data.usage.total_tokens,
              promptCacheHitTokens: response.data.usage.prompt_cache_hit_tokens,
              promptCacheMissTokens:
                response.data.usage.prompt_cache_miss_tokens,
            }
          : undefined,
      };
    } catch (error) {
      throwIfAborted(options?.signal);
      this.logger.error(
        'DeepSeek request failed',
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }
}
