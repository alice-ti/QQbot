import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { throwIfAborted } from '../../../common/cancellation.js';
import { BotService } from './bot.service.js';
import { QqStreamSession } from './qq-stream-session.js';
import type {
  QqNativeStreamSession,
  QqStreamFrame,
} from './qq-stream-session.js';

@Injectable()
export class QqStreamService {
  private readonly logger = new Logger(QqStreamService.name);
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(
    private readonly http: HttpService,
    private readonly bot: BotService,
    config: ConfigService,
  ) {
    this.timeoutMs = config.get<number>('qq.apiTimeoutMs') ?? 15_000;
    this.baseUrl = (config.get<string>('qq.apiBaseUrl') ?? '').replace(
      /\/$/,
      '',
    );
    if (!this.baseUrl) throw new Error('qq.apiBaseUrl is required');
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('qq.apiTimeoutMs must be a positive integer');
    }
  }

  open(
    userOpenid: string,
    messageId: string,
    sequence: number,
    signal?: AbortSignal,
  ): QqNativeStreamSession {
    throwIfAborted(signal);
    if (
      !userOpenid ||
      !messageId ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      throw new Error(
        'A QQ stream requires a user, message and positive sequence',
      );
    }
    return new QqStreamSession(
      messageId,
      sequence,
      (frame) => this.send(userOpenid, frame, signal),
      () => this.logger.warn('QQ stream update failed'),
      signal,
    );
  }

  private async send(
    userOpenid: string,
    frame: QqStreamFrame,
    signal?: AbortSignal,
  ): Promise<{ id?: string }> {
    throwIfAborted(signal);
    const token = await this.bot.getValidAccessToken(signal);
    throwIfAborted(signal);
    const response = await firstValueFrom(
      this.http.post<{ id?: string }>(
        `${this.baseUrl}/v2/users/${encodeURIComponent(userOpenid)}/stream_messages`,
        frame,
        {
          timeout: this.timeoutMs,
          ...(signal ? { signal } : {}),
          headers: { Authorization: `QQBot ${token}` },
        },
      ),
    );
    throwIfAborted(signal);
    return response.data ?? {};
  }
}
