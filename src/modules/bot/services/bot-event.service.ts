import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AgentService } from '../../agent/agent.service.js';
import type { ImageInput } from '../../vision/interfaces/image-understanding.interface.js';
import { BotCommand } from '../constants/commands.js';
import { C2cMessageDto, GroupMessageDto } from '../dto/bot-event.dto.js';
import { MsgType } from '../dto/bot.message.dto.js';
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
    const normalizedContent = content.trim().toUpperCase();
    if (normalizedContent === '/NEW' || normalizedContent === '/CLEAR') {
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
    if (message.scope === 'user') {
      const reply = await this.agentService.reply({
        scope: 'user',
        content,
        userOpenid,
        messageId: id,
        ...(images.length > 0 ? { images } : {}),
      });
      await this.botService.sendPrivateMessage(peerId, {
        msg_type: MsgType.Markdown,
        markdown: { content: reply },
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
      sendTts: (text, voiceId) =>
        this.botService.sendTTSMessage(
          peerId,
          {
            msg_type: 7,
            content: text,
            msg_id: id,
            msg_seq: ++messageSequence,
          },
          voiceId,
        ),
    });
    await this.botService.sendMessage(peerId, {
      msg_type: MsgType.Markdown,
      markdown: { content: reply },
      msg_id: id,
      msg_seq: ++messageSequence,
    });
  }
}
