import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import { MsgType } from '../dto/bot.message.dto.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import { BotService } from '../api/bot.service.js';
import { ReplyDeliveryService } from './reply-delivery.service.js';
import {
  DEFAULT_QQ_MESSAGE_CHUNK_SIZE,
  splitMessageContent,
} from './message-splitter.js';
import { splitMarkdownReply } from './markdown-message-splitter.js';

// Use QQ's ordinary passive-reply quotas, regardless of group admin privileges.
export const GROUP_REPLY_LIMIT = 5;
export const PRIVATE_REPLY_LIMIT = 4;

@Injectable()
export class BotReplyService {
  private readonly logger = new Logger(BotReplyService.name);
  private readonly messageChunkSize: number;

  constructor(
    private readonly botService: BotService,
    private readonly replyDelivery: ReplyDeliveryService,
    configService: ConfigService,
  ) {
    this.messageChunkSize =
      configService.get<number>('qq.messageChunkSize') ??
      DEFAULT_QQ_MESSAGE_CHUNK_SIZE;
    if (
      !Number.isSafeInteger(this.messageChunkSize) ||
      this.messageChunkSize < 64
    ) {
      throw new Error('qq.messageChunkSize must be an integer of at least 64');
    }
  }

  async sendControlReply(
    message: BotMessage,
    content: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.sendTextReply(message, content, 1, signal);
  }

  async sendTextReply(
    message: BotMessage,
    content: string,
    sequence: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.sendReplyChunk(message, content, sequence, true, signal);
  }

  async sendReplyChunk(
    message: BotMessage,
    content: string,
    sequence: number,
    plainText: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    const body = {
      ...(plainText
        ? { content, msg_type: MsgType.Text }
        : { msg_type: MsgType.Markdown, markdown: { content } }),
      msg_id: message.id,
      msg_seq: sequence,
    };
    if (message.scope === 'group') {
      await this.botService.sendMessage(message.peerId, body, signal);
    } else {
      await this.botService.sendPrivateMessage(message.peerId, body, signal);
    }
  }

  queueReply(conversationKey: string, reply: string): void {
    const chunks = splitMessageContent(reply, this.messageChunkSize);
    // Long replies use literal text so split Markdown syntax cannot invalidate
    // a chunk. Short replies keep the existing Markdown rendering.
    this.replyDelivery.queue(conversationKey, chunks, chunks.length > 1);
  }

  queueMarkdownReply(conversationKey: string, reply: string): void {
    this.replyDelivery.queueChunks(
      conversationKey,
      splitMarkdownReply(reply, this.messageChunkSize),
    );
  }

  async sendQueuedReply(
    message: BotMessage,
    conversationKey: string,
    initialSequence = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    let sequence = initialSequence;
    const canContinue = message.scope === 'user' || !!message.userOpenid;
    const limit =
      message.scope === 'group' ? GROUP_REPLY_LIMIT : PRIVATE_REPLY_LIMIT;
    try {
      await this.replyDelivery.deliver(
        conversationKey,
        limit - initialSequence,
        async (content, plainText) => {
          throwIfAborted(signal);
          await this.sendReplyChunk(
            message,
            content,
            ++sequence,
            plainText,
            signal,
          );
        },
        canContinue,
      );
    } catch (error: unknown) {
      throwIfAborted(signal);
      // Keep unsent content for /MORE, and finish this accepted event. Replaying
      // the Agent could repeat tools and restart msg_seq after a partial reply.
      this.logger.error(
        `QQ reply delivery failed; remaining content is available via /MORE`,
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      if (!canContinue && !signal?.aborted) {
        this.replyDelivery.clear(conversationKey);
      }
    }
  }
}
