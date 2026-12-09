import { HttpException, Injectable, Logger } from '@nestjs/common';
import { BotService } from '../services/bot.service.js';
import type { CommandHandler } from '../interfaces/command-handler.interface.js';
import { throwIfAborted } from '../../../common/cancellation.js';

@Injectable()
export class TTSCommandHandler implements CommandHandler {
  private readonly logger = new Logger(TTSCommandHandler.name);

  constructor(private readonly botService: BotService) {}

  async handle({
    content,
    groupOpenid,
    messageId,
    signal,
  }: {
    content: string;
    groupOpenid: string;
    messageId: string;
    signal?: AbortSignal;
  }): Promise<void> {
    throwIfAborted(signal);
    const cleanContent = content.replace('/TTS', '').trim();
    if (!cleanContent) {
      await this.botService.sendMessage(
        groupOpenid,
        {
          msg_id: messageId,
          content: '请输入要朗读的文本，例如：/TTS 你好。',
          msg_type: 0,
        },
        signal,
      );
      return;
    }
    try {
      await this.botService.sendTTSMessage(
        groupOpenid,
        {
          msg_id: messageId,
          content: cleanContent,
          msg_type: 7,
        },
        undefined,
        signal,
      );
    } catch (error: unknown) {
      throwIfAborted(signal);
      this.logger.error(
        'QQ TTS command failed',
        error instanceof Error ? error.stack : undefined,
      );
      await this.botService.sendMessage(
        groupOpenid,
        {
          msg_id: messageId,
          content:
            error instanceof HttpException
              ? error.message
              : '语音生成或发送失败，请稍后重试。',
          msg_type: 0,
        },
        signal,
      );
    }
  }
}
