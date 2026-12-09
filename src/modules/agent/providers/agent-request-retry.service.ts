import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import { normalizeAgentRequestError } from './agent-request-error.js';

export interface AgentRequestAttempt {
  readonly attempt: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface AgentRequestRetryOptions {
  readonly model: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}

@Injectable()
export class AgentRequestRetryService {
  private readonly logger = new Logger(AgentRequestRetryService.name);
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(config: ConfigService) {
    const configuredRetries = config.get<unknown>('agent.requestMaxRetries');
    const maxRetries = configuredRetries === undefined ? 2 : configuredRetries;
    if (
      typeof maxRetries !== 'number' ||
      !Number.isSafeInteger(maxRetries) ||
      maxRetries < 0
    ) {
      throw new Error('agent.requestMaxRetries must be a non-negative integer');
    }
    this.maxRetries = maxRetries;
    this.baseDelayMs = this.positiveSetting(
      config,
      'agent.requestRetryBaseDelayMs',
      250,
    );
    this.maxDelayMs = this.positiveSetting(
      config,
      'agent.requestRetryMaxDelayMs',
      2000,
    );
  }

  async run<T>(
    operation: (context: AgentRequestAttempt) => Promise<T>,
    options: AgentRequestRetryOptions,
  ): Promise<T> {
    throwIfAborted(options.signal);
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new Error('Agent request timeoutMs must be a positive integer');
    }
    if (
      options.deadlineAt !== undefined &&
      !Number.isSafeInteger(options.deadlineAt)
    ) {
      throw new Error('Agent request deadlineAt must be an integer timestamp');
    }
    const startedAt = Date.now();
    const deadlineAt = Math.min(
      startedAt + options.timeoutMs,
      options.deadlineAt ?? Infinity,
    );
    if (deadlineAt <= startedAt) throw this.timeoutError();
    const budget = new AbortController();
    const timer = setTimeout(
      () => budget.abort(this.timeoutError()),
      deadlineAt - startedAt,
    );
    timer.unref();
    const signal = options.signal
      ? AbortSignal.any([options.signal, budget.signal])
      : budget.signal;
    try {
      return await this.runAttempts(
        operation,
        options.model,
        signal,
        deadlineAt,
        startedAt,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async runAttempts<T>(
    operation: (context: AgentRequestAttempt) => Promise<T>,
    model: string,
    signal: AbortSignal,
    deadlineAt: number,
    startedAt: number,
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      throwIfAborted(signal);
      const timeoutMs = deadlineAt - Date.now();
      if (timeoutMs <= 0) throw this.timeoutError();
      try {
        const result = await operation({ attempt, timeoutMs, signal });
        throwIfAborted(signal);
        if (Date.now() >= deadlineAt) throw this.timeoutError();
        return result;
      } catch (error) {
        throwIfAborted(signal);
        const failure = normalizeAgentRequestError(error);
        if (!failure.retryable || attempt > this.maxRetries) throw error;
        const ceiling = Math.min(
          this.maxDelayMs,
          this.baseDelayMs * 2 ** (attempt - 1),
        );
        const jitteredDelay = Math.ceil(ceiling * (0.5 + Math.random() * 0.5));
        const delayMs = Math.max(jitteredDelay, failure.retryAfterMs ?? 0);
        if (delayMs >= deadlineAt - Date.now()) throw error;
        this.logger.warn(
          JSON.stringify({
            event: 'agent.request.retry',
            model,
            attempt: attempt + 1,
            code: failure.code,
            status: failure.status,
            delayMs,
            elapsedMs: Date.now() - startedAt,
          }),
        );
        await this.wait(delayMs, signal);
      }
    }
  }

  private async wait(delayMs: number, signal: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        cleanup();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    throwIfAborted(signal);
  }

  private positiveSetting(
    config: ConfigService,
    key: string,
    fallback: number,
  ): number {
    const configured = config.get<unknown>(key);
    const value = configured === undefined ? fallback : configured;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(`${key} must be a positive integer`);
    }
    return value;
  }

  private timeoutError(): DOMException {
    return new DOMException(
      'Agent model request deadline exceeded',
      'TimeoutError',
    );
  }
}
