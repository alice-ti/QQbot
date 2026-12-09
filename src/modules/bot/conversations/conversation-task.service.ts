import { Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { runWithAbort } from '../../../common/cancellation.js';
import { AgentTurnTraceService } from '../../agent/runtime/agent-turn-trace.service.js';

export interface ConversationTaskContext {
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly traceId: string;
}

export class ConversationQueueFullError extends Error {
  constructor() {
    super('QQ conversation queue is full');
    this.name = ConversationQueueFullError.name;
  }
}

export type ConversationTaskResult =
  | { status: 'completed' }
  | { status: 'cancelled' | 'timed-out' | 'failed'; error: unknown };

interface ConversationTasks {
  controller: AbortController;
  tail: Promise<void>;
}

@Injectable()
export class ConversationTaskService implements OnModuleDestroy {
  private readonly logger = new Logger(ConversationTaskService.name);
  private readonly conversations = new Map<string, ConversationTasks>();
  private readonly pending = new Set<Promise<ConversationTaskResult>>();
  private readonly timeoutMs: number;
  private readonly maxPendingMessages: number;
  private readonly maxPendingControlMessages: number;
  private pendingControlCount = 0;

  constructor(
    configService: ConfigService,
    @Optional() private readonly traces?: AgentTurnTraceService,
  ) {
    this.timeoutMs = configService.get<number>('qq.taskTimeoutMs') ?? 120_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('qq.taskTimeoutMs must be a positive integer');
    }
    this.maxPendingMessages =
      configService.get<number>('qq.maxPendingMessages') ?? 1_000;
    if (
      !Number.isSafeInteger(this.maxPendingMessages) ||
      this.maxPendingMessages <= 0
    ) {
      throw new Error('qq.maxPendingMessages must be a positive integer');
    }
    this.maxPendingControlMessages =
      configService.get<number>('qq.maxPendingControlMessages') ?? 32;
    if (
      !Number.isSafeInteger(this.maxPendingControlMessages) ||
      this.maxPendingControlMessages <= 0
    ) {
      throw new Error(
        'qq.maxPendingControlMessages must be a positive integer',
      );
    }
  }

  enqueue(
    key: string,
    work: (context: ConversationTaskContext) => Promise<void>,
    options: { control?: boolean } = {},
  ): Promise<ConversationTaskResult> {
    const pendingCount = options.control
      ? this.pendingControlCount
      : this.pending.size - this.pendingControlCount;
    const limit = options.control
      ? this.maxPendingControlMessages
      : this.maxPendingMessages;
    if (pendingCount >= limit) {
      return Promise.resolve({
        status: 'failed',
        error: new ConversationQueueFullError(),
      });
    }
    const traceId = randomUUID();
    const enqueuedAt = Date.now();
    this.logger.log(JSON.stringify({ event: 'bot.task.queued', traceId }));
    const conversation = this.conversations.get(key) ?? {
      controller: new AbortController(),
      tail: Promise.resolve(),
    };
    this.conversations.set(key, conversation);
    const previous = conversation.tail;
    // Deferring every entry keeps synchronous work out of the Webhook ACK.
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => previous)
      .then(() =>
        this.execute(conversation.controller.signal, work, traceId, enqueuedAt),
      )
      .finally(() => {
        this.pending.delete(task);
        if (options.control) this.pendingControlCount -= 1;
        if (
          this.conversations.get(key) === conversation &&
          conversation.tail === tail
        ) {
          this.conversations.delete(key);
        }
      });
    const tail = task.then(() => undefined);
    conversation.tail = tail;
    this.pending.add(task);
    if (options.control) this.pendingControlCount += 1;
    return task;
  }

  has(key: string): boolean {
    return this.conversations.has(key);
  }

  stop(key: string): void {
    const conversation = this.conversations.get(key);
    if (!conversation) return;
    this.conversations.delete(key);
    conversation.controller.abort(
      new DOMException('Conversation stopped', 'AbortError'),
    );
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all(this.pending);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.drain();
  }

  private async execute(
    stopSignal: AbortSignal,
    work: (context: ConversationTaskContext) => Promise<void>,
    traceId: string,
    enqueuedAt: number,
  ): Promise<ConversationTaskResult> {
    if (stopSignal.aborted) {
      this.logger.log(
        JSON.stringify({
          event: 'bot.task.finished',
          traceId,
          status: 'cancelled',
          queueWaitMs: Date.now() - enqueuedAt,
          elapsedMs: Date.now() - enqueuedAt,
          executionMs: 0,
        }),
      );
      return { status: 'cancelled', error: stopSignal.reason };
    }

    const deadline = new AbortController();
    const signal = AbortSignal.any([stopSignal, deadline.signal]);
    const startedAt = Date.now();
    const deadlineAt = startedAt + this.timeoutMs;
    const queueWaitMs = startedAt - enqueuedAt;
    let status: ConversationTaskResult['status'] = 'failed';
    let errorCode: string | undefined;
    this.logger.log(
      JSON.stringify({
        event: 'bot.task.started',
        traceId,
        queueWaitMs,
        deadlineAt,
      }),
    );
    const timer = setTimeout(
      () =>
        deadline.abort(
          new DOMException('Conversation task timed out', 'TimeoutError'),
        ),
      this.timeoutMs,
    );
    timer.unref();
    try {
      // One race at the task boundary releases the queue even when a legacy
      // integration ignores cancellation; commit checks still belong to work.
      await runWithAbort(() => work({ signal, deadlineAt, traceId }), signal);
      status = 'completed';
      return { status: 'completed' };
    } catch (error) {
      errorCode =
        error &&
        typeof error === 'object' &&
        'name' in error &&
        typeof error.name === 'string'
          ? error.name
          : 'UnknownError';
      if (signal.aborted) {
        status =
          signal.reason === deadline.signal.reason ? 'timed-out' : 'cancelled';
        return {
          status,
          error: signal.reason,
        };
      }
      return { status: 'failed', error };
    } finally {
      clearTimeout(timer);
      if (status !== 'completed') {
        this.traces?.finish(traceId, status, {
          queueWaitMs,
          remainingDeadlineMs: Math.max(0, deadlineAt - Date.now()),
          errorCode,
        });
      }
      this.logger.log(
        JSON.stringify({
          event: 'bot.task.finished',
          traceId,
          status,
          queueWaitMs,
          elapsedMs: Date.now() - enqueuedAt,
          executionMs: Date.now() - startedAt,
        }),
      );
    }
  }
}
