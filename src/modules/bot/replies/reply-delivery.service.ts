import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface ReplyChunk {
  content: string;
  plainText: boolean;
}

interface ReplyContinuation {
  chunks: ReplyChunk[];
  expiresAt: number;
}

const CONTINUATION_HINT = '回复较长，发送 /MORE 查看剩余内容。';

@Injectable()
export class ReplyDeliveryService {
  private readonly continuations = new Map<string, ReplyContinuation>();
  private readonly ttlMs: number;
  private readonly maxContinuations: number;

  constructor(configService: ConfigService) {
    this.ttlMs =
      configService.get<number>('qq.replyContinuationTtlMs') ?? 30 * 60 * 1_000;
    this.maxContinuations =
      configService.get<number>('qq.maxReplyContinuations') ?? 1_000;
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs <= 0) {
      throw new Error('qq.replyContinuationTtlMs must be a positive integer');
    }
    if (
      !Number.isSafeInteger(this.maxContinuations) ||
      this.maxContinuations <= 0
    ) {
      throw new Error('qq.maxReplyContinuations must be a positive integer');
    }
  }

  queue(key: string, chunks: string[], plainText: boolean): void {
    this.queueChunks(
      key,
      chunks.map((content) => ({ content, plainText })),
    );
  }

  queueChunks(key: string, chunks: ReplyChunk[]): void {
    this.removeExpired();
    this.clear(key);
    if (chunks.length === 0) return;
    this.continuations.set(key, {
      chunks: chunks.map((chunk) => ({ ...chunk })),
      expiresAt: Date.now() + this.ttlMs,
    });
    while (this.continuations.size > this.maxContinuations) {
      this.continuations.delete(this.continuations.keys().next().value);
    }
  }

  has(key: string): boolean {
    this.removeExpired();
    return this.continuations.has(key);
  }

  clear(key: string): void {
    this.continuations.delete(key);
  }

  async deliver(
    key: string,
    budget: number,
    send: (content: string, plainText: boolean) => Promise<void>,
    allowContinuation = true,
  ): Promise<void> {
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new Error('budget must be a non-negative integer');
    }
    this.removeExpired();
    const continuation = this.continuations.get(key);
    if (!continuation || budget === 0) return;

    this.touch(key, continuation);
    const needsContinuation = continuation.chunks.length > budget;
    const contentBudget = needsContinuation ? budget - 1 : budget;
    for (let index = 0; index < contentBudget; index += 1) {
      const chunk = continuation.chunks[0];
      if (chunk === undefined) break;
      await send(chunk.content, chunk.plainText);
      continuation.chunks.shift();
      continuation.expiresAt = Date.now() + this.ttlMs;
    }

    if (continuation.chunks.length === 0) {
      if (this.continuations.get(key) === continuation) this.clear(key);
      return;
    }
    if (needsContinuation) {
      await send(
        allowContinuation
          ? CONTINUATION_HINT
          : '当前消息缺少成员标识，剩余内容无法续发，请缩短问题后重试。',
        true,
      );
      continuation.expiresAt = Date.now() + this.ttlMs;
      if (!allowContinuation) this.clear(key);
    }
  }

  private touch(key: string, continuation: ReplyContinuation): void {
    continuation.expiresAt = Date.now() + this.ttlMs;
    this.continuations.delete(key);
    this.continuations.set(key, continuation);
  }

  private removeExpired(): void {
    const now = Date.now();
    for (const [key, continuation] of this.continuations) {
      if (continuation.expiresAt <= now) this.clear(key);
    }
  }
}
