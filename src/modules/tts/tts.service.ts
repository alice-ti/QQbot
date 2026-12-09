import { HttpService } from '@nestjs/axios';
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

interface MiniMaxSpeechResponse {
  base_resp?: { status_code: number };
  data?: { audio?: string; status?: number };
}

@Injectable()
export class TtsService {
  private readonly logger = new Logger(TtsService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voiceId: string;
  private readonly timeoutMs: number;

  constructor(
    configService: ConfigService,
    private readonly httpService: HttpService,
  ) {
    this.apiKey = configService.get<string>('tts.apiKey')?.trim() ?? '';
    this.baseUrl = (configService.get<string>('tts.baseUrl') ?? '').replace(
      /\/$/,
      '',
    );
    this.model = configService.get<string>('tts.model') ?? '';
    this.voiceId = configService.get<string>('tts.voiceId') ?? '';
    this.timeoutMs = configService.get<number>('tts.timeoutMs') ?? 0;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error('tts.timeoutMs must be a positive integer');
    }
    if (!this.baseUrl || !this.model || !this.voiceId) {
      throw new Error('tts.baseUrl, tts.model and tts.voiceId are required');
    }
  }

  async createAudioUrl(
    text: string,
    voiceId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const audio = await this.synthesize(text, 'url', voiceId, signal);
    signal?.throwIfAborted();
    try {
      const url = new URL(audio);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        return url.toString();
      }
    } catch {
      // 不记录带临时签名的音频地址。
    }
    throw new BadGatewayException('MiniMax 返回的音频地址无效');
  }

  async textToSpeech(
    text: string,
    voiceId?: string,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    const audio = await this.synthesize(text, 'hex', voiceId, signal);
    signal?.throwIfAborted();
    if (!/^(?:[0-9a-f]{2})+$/i.test(audio)) {
      throw new BadGatewayException('MiniMax 返回的音频数据无效');
    }
    return Buffer.from(audio, 'hex');
  }

  private async synthesize(
    text: string,
    outputFormat: 'url' | 'hex',
    voiceId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.trim().length >= 10_000
    ) {
      throw new BadRequestException('语音文本长度应为 1 至 9999 个字符');
    }
    if (!this.apiKey) {
      throw new ServiceUnavailableException('尚未配置 MiniMax 语音服务');
    }

    let result: MiniMaxSpeechResponse;
    try {
      const response = await firstValueFrom(
        this.httpService.post<MiniMaxSpeechResponse>(
          this.baseUrl + '/v1/t2a_v2',
          {
            model: this.model,
            text: text.trim(),
            stream: false,
            output_format: outputFormat,
            voice_setting: {
              voice_id: voiceId?.trim() || this.voiceId,
              speed: 1,
              vol: 1,
              pitch: 0,
            },
            audio_setting: {
              sample_rate: 32000,
              bitrate: 128000,
              format: 'mp3',
              channel: 1,
            },
          },
          {
            ...(signal ? { signal } : {}),
            headers: { Authorization: 'Bearer ' + this.apiKey },
            timeout: this.timeoutMs,
            maxContentLength: 20 * 1024 * 1024,
          },
        ),
      );
      signal?.throwIfAborted();
      result = response.data;
    } catch {
      signal?.throwIfAborted();
      // Axios 错误对象可能包含 Authorization 和请求正文，不直接输出。
      this.logger.error('MiniMax speech synthesis request failed');
      throw new BadGatewayException('语音服务暂时不可用，请稍后重试');
    }

    if (
      result?.base_resp?.status_code !== 0 ||
      result.data?.status !== 2 ||
      typeof result.data.audio !== 'string' ||
      !result.data.audio
    ) {
      this.logger.warn(
        'MiniMax speech synthesis failed (code: ' +
          (result?.base_resp?.status_code ?? 'missing') +
          ')',
      );
      throw new BadGatewayException('MiniMax 语音合成失败，请稍后重试');
    }
    return result.data.audio;
  }
}
