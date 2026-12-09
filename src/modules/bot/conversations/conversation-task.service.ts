import { Injectable } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { runWithAbort } from '../../../common/cancellation.js';

export interface ConversationTaskContext {
  readonly signal: AbortSignal;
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
  private readonly conversations = new Map<string, ConversationTasks>();
  private readonly pending = new Set<Promise<ConversationTaskResult>>();
  private readonly timeoutMs: number;

  constructor(configService: ConfigService) {
    this.timeoutMs = configService.get<number>('qq.taskTimeoutMs') ?? 120_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('qq.taskTimeoutMs must be a positive integer');
    }
  }

  enqueue(
    key: string,
    work: (context: ConversationTaskContext) => Promise<void>,
  ): Promise<ConversationTaskResult> {
    const conversation = this.conversations.get(key) ?? {
      controller: new AbortController(),
      tail: Promise.resolve(),
    };
    this.conversations.set(key, conversation);
    const previous = conversation.tail;
    // Deferring every entry keeps synchronous work out of the Webhook ACK.
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => previous)
      .then(() => this.execute(conversation.controller.signal, work))
      .finally(() => {
        this.pending.delete(task);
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
  ): Promise<ConversationTaskResult> {
    if (stopSignal.aborted) {
      return { status: 'cancelled', error: stopSignal.reason };
    }

    const deadline = new AbortController();
    const signal = AbortSignal.any([stopSignal, deadline.signal]);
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
      await runWithAbort(() => work({ signal }), signal);
      return { status: 'completed' };
    } catch (error) {
      if (signal.aborted) {
        return {
          status:
            signal.reason === deadline.signal.reason
              ? 'timed-out'
              : 'cancelled',
          error: signal.reason,
        };
      }
      return { status: 'failed', error };
    } finally {
      clearTimeout(timer);
    }
  }
}
