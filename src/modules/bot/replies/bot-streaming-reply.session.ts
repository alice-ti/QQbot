import { Logger } from '@nestjs/common';
import { throwIfAborted } from '../../../common/cancellation.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import type { QqStreamService } from '../api/qq-stream.service.js';
import type { QqNativeStreamSession } from '../api/qq-stream-session.js';
import { GROUP_REPLY_LIMIT, PRIVATE_REPLY_LIMIT } from './bot-reply.service.js';
import type { BotReplyService } from './bot-reply.service.js';
import type { ReplyDeliveryService } from './reply-delivery.service.js';
import { splitMessageContent } from './message-splitter.js';
import {
  splitMarkdownReply,
  takeMarkdownStreamChunk,
} from './markdown-message-splitter.js';
import type { MarkdownReplyChunk } from './markdown-message-splitter.js';
import type {
  BotStreamingReplySequence,
  BotStreamingReplySink,
} from './bot-streaming-reply.types.js';

interface StreamingReplyDependencies {
  replies: BotReplyService;
  delivery: ReplyDeliveryService;
  native?: QqStreamService;
  chunkSize: number;
  firstChunkSize: number;
  isCurrent: () => boolean;
  release: () => void;
}

// One request owns this mutable sink; the Nest service owns shared transports.
export class BotStreamingReplySession implements BotStreamingReplySink {
  private readonly logger = new Logger(BotStreamingReplySession.name);
  private tail = Promise.resolve();
  private finishing?: Promise<void>;
  private disposed = false;
  private text = '';
  private sentPrefix = '';
  private fragments = 0;
  private round = 0;
  private failed = false;
  private native?: QqNativeStreamSession;
  private nativeDisabled = false;
  private nativeUpdatesFailed = false;
  private readonly quota: number;
  private readonly canContinue: boolean;
  private readonly onAbort = () => {
    if (this.deps.isCurrent()) this.deps.delivery.clear(this.key);
    this.dispose();
  };

  constructor(
    private readonly message: BotMessage,
    private readonly key: string,
    private readonly sequence: BotStreamingReplySequence,
    private readonly deps: StreamingReplyDependencies,
    private readonly signal?: AbortSignal,
  ) {
    this.quota =
      message.scope === 'group' ? GROUP_REPLY_LIMIT : PRIVATE_REPLY_LIMIT;
    this.canContinue = message.scope === 'user' || !!message.userOpenid;
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  async onContentDelta(delta: string): Promise<void> {
    throwIfAborted(this.signal);
    if (!delta || this.disposed || this.finishing || !this.deps.isCurrent())
      return;
    this.text += delta;
    const round = this.round;
    return this.enqueue(async () => {
      if (!this.active() || round !== this.round) return;
      if (
        this.message.scope === 'user' &&
        this.deps.native &&
        !this.nativeDisabled
      ) {
        await this.updateNative();
      } else {
        await this.flushFragments(round);
      }
    });
  }

  async reset(): Promise<void> {
    throwIfAborted(this.signal);
    if (this.disposed || this.finishing || !this.deps.isCurrent()) return;
    this.round += 1;
    this.text = '';
    this.sentPrefix = '';
    // Already sent group fragments stay visible; their QQ sequence is retained.
    await Promise.all([this.tail, this.native?.reset()]);
    throwIfAborted(this.signal);
  }

  async finish(fullText: string): Promise<void> {
    throwIfAborted(this.signal);
    if (this.finishing) return this.finishing;
    if (!this.active()) return;
    this.finishing = this.enqueue(async () => {
      try {
        if (!this.active()) return;
        const finalText = fullText || this.text;
        if (!this.text && !this.native && this.fragments === 0) {
          // JSON/non-streaming providers retain the existing short Markdown
          // rendering and do not reserve a native stream sequence at all.
          if (this.message.scope === 'group') {
            this.deps.replies.queueMarkdownReply(this.key, finalText);
          } else {
            this.deps.replies.queueReply(this.key, finalText);
          }
          await this.deps.replies.sendQueuedReply(
            this.message,
            this.key,
            this.sequence.getSequence(),
            this.signal,
          );
          return;
        }
        if (await this.finishNative(finalText)) return;
        await this.finishFragments(finalText);
      } finally {
        this.dispose();
      }
    });
    return this.finishing;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.native?.cancel();
    this.signal?.removeEventListener('abort', this.onAbort);
    this.deps.release();
  }

  private async updateNative(): Promise<void> {
    if (!this.text.trim() || this.nativeUpdatesFailed) return;
    try {
      this.ensureNative();
      await this.native!.update(this.text);
      throwIfAborted(this.signal);
    } catch {
      throwIfAborted(this.signal);
      if (!this.active()) return;
      this.logger.warn('QQ native stream update unavailable');
      if (this.native?.published) {
        // A final DONE can recover a failed update in the same message.
        this.nativeUpdatesFailed = true;
      } else {
        this.native?.cancel();
        this.native = undefined;
        this.nativeDisabled = true;
        await this.flushFragments(this.round);
      }
    }
  }

  private async finishNative(fullText: string): Promise<boolean> {
    if (
      this.message.scope !== 'user' ||
      !this.deps.native ||
      this.nativeDisabled ||
      !fullText.trim() ||
      (!this.native && this.fragments === 0 && !this.sentPrefix)
    )
      return false;
    try {
      this.ensureNative();
      await this.native!.complete(fullText);
      throwIfAborted(this.signal);
      if (!this.active()) return true;
      this.deps.delivery.clear(this.key);
      return true;
    } catch {
      throwIfAborted(this.signal);
      if (!this.active()) return true;
      this.logger.warn(
        'QQ native stream completion unavailable; retaining remaining text',
      );
      this.sentPrefix = this.native?.text ?? '';
      this.native?.cancel();
      return false;
    }
  }

  private ensureNative(): void {
    if (this.native) return;
    if (this.sequence.getSequence() >= this.quota) {
      throw new Error('No QQ reply sequence remains for a native stream');
    }
    this.native = this.deps.native!.open(
      this.message.peerId,
      this.message.id,
      this.reserve(),
      this.signal,
    );
  }

  private async flushFragments(round: number): Promise<void> {
    while (
      this.active() &&
      !this.failed &&
      round === this.round &&
      this.sequence.getSequence() < this.quota - 2
    ) {
      const remaining = this.text.slice(this.sentPrefix.length);
      const threshold =
        this.fragments === 0 ? this.deps.firstChunkSize : this.deps.chunkSize;
      if (Array.from(remaining).length < threshold || !remaining.trim()) return;
      const chunk = this.nextFragment(threshold);
      if (!chunk || chunk.sourceLength < 1) return;
      try {
        await this.send(chunk.content, chunk.plainText);
        if (!this.active()) return;
        this.fragments += 1;
        if (round === this.round)
          this.sentPrefix += remaining.slice(0, chunk.sourceLength);
      } catch {
        throwIfAborted(this.signal);
        this.failed = true;
        this.logger.warn(
          'QQ streaming fragment failed; remaining text will be available via /MORE',
        );
      }
    }
  }

  private nextFragment(threshold: number): MarkdownReplyChunk | undefined {
    const offset = this.sentPrefix.length;
    const remaining = this.text.slice(offset);
    if (this.message.scope !== 'group') {
      const content = splitMessageContent(remaining, threshold)[0];
      return { content, sourceLength: content.length, plainText: true };
    }
    const chunk = takeMarkdownStreamChunk(
      this.text,
      this.deps.chunkSize,
      offset,
    );
    if (
      chunk &&
      Array.from(remaining.slice(0, chunk.sourceLength)).length < threshold &&
      Array.from(remaining).length < this.deps.chunkSize
    )
      return undefined;
    return chunk;
  }

  private async finishFragments(fullText: string): Promise<void> {
    if (!this.active()) return;
    let remaining = fullText;
    if (fullText.startsWith(this.sentPrefix)) {
      remaining = fullText.slice(this.sentPrefix.length);
    } else if (this.sentPrefix) {
      this.logger.warn('QQ streamed prefix differs from the final answer');
      remaining = `最终答复已更新，以下为完整内容：\n${fullText}`;
    }
    const chunks =
      this.message.scope === 'group'
        ? splitMarkdownReply(
            fullText.startsWith(this.sentPrefix) ? fullText : remaining,
            this.deps.chunkSize,
            fullText.startsWith(this.sentPrefix) ? this.sentPrefix.length : 0,
          )
        : splitMessageContent(remaining, this.deps.chunkSize).map(
            (content) => ({
              content,
              plainText: true,
            }),
          );
    throwIfAborted(this.signal);
    if (!this.deps.isCurrent()) return;
    this.deps.delivery.queueChunks(this.key, chunks);
    if (this.failed) {
      if (!this.canContinue) this.deps.delivery.clear(this.key);
      return;
    }
    const budget = Math.max(0, this.quota - this.sequence.getSequence());
    try {
      await this.deps.delivery.deliver(
        this.key,
        budget,
        (content, plainText) => this.send(content, plainText),
        this.canContinue,
      );
    } catch {
      throwIfAborted(this.signal);
      this.logger.warn(
        'QQ streaming reply delivery failed; remaining text is available via /MORE',
      );
    } finally {
      if (!this.canContinue && this.active())
        this.deps.delivery.clear(this.key);
    }
  }

  private async send(content: string, plainText: boolean): Promise<void> {
    throwIfAborted(this.signal);
    if (!this.active()) return;
    await this.deps.replies.sendReplyChunk(
      this.message,
      content,
      this.reserve(),
      plainText,
      this.signal,
    );
    throwIfAborted(this.signal);
  }

  private reserve(): number {
    throwIfAborted(this.signal);
    if (!this.active() || this.sequence.getSequence() >= this.quota) {
      throw new Error('QQ passive reply quota exhausted');
    }
    const next = this.sequence.reserveSequence();
    if (!Number.isSafeInteger(next) || next < 1 || next > this.quota) {
      throw new Error('Invalid QQ reply sequence');
    }
    return next;
  }

  private active(): boolean {
    return !this.disposed && !this.signal?.aborted && this.deps.isCurrent();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const pending = this.tail.then(operation);
    // Observe rejected callbacks even when a model transport stops awaiting.
    this.tail = pending.catch(() => undefined);
    return pending;
  }
}
