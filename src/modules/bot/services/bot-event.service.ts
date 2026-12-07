import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AgentService } from '../../agent/agent.service.js';
import type { ImageInput } from '../../vision/interfaces/image-understanding.interface.js';
import { BotCommand } from '../constants/commands.js';
import { C2cMessageDto, GroupMessageDto } from '../dto/bot-event.dto.js';
import { MsgType } from '../dto/bot.message.dto.js';
import { TTSCommandHandler } from '../handlers/tts-command.handler.js';
import type { CommandHandler } from '../interfaces/command-handler.interface.js';
import { BotService } from './bot.service.js';
import { GroupConversationService } from './group-conversation.service.js';
import { ReplyDeliveryService } from './reply-delivery.service.js';
import {
  DEFAULT_QQ_MESSAGE_CHUNK_SIZE,
  splitMessageContent,
} from './message-splitter.js';

// Use QQ's ordinary passive-reply quotas, regardless of group admin privileges.
const GROUP_REPLY_LIMIT = 5;
const PRIVATE_REPLY_LIMIT = 4;

interface BotMessage {
  scope: 'group' | 'user';
  peerId: string;
  userOpenid?: string;
  id: string;
  content: string;
  images: ImageInput[];
  mentioned: boolean;
  referenceMessageId?: string;
}

@Injectable()
export class BotEventService implements OnModuleDestroy {
  private readonly logger = new Logger(BotEventService.name);
  private readonly commandHandlers: Map<string, CommandHandler>;
  private readonly processedMessages = new Set<string>();
  private readonly pendingMessages = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly conversationTasks = new Map<string, Promise<void>>();
  private readonly messageChunkSize: number;

  constructor(
    private readonly botService: BotService,
    private readonly agentService: AgentService,
    private readonly groupConversations: GroupConversationService,
    private readonly replyDelivery: ReplyDeliveryService,
    configService: ConfigService,
    ttsHandler: TTSCommandHandler,
  ) {
    this.commandHandlers = new Map<BotCommand, CommandHandler>([
      [BotCommand.TTS, ttsHandler],
    ]);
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

  enqueue(eventType: string, data: Record<string, unknown>): void {
    const message = this.parseMessage(eventType, data);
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

    if (
      message.scope === 'group' &&
      !this.groupConversations.accept(
        message.peerId,
        message.userOpenid,
        message.mentioned,
      )
    ) {
      return;
    }

    this.pendingMessages.add(messageKey);
    const conversationKey = this.getConversationKey(message);
    const previousTask = this.conversationTasks.get(conversationKey);
    // 下一轮事件循环才执行业务，保证所有命令及 Agent 都不阻塞 HTTP ACK。
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      // 同一个会话按接收顺序执行，确保后续消息读取到上一轮上下文。
      .then(() => previousTask)
      .then(() => this.handleMessage(message))
      .then(() => {
        this.processedMessages.add(messageKey);
        if (this.processedMessages.size > 1000) {
          this.processedMessages.delete(
            this.processedMessages.values().next().value,
          );
        }
      })
      .catch((error: unknown) => {
        this.logger.error(
          `QQ message handling failed: ${message.id}`,
          error instanceof Error ? error.stack : undefined,
        );
      })
      .finally(() => {
        this.pendingMessages.delete(messageKey);
        this.tasks.delete(task);
        if (this.conversationTasks.get(conversationKey) === task) {
          this.conversationTasks.delete(conversationKey);
        }
      });
    this.tasks.add(task);
    this.conversationTasks.set(conversationKey, task);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.tasks);
  }

  private parseMessage(
    eventType: string,
    data: Record<string, unknown>,
  ): BotMessage | undefined {
    if (eventType === 'C2C_MESSAGE_CREATE') {
      const message = plainToInstance(C2cMessageDto, data);
      if (validateSync(message).length > 0) {
        throw new BadRequestException('Invalid QQ private message');
      }
      const images = this.extractImages(message.attachments);
      if (message.author.bot) return;
      if (!message.content.trim() && images.length === 0) return;
      return {
        scope: 'user',
        peerId: message.author.user_openid,
        userOpenid: message.author.user_openid,
        id: message.id,
        content: message.content.trim(),
        images,
        mentioned: false,
        ...(message.message_reference?.message_id
          ? { referenceMessageId: message.message_reference.message_id }
          : {}),
      };
    }

    if (
      eventType !== 'GROUP_AT_MESSAGE_CREATE' &&
      eventType !== 'GROUP_MESSAGE_CREATE'
    ) {
      return;
    }
    const message = plainToInstance(GroupMessageDto, data);
    if (validateSync(message).length > 0) {
      throw new BadRequestException('Invalid QQ group message');
    }
    if (message.author?.bot) return;

    const selfMentions = message.mentions?.filter((mention) => mention.is_you);
    const mentioned =
      eventType === 'GROUP_AT_MESSAGE_CREATE' || !!selfMentions?.length;
    // 续聊期间 @ 其他成员或 @ 全体成员的消息不交给机器人。
    if (
      !mentioned &&
      (message.mentions?.length || /<@!?[^>]+>/.test(message.content))
    ) {
      return;
    }
    let content = message.content;
    for (const mention of selfMentions ?? []) {
      const openid = mention.member_openid ?? mention.id;
      if (openid) {
        content = content
          .replaceAll(`<@${openid}>`, '')
          .replaceAll(`<@!${openid}>`, '');
      }
    }
    content = content.trim();
    const images = this.extractImages(message.attachments);
    // 引用消息本身也是用户输入；即使当前文本只有 @ 机器人，也要继续读取引用内容。
    if (
      !content &&
      images.length === 0 &&
      !message.message_reference?.message_id
    )
      return;

    return {
      scope: 'group',
      peerId: message.group_openid,
      userOpenid:
        message.author?.member_openid ??
        message.author?.user_openid ??
        message.author?.id,
      id: message.id,
      content,
      images,
      mentioned,
      ...(message.message_reference?.message_id
        ? { referenceMessageId: message.message_reference.message_id }
        : {}),
    };
  }

  private extractImages(
    attachments: Array<{ content_type?: string; url?: string }> | undefined,
  ): ImageInput[] {
    return (attachments ?? [])
      .filter((attachment) => {
        const contentType = attachment.content_type?.toLowerCase();
        return (
          (contentType === 'image' || contentType?.startsWith('image/')) &&
          Boolean(attachment.url)
        );
      })
      .slice(0, 4)
      .map((attachment) => ({
        url: attachment.url!,
        contentType: attachment.content_type,
      }));
  }

  private async handleMessage(message: BotMessage): Promise<void> {
    const { id, peerId, userOpenid, content, images } = message;
    const conversationKey = this.getConversationKey(message);
    const normalizedContent = content.trim().toUpperCase();
    if (normalizedContent === '/NEW' || normalizedContent === '/CLEAR') {
      this.replyDelivery.clear(conversationKey);
      this.agentService.clearSession(
        peerId,
        userOpenid,
        message.scope === 'user' ? 'user' : 'group',
      );
      const resetReply = '已清空当前会话记忆，接下来会从新的对话开始。';
      if (message.scope === 'user') {
        await this.botService.sendPrivateMessage(peerId, {
          msg_type: MsgType.Markdown,
          markdown: { content: resetReply },
          msg_id: id,
        });
      } else {
        await this.botService.sendMessage(peerId, {
          msg_type: MsgType.Markdown,
          markdown: { content: resetReply },
          msg_id: id,
          msg_seq: 1,
        });
      }
      return;
    }

    if (normalizedContent === '/MORE') {
      if (message.scope === 'group' && !message.userOpenid) {
        this.queueReply(
          conversationKey,
          '当前消息缺少成员标识，无法安全续发历史回复。',
        );
      } else if (!this.replyDelivery.has(conversationKey)) {
        this.queueReply(conversationKey, '当前没有待发送的剩余内容。');
      }
      await this.sendQueuedReply(message, conversationKey);
      return;
    }

    if (message.scope === 'user') {
      const reply = await this.agentService.reply({
        scope: 'user',
        content,
        userOpenid,
        messageId: id,
        ...(images.length > 0 ? { images } : {}),
      });
      this.queueReply(conversationKey, reply);
      await this.sendQueuedReply(message, conversationKey);
      return;
    }

    const command = Object.values(BotCommand).find((item) => {
      const normalized = content.trim();
      return (
        normalized === item ||
        (normalized.startsWith(item) &&
          /^\s/u.test(normalized.slice(item.length)))
      );
    });
    const handler = command && this.commandHandlers.get(command);
    if (handler) {
      await handler.handle({ content, groupOpenid: peerId, messageId: id });
      return;
    }

    let messageSequence = 0;
    let agentContent = content;
    if (message.referenceMessageId) {
      const referencedContent = await this.botService.getGroupMessageContent(
        peerId,
        message.referenceMessageId,
      );
      if (referencedContent) {
        agentContent = [
          '[引用的历史消息]',
          referencedContent,
          '[当前消息]',
          content,
        ].join('\n');
      }
    }
    const reply = await this.agentService.reply({
      content: agentContent,
      scope: userOpenid ? 'group-member' : 'group',
      groupOpenid: peerId,
      messageId: id,
      userOpenid,
      ...(images.length > 0 ? { images } : {}),
      sendTts: (text, voiceId) => {
        // Reserve two slots for text and, if needed, the continuation hint.
        if (messageSequence >= GROUP_REPLY_LIMIT - 2) {
          return Promise.reject(new Error('当前消息的语音回复次数已达上限。'));
        }
        return this.botService.sendTTSMessage(
          peerId,
          {
            msg_type: 7,
            content: text,
            msg_id: id,
            msg_seq: ++messageSequence,
          },
          voiceId,
        );
      },
    });
    this.queueReply(conversationKey, reply);
    await this.sendQueuedReply(message, conversationKey, messageSequence);
  }

  private getConversationKey(message: BotMessage): string {
    return JSON.stringify([message.scope, message.peerId, message.userOpenid]);
  }

  private queueReply(conversationKey: string, reply: string): void {
    const chunks = splitMessageContent(reply, this.messageChunkSize);
    // Long replies use literal text so split Markdown syntax cannot invalidate
    // a chunk. Short replies keep the existing Markdown rendering.
    this.replyDelivery.queue(conversationKey, chunks, chunks.length > 1);
  }

  private async sendQueuedReply(
    message: BotMessage,
    conversationKey: string,
    initialSequence = 0,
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
          const body = {
            ...(plainText
              ? { msg_type: MsgType.Text, content }
              : { msg_type: MsgType.Markdown, markdown: { content } }),
            msg_id: message.id,
            msg_seq: ++sequence,
          };
          if (message.scope === 'group') {
            await this.botService.sendMessage(message.peerId, body);
          } else {
            await this.botService.sendPrivateMessage(message.peerId, body);
          }
        },
        canContinue,
      );
    } catch (error: unknown) {
      // Keep unsent content for /MORE, and finish this accepted event. Replaying
      // the Agent could repeat tools and restart msg_seq after a partial reply.
      this.logger.error(
        `QQ reply delivery failed; remaining content is available via /MORE`,
        error instanceof Error ? error.stack : undefined,
      );
    } finally {
      if (!canContinue) this.replyDelivery.clear(conversationKey);
    }
  }
}
