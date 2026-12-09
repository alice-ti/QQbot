import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GroupHistoryService } from '../../history/group-history.service.js';
import { RequestRateLimitService } from '../../rate-limit/request-rate-limit.service.js';
import { BotMessageHandlerService } from '../handlers/bot-message-handler.service.js';
import { getBotConversationKey } from './bot-message-key.js';
import { BotMessageParserService } from './bot-message-parser.service.js';
import { BotReplyService } from '../replies/bot-reply.service.js';
import { GroupConversationService } from '../conversations/group-conversation.service.js';
import { ReplyDeliveryService } from '../replies/reply-delivery.service.js';
import { ConversationTaskService } from '../conversations/conversation-task.service.js';

@Injectable()
export class BotEventService implements OnModuleDestroy {
  private readonly logger = new Logger(BotEventService.name);
  private readonly processedMessages = new Set<string>();
  private readonly pendingMessages = new Set<string>();
  private readonly userRateLimitMax: number;
  private readonly userRateLimitWindowMs: number;

  constructor(
    private readonly parser: BotMessageParserService,
    private readonly handler: BotMessageHandlerService,
    private readonly replies: BotReplyService,
    private readonly groupConversations: GroupConversationService,
    private readonly replyDelivery: ReplyDeliveryService,
    configService: ConfigService,
    private readonly rateLimit: RequestRateLimitService,
    private readonly conversationTasks: ConversationTaskService,
    private readonly groupHistory: GroupHistoryService,
  ) {
    this.userRateLimitMax =
      configService.get<number>('qq.userRateLimitMax') ?? 6;
    this.userRateLimitWindowMs =
      configService.get<number>('qq.userRateLimitWindowMs') ?? 60_000;
    if (
      !Number.isSafeInteger(this.userRateLimitMax) ||
      this.userRateLimitMax < 0
    ) {
      throw new Error('qq.userRateLimitMax must be a non-negative integer');
    }
    if (
      !Number.isSafeInteger(this.userRateLimitWindowMs) ||
      this.userRateLimitWindowMs <= 0
    ) {
      throw new Error('qq.userRateLimitWindowMs must be a positive integer');
    }
  }

  enqueue(eventType: string, data: Record<string, unknown>): void {
    const message = this.parser.parse(eventType, data);
    if (!message) return;

    const messageKey = JSON.stringify([
      message.scope,
      message.peerId,
      message.id,
    ]);
    if (
      this.pendingMessages.has(messageKey) ||
      this.processedMessages.has(messageKey)
    ) {
      return;
    }

    const conversationKey = getBotConversationKey(message);
    const isStop = message.content.trim().toUpperCase() === '/STOP';
    if (
      message.scope === 'group' &&
      !(isStop && this.conversationTasks.has(conversationKey)) &&
      !this.groupConversations.accept(
        message.peerId,
        message.userOpenid,
        message.mentioned,
      )
    ) {
      return;
    }

    if (isStop) {
      this.conversationTasks.stop(conversationKey);
      this.replyDelivery.clear(conversationKey);
      if (message.scope === 'group') {
        this.groupConversations.stop(message.peerId, message.userOpenid);
      }
    }

    // Group and private openids use separate namespaces. Within a namespace,
    // the same author shares a budget across conversations and groups.
    const rateKey = JSON.stringify([
      isStop ? 'qq-stop' : 'qq-user',
      message.scope,
      message.userOpenid ?? message.peerId,
    ]);
    const admission = this.rateLimit.consume(
      rateKey,
      isStop ? 3 : this.userRateLimitMax,
      this.userRateLimitWindowMs,
    );
    if (!admission.allowed) {
      this.markProcessed(messageKey);
      // STOP always takes effect. Its separate limit only suppresses repeated
      // confirmations; normal excess messages receive one notice per window.
      if (!isStop && admission.notify) {
        void this.conversationTasks
          .enqueue(`rate-limit-notice:${messageKey}`, ({ signal }) =>
            this.replies.sendControlReply(
              message,
              `消息太频繁，请约 ${Math.ceil(admission.retryAfterMs / 1000)} 秒后再试。发送 /STOP 仍可停止当前任务。`,
              signal,
            ),
          )
          .then((result) => {
            if (result.status === 'failed' || result.status === 'timed-out') {
              this.logger.warn('QQ rate-limit notice delivery failed');
            }
          });
      }
      return;
    }

    this.pendingMessages.add(messageKey);
    void this.conversationTasks
      .enqueue(conversationKey, ({ signal }) =>
        this.handler.handle(message, signal),
      )
      .then((result) => {
        if (result.status !== 'failed') {
          this.markProcessed(messageKey);
          if (result.status === 'timed-out') {
            this.logger.warn(`QQ message handling timed out: ${message.id}`);
          }
          return;
        }
        this.logger.error(
          `QQ message handling failed: ${message.id}`,
          result.error instanceof Error ? result.error.stack : undefined,
        );
      })
      .finally(() => {
        this.pendingMessages.delete(messageKey);
      });
  }

  async onModuleDestroy(): Promise<void> {
    await this.conversationTasks.drain();
    await this.groupHistory.drain();
  }

  private markProcessed(messageKey: string): void {
    this.processedMessages.add(messageKey);
    if (this.processedMessages.size > 1000) {
      this.processedMessages.delete(
        this.processedMessages.values().next().value,
      );
    }
  }
}
