import {
  BadGatewayException,
  Injectable,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { runWithAbort, throwIfAborted } from '../../../common/cancellation.js';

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

@Injectable()
export class BotService implements OnModuleInit {
  private readonly logger = new Logger(BotService.name);
  private readonly botConfig: {
    appId: string;
    clientSecret: string;
  };
  private accessToken: string;
  private tokenExpireTime: number;
  private readonly apiBaseUrl: string;

  constructor(
    private readonly ttsService: TtsService,
    private readonly configService: ConfigService,
    private readonly httpService: HttpService,
  ) {
    this.botConfig = {
      appId: this.configService.get<string>('qq.appId'),
      clientSecret: this.configService.get<string>('qq.secret'),
    };
    this.apiBaseUrl = (
      this.configService.get<string>('qq.apiBaseUrl') ?? ''
    ).replace(/\/$/, '');
    if (!this.apiBaseUrl) throw new Error('qq.apiBaseUrl is required');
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

  // Ordinary and native stream messages share the same cached credentials.
  async getValidAccessToken(signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    if (this.accessToken && Date.now() < this.tokenExpireTime) {
      return this.accessToken;
    }
    const token = await runWithAbort(() => this.getAccessToken(), signal);
    throwIfAborted(signal);
    return token;
  }

  // 发送消息
  async sendMessage(
    groupOpenid: string,
    content: BaseMessage,
    signal?: AbortSignal,
  ): Promise<QqMessageResponse> {
    return this.postMessage('groups', groupOpenid, content, signal);
  }

  async sendPrivateMessage(
    userOpenid: string,
    content: BaseMessage,
    signal?: AbortSignal,
  ): Promise<QqMessageResponse> {
    return this.postMessage('users', userOpenid, content, signal);
  }

  private async postMessage(
    scope: 'groups' | 'users',
    peerId: string,
    content: BaseMessage,
    signal?: AbortSignal,
  ): Promise<QqMessageResponse> {
    throwIfAborted(signal);
    const accessToken = await this.getValidAccessToken(signal);
    throwIfAborted(signal);

    try {
      const response = await firstValueFrom(
        this.httpService.post<QqMessageResponse>(
          `${this.apiBaseUrl}/v2/${scope}/${encodeURIComponent(peerId)}/messages`,
          content,
          {
            ...(signal ? { signal } : {}),
            timeout: this.configService.get<number>('qq.apiTimeoutMs'),
            headers: {
              Authorization: `QQBot ${accessToken}`,
            },
          },
        ),
      );
      return response.data;
    } catch (error) {
      throwIfAborted(signal);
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
    signal?: AbortSignal,
  ): Promise<void> {
    const audioUrl = await this.ttsService.createAudioUrl(
      message.content,
      voiceId,
      signal,
    );
    throwIfAborted(signal);
    const fileInfo = await this.uploadVoice(groupOpenid, audioUrl, signal);
    throwIfAborted(signal);
    await this.sendMessage(
      groupOpenid,
      {
        msg_type: 7,
        content: message.content,
        msg_id: message.msg_id,
        msg_seq: message.msg_seq ?? 1,
        media: { file_info: fileInfo },
      },
      signal,
    );
  }

  private async uploadVoice(
    groupOpenid: string,
    audioUrl: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      throwIfAborted(signal);
      const accessToken = await this.getValidAccessToken(signal);
      throwIfAborted(signal);
      const response = await firstValueFrom(
        this.httpService.post<{ file_info?: string }>(
          this.apiBaseUrl +
            '/v2/groups/' +
            encodeURIComponent(groupOpenid) +
            '/files',
          { file_type: 3, url: audioUrl, srv_send_msg: false },
          {
            ...(signal ? { signal } : {}),
            headers: { Authorization: 'QQBot ' + accessToken },
            timeout: this.configService.get<number>('qq.uploadTimeoutMs'),
          },
        ),
      );
      if (!response.data?.file_info) {
        throw new Error('QQ did not return voice file info');
      }
      return response.data.file_info;
    } catch {
      throwIfAborted(signal);
      this.logger.error('QQ voice upload failed');
      throw new BadGatewayException('QQ 语音上传失败，请稍后重试');
    }
  }
}
