import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AgentService } from '../../agent/agent.service.js';
import { BotCommand } from '../constants/commands.js';
import { C2cMessageDto, GroupMessageDto } from '../dto/bot-event.dto.js';
import { SongCommandHandler } from '../handlers/song-command.handler.js';
import { TTSCommandHandler } from '../handlers/tts-command.handler.js';
import type { CommandHandler } from '../interfaces/command-handler.interface.js';
import { BotService } from './bot.service.js';
import { GroupConversationService } from './group-conversation.service.js';

interface BotMessage {
  scope: 'group' | 'user';
  peerId: string;
  userOpenid?: string;
  id: string;
  content: string;
  mentioned: boolean;
}

@Injectable()
export class BotEventService implements OnModuleDestroy {
  private readonly logger = new Logger(BotEventService.name);
  private readonly commandHandlers: Map<string, CommandHandler>;
  private readonly processedMessages = new Set<string>();
  private readonly pendingMessages = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly conversationTasks = new Map<string, Promise<void>>();

  constructor(
    private readonly botService: BotService,
    private readonly agentService: AgentService,
    private readonly groupConversations: GroupConversationService,
    ttsHandler: TTSCommandHandler,
    songHandler: SongCommandHandler,
  ) {
    this.commandHandlers = new Map<BotCommand, CommandHandler>([
      [BotCommand.TTS, ttsHandler],
      [BotCommand.SONG, songHandler],
    ]);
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
    const conversationKey = JSON.stringify([
      message.scope,
      message.peerId,
      message.userOpenid,
    ]);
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
      if (message.author.bot || !message.content.trim()) return;
      return {
        scope: 'user',
        peerId: message.author.user_openid,
        userOpenid: message.author.user_openid,
        id: message.id,
        content: message.content.trim(),
        mentioned: false,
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
    if (!content) return;

    return {
      scope: 'group',
      peerId: message.group_openid,
      userOpenid:
        message.author?.member_openid ??
        message.author?.user_openid ??
        message.author?.id,
      id: message.id,
      content,
      mentioned,
    };
  }

  private async handleMessage(message: BotMessage): Promise<void> {
    const { id, peerId, userOpenid, content } = message;
    if (message.scope === 'user') {
      const reply = await this.agentService.reply({
        scope: 'user',
        content,
        userOpenid,
        messageId: id,
      });
      await this.botService.sendPrivateMessage(peerId, {
        msg_type: 0,
        content: reply,
        msg_id: id,
      });
      return;
    }

    const command = Object.values(BotCommand).find((item) =>
      content.trim().startsWith(item),
    );
    const handler = command && this.commandHandlers.get(command);
    if (handler) {
      await handler.handle({ content, groupOpenid: peerId, messageId: id });
      return;
    }

    let messageSequence = 0;
    const reply = await this.agentService.reply({
      content,
      scope: userOpenid ? 'group-member' : 'group',
      groupOpenid: peerId,
      messageId: id,
      userOpenid,
      sendTts: (text) =>
        this.botService.sendTTSMessage(peerId, {
          msg_type: 7,
          content: text,
          msg_id: id,
          msg_seq: ++messageSequence,
        }),
    });
    await this.botService.sendMessage(peerId, {
      msg_type: 0,
      content: reply,
      msg_id: id,
      msg_seq: ++messageSequence,
    });
  }
}
