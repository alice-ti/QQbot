import { HttpService } from '@nestjs/axios';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import type { Readable } from 'node:stream';
import { throwIfAborted } from '../../../common/cancellation.js';
import { AgentModelService } from '../models/agent-model.service.js';
import { AgentEmptyCompletionError } from './agent-request-error.js';
import { AgentRequestRetryService } from './agent-request-retry.service.js';
import type { AgentRequestAttempt } from './agent-request-retry.service.js';
import { readDeepSeekStream } from './deepseek-stream.js';
import { readDeepSeekUsage } from './deepseek-response.js';
import type { DeepSeekUsage } from './deepseek-response.js';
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
  usage?: DeepSeekUsage;
}

interface DeepSeekRequest {
  model: string;
  messages: AgentMessage[];
  temperature: number;
  max_tokens?: number;
  reasoning_effort?: AgentCompletionOptions['reasoningEffort'];
  tools?: Array<{ type: 'function'; function: AgentToolDefinition }>;
  tool_choice?: AgentCompletionOptions['toolChoice'];
  stream?: true;
  stream_options?: { include_usage: true };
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
    @Optional() private readonly retries?: AgentRequestRetryService,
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
    const startedAt = Date.now();
    const onContentDelta = options?.onContentDelta;
    throwIfAborted(options?.signal);
    if (!this.apiKey) {
      throw new Error('DEEPSEEK_API_KEY is not configured');
    }

    try {
      const model = options?.model ?? this.models.resolve().model;
      const body: DeepSeekRequest = {
        model,
        messages,
        temperature: 0.7,
        ...(onContentDelta
          ? {
              stream: true as const,
              stream_options: { include_usage: true as const },
            }
          : {}),
        ...(options?.maxTokens ? { max_tokens: options.maxTokens } : {}),
        ...(options?.reasoningEffort
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
        ...(tools.length > 0
          ? {
              tools: tools.map((tool) => ({
                type: 'function' as const,
                function: tool,
              })),
              tool_choice: options?.toolChoice ?? 'auto',
            }
          : {}),
      };
      if (this.retries) {
        return await this.retries.run(
          (attempt) => this.request(body, attempt, onContentDelta, startedAt),
          {
            model,
            timeoutMs: this.timeoutMs,
            signal: options?.signal,
            deadlineAt: options?.deadlineAt,
          },
        );
      }
      const timeoutMs = Math.min(
        this.timeoutMs,
        (options?.deadlineAt ?? Infinity) - Date.now(),
      );
      if (timeoutMs <= 0) {
        throw new DOMException(
          'Agent model request deadline exceeded',
          'TimeoutError',
        );
      }
      return await this.request(
        body,
        { timeoutMs, signal: options?.signal },
        onContentDelta,
        startedAt,
      );
    } catch (error) {
      throwIfAborted(options?.signal);
      this.logger.error(
        'DeepSeek request failed',
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  private async request(
    body: DeepSeekRequest,
    options: Pick<AgentRequestAttempt, 'timeoutMs'> & { signal?: AbortSignal },
    onContentDelta?: AgentCompletionOptions['onContentDelta'],
    startedAt = Date.now(),
  ): Promise<AgentCompletion> {
    throwIfAborted(options.signal);
    if (onContentDelta) {
      return this.requestStream(body, options, onContentDelta, startedAt);
    }
    const response = await firstValueFrom(
      this.httpService.post<DeepSeekResponse>(
        `${this.baseUrl}/chat/completions`,
        body,
        this.httpOptions(options),
      ),
    );
    throwIfAborted(options.signal);
    const choices = response.data?.choices;
    if (!choices || (Array.isArray(choices) && choices.length === 0)) {
      throw new AgentEmptyCompletionError();
    }
    const choice = Array.isArray(choices) ? choices[0] : undefined;
    if (!choice?.message)
      throw new Error('DeepSeek returned an invalid response');
    return {
      message: choice.message,
      finishReason: choice.finish_reason,
      usage: readDeepSeekUsage(response.data?.usage),
    };
  }

  private async requestStream(
    body: DeepSeekRequest,
    options: Pick<AgentRequestAttempt, 'timeoutMs'> & { signal?: AbortSignal },
    onContentDelta: NonNullable<AgentCompletionOptions['onContentDelta']>,
    startedAt: number,
  ): Promise<AgentCompletion> {
    try {
      const response = await firstValueFrom(
        this.httpService.post<Readable>(
          `${this.baseUrl}/chat/completions`,
          body,
          { ...this.httpOptions(options), responseType: 'stream' },
        ),
      );
      if (!response.data || typeof response.data.destroy !== 'function') {
        throw new Error('DeepSeek returned an invalid streaming response');
      }
      return await readDeepSeekStream(response.data, {
        signal: options.signal,
        onContentDelta,
        startedAt,
      });
    } catch (error) {
      // An HTTP failure may arrive after headers with an unread error body.
      // Release that stream before a retry starts another HTTP request.
      const failed = error as {
        response?: { data?: { destroy?: () => void } };
      };
      if (typeof failed?.response?.data?.destroy === 'function') {
        failed.response.data.destroy();
      }
      throwIfAborted(options.signal);
      throw error;
    }
  }

  private httpOptions(
    options: Pick<AgentRequestAttempt, 'timeoutMs'> & { signal?: AbortSignal },
  ) {
    return {
      timeout: options.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
    };
  }
}
