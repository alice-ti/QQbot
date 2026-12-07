import {
  BadGatewayException,
  Injectable,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';

import type { BaseMessage } from '../dto/bot.message.dto.js';
import { TtsService } from '../../tts/tts.service.js';

interface QqAccessTokenResponse {
  access_token: string;
  expires_in: number | string;
}

interface QqMessageResponse {
  id: string;
  timestamp: string;
}

interface QqGroupMessageResponse {
  id?: string;
  content?: string;
  markdown?: { content?: string };
}

@Injectable()
export class BotService implements OnModuleInit {
  private readonly logger = new Logger(BotService.name);
  private readonly botConfig: {
    appId: string;
    clientSecret: string;
  };
  private accessToken: string;
  private tokenExpireTime: number;

  constructor(
    private readonly ttsService: TtsService,
    private readonly configService: ConfigService,
    private readonly httpService: HttpService,
  ) {
    this.botConfig = {
      appId: this.configService.get<string>('qq.appId'),
      clientSecret: this.configService.get<string>('qq.secret'),
    };
  }

  async onModuleInit() {
    void this.getAccessToken().catch(() => {
      this.logger.error('QQ bot initialization failed');
    });
  }

  // 获取访问令牌
  async getAccessToken(): Promise<string> {
    try {
      const response = await firstValueFrom(
        this.httpService.post<QqAccessTokenResponse>(
          'https://bots.qq.com/app/getAppAccessToken',
          {
            appId: this.botConfig.appId,
            clientSecret: this.botConfig.clientSecret,
          },
          { timeout: this.configService.get<number>('qq.apiTimeoutMs') },
        ),
      );

      this.accessToken = response.data.access_token;
      this.tokenExpireTime =
        Date.now() + Number(response.data.expires_in) * 1000;
      return this.accessToken;
    } catch (error) {
      this.logger.error(
        '获取 access token 失败',
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  // 发送消息
  async sendMessage(
    groupOpenid: string,
    content: BaseMessage,
  ): Promise<QqMessageResponse> {
    return this.postMessage('groups', groupOpenid, content);
  }

  async sendPrivateMessage(
    userOpenid: string,
    content: BaseMessage,
  ): Promise<QqMessageResponse> {
    return this.postMessage('users', userOpenid, content);
  }

  async getGroupMessageContent(
    groupOpenid: string,
    messageId: string,
  ): Promise<string | undefined> {
    try {
      if (!this.accessToken || Date.now() >= this.tokenExpireTime) {
        await this.getAccessToken();
      }
      const response = await firstValueFrom(
        this.httpService.get<QqGroupMessageResponse>(
          `https://api.sgroup.qq.com/v2/groups/${encodeURIComponent(groupOpenid)}/messages/${encodeURIComponent(messageId)}`,
          {
            timeout: this.configService.get<number>('qq.apiTimeoutMs'),
            headers: {
              Authorization: `QQBot ${this.accessToken}`,
            },
          },
        ),
      );
      const content =
        response.data?.content ?? response.data?.markdown?.content;
      return typeof content === 'string' && content.trim()
        ? content.trim()
        : undefined;
    } catch (error) {
      this.logger.warn(
        `Failed to read quoted QQ group message: ${messageId}`,
        error instanceof Error ? error.message : undefined,
      );
      return undefined;
    }
  }

  private async postMessage(
    scope: 'groups' | 'users',
    peerId: string,
    content: BaseMessage,
  ): Promise<QqMessageResponse> {
    if (!this.accessToken || Date.now() >= this.tokenExpireTime) {
      await this.getAccessToken();
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post<QqMessageResponse>(
          `https://api.sgroup.qq.com/v2/${scope}/${encodeURIComponent(peerId)}/messages`,
          content,
          {
            timeout: this.configService.get<number>('qq.apiTimeoutMs'),
            headers: {
              Authorization: `QQBot ${this.accessToken}`,
            },
          },
        ),
      );
      return response.data;
    } catch (error) {
      this.logger.error(
        `发送${scope === 'groups' ? '群聊' : '私聊'}消息失败`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async sendTTSMessage(
    groupOpenid: string,
    message: BaseMessage,
    voiceId?: string,
  ): Promise<void> {
    const audioUrl = await this.ttsService.createAudioUrl(
      message.content,
      voiceId,
    );
    const fileInfo = await this.uploadVoice(groupOpenid, audioUrl);
    await this.sendMessage(groupOpenid, {
      msg_type: 7,
      content: message.content,
      msg_id: message.msg_id,
      msg_seq: message.msg_seq ?? 1,
      media: { file_info: fileInfo },
    });
  }

  private async uploadVoice(
    groupOpenid: string,
    audioUrl: string,
  ): Promise<string> {
    try {
      if (!this.accessToken || Date.now() >= this.tokenExpireTime) {
        await this.getAccessToken();
      }
      const response = await firstValueFrom(
        this.httpService.post<{ file_info?: string }>(
          'https://api.sgroup.qq.com/v2/groups/' +
            encodeURIComponent(groupOpenid) +
            '/files',
          { file_type: 3, url: audioUrl, srv_send_msg: false },
          {
            headers: { Authorization: 'QQBot ' + this.accessToken },
            timeout: this.configService.get<number>('qq.uploadTimeoutMs'),
          },
        ),
      );
      if (!response.data?.file_info) {
        throw new Error('QQ did not return voice file info');
      }
      return response.data.file_info;
    } catch {
      this.logger.error('QQ voice upload failed');
      throw new BadGatewayException('QQ 语音上传失败，请稍后重试');
    }
  }
}
