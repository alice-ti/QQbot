import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AgentService } from '../../agent/agent.service.js';
import { BotCommand } from '../constants/commands.js';
import { GroupMessageDto } from '../dto/bot-event.dto.js';
import { JmCommandHandler } from '../handlers/jm-command.handler.js';
import { SongCommandHandler } from '../handlers/song-command.handler.js';
import { TTSCommandHandler } from '../handlers/tts-command.handler.js';
import type { CommandHandler } from '../interfaces/command-handler.interface.js';
import { BotService } from './bot.service.js';

@Injectable()
export class BotEventService implements OnModuleDestroy {
  private readonly logger = new Logger(BotEventService.name);
  private readonly commandHandlers: Map<string, CommandHandler>;
  private readonly processedMessages = new Set<string>();
  private readonly pendingMessages = new Set<string>();
  private readonly tasks = new Set<Promise<void>>();

  constructor(
    private readonly botService: BotService,
    private readonly agentService: AgentService,
    jmHandler: JmCommandHandler,
    ttsHandler: TTSCommandHandler,
    songHandler: SongCommandHandler,
  ) {
    this.commandHandlers = new Map<BotCommand, CommandHandler>([
      [BotCommand.JM, jmHandler],
      [BotCommand.TTS, ttsHandler],
      [BotCommand.SONG, songHandler],
    ]);
  }

  enqueue(eventType: string, data: Record<string, unknown>): void {
    if (eventType !== 'GROUP_AT_MESSAGE_CREATE') {
      return;
    }

    const message = plainToInstance(GroupMessageDto, data);
    if (validateSync(message).length > 0) {
      throw new BadRequestException('Invalid QQ group message');
    }

    const messageKey = `${message.group_openid}:${message.id}`;
    if (
      this.pendingMessages.has(messageKey) ||
      this.processedMessages.has(messageKey)
    ) {
      return;
    }

    this.pendingMessages.add(messageKey);
    // 下一轮事件循环才执行业务，保证所有命令及 Agent 都不阻塞 HTTP ACK。
    const task = new Promise<void>((resolve) => setImmediate(resolve))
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
      });
    this.tasks.add(task);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.tasks);
  }

  private async handleMessage(message: GroupMessageDto): Promise<void> {
    const { id, group_openid: groupOpenid, content } = message;
    const command = Object.values(BotCommand).find((item) =>
      content.trim().startsWith(item),
    );
    const handler = command && this.commandHandlers.get(command);
    if (handler) {
      await handler.handle({ content, groupOpenid, messageId: id });
      return;
    }

    const reply = await this.agentService.reply({
      content,
      groupOpenid,
      messageId: id,
      userOpenid: message.author?.member_openid ?? message.author?.user_openid,
      sendTts: (text) =>
        this.botService.sendTTSMessage(groupOpenid, {
          msg_type: 7,
          content: text,
          msg_id: id,
        }),
    });
    await this.botService.sendMessage(groupOpenid, {
      msg_type: 0,
      content: reply,
      msg_id: id,
    });
  }
}
