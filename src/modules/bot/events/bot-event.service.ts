import { Injectable, Logger, Optional } from '@nestjs/common';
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
import {
  ConversationQueueFullError,
  ConversationTaskService,
} from '../conversations/conversation-task.service.js';
import type { ConversationTaskContext } from '../conversations/conversation-task.service.js';
import { ConversationMessageQueueService } from '../conversations/conversation-message-queue.service.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import { isBotControlCommand } from '../constants/commands.js';

@Injectable()
export class BotEventService implements OnModuleDestroy {
  private readonly logger = new Logger(BotEventService.name);
  private readonly processedMessages = new Set<string>();
  private readonly pendingMessages = new Set<string>();
  private readonly pendingControlMessages = new Set<string>();
  private readonly userRateLimitMax: number;
  private readonly userRateLimitWindowMs: number;
  private readonly maxPendingMessages: number;
  private readonly maxPendingControlMessages: number;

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
    @Optional() private readonly messageQueue?: ConversationMessageQueueService,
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
      this.messageQueue?.stop(conversationKey);
      this.conversationTasks.stop(conversationKey);
      this.replyDelivery.clear(conversationKey);
      if (message.scope === 'group') {
        this.groupConversations.stop(message.peerId, message.userOpenid);
      }
    }

    if (!this.admit(message, messageKey, isStop)) return;

    const control = isBotControlCommand(message.content, message.scope);
    const pendingCount = control
      ? this.pendingControlMessages.size
      : this.pendingMessages.size - this.pendingControlMessages.size;
    const limit = control
      ? this.maxPendingControlMessages
      : this.maxPendingMessages;
    if (pendingCount >= limit) {
      this.markProcessed(messageKey);
      this.logger.warn(
        'QQ pending message capacity reached; incoming message was not queued',
      );
      return;
    }
    this.pendingMessages.add(messageKey);
    if (control) this.pendingControlMessages.add(messageKey);
    void this.dispatch(message, conversationKey)
      .then((result) => {
        if (
          result.status === 'failed' &&
          result.error instanceof ConversationQueueFullError
        ) {
          this.markProcessed(messageKey);
          this.logger.warn(
            'QQ background task capacity reached; incoming message was not queued',
          );
          return;
        }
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
        this.pendingControlMessages.delete(messageKey);
      });
  }

  async onModuleDestroy(): Promise<void> {
    await this.messageQueue?.drain();
    await this.conversationTasks.drain();
    await this.groupHistory.drain();
  }

  private admit(
    message: BotMessage,
    messageKey: string,
    isStop: boolean,
  ): boolean {
    // Group and private identities have independent namespaces; the same author
    // shares one rate budget across conversations within each namespace.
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
    if (admission.allowed) return true;
    this.markProcessed(messageKey);
    // STOP already took effect; its separate budget only limits confirmations.
    if (!isStop && admission.notify) {
      void this.conversationTasks
        .enqueue(
          `rate-limit-notice:${messageKey}`,
          ({ signal }) =>
            this.replies.sendControlReply(
              message,
              `消息太频繁，请约 ${Math.ceil(admission.retryAfterMs / 1000)} 秒后再试。发送 /STOP 仍可停止当前任务。`,
              signal,
            ),
          { control: true },
        )
        .then((result) => {
          if (result.status === 'failed' || result.status === 'timed-out') {
            this.logger.warn('QQ rate-limit notice delivery failed');
          }
        });
    }
    return false;
  }

  private dispatch(message: BotMessage, conversationKey: string) {
    const work = (
      combined: BotMessage,
      context: ConversationTaskContext & {
        takeFollowUp?: () => { content: string; messageId: string }[];
      },
    ) =>
      this.handler.handle(combined, context.signal, {
        deadlineAt: context.deadlineAt,
        traceId: context.traceId,
        ...(context.takeFollowUp ? { takeFollowUp: context.takeFollowUp } : {}),
      });
    if (this.messageQueue) return this.messageQueue.enqueue(message, work);
    const key =
      message.content.trim().toUpperCase() === '/STATUS'
        ? `status:${conversationKey}:${message.id}`
        : conversationKey;
    return this.conversationTasks.enqueue(
      key,
      (context) => work(message, context),
      { control: isBotControlCommand(message.content, message.scope) },
    );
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
