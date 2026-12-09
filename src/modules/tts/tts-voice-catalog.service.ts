import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import type { TtsVoice } from './interfaces/tts-voice.interface.js';

interface MiniMaxVoiceResponse {
  base_resp?: { status_code?: number; status_msg?: string };
  system_voice?: MiniMaxVoiceItem[];
  voice_cloning?: MiniMaxVoiceItem[];
  voice_generation?: MiniMaxVoiceItem[];
}

interface MiniMaxVoiceItem {
  voice_id?: string;
  voice_name?: string;
  description?: string[];
  created_time?: string;
}

@Injectable()
export class TtsVoiceCatalogService {
  private readonly logger = new Logger(TtsVoiceCatalogService.name);
  private readonly apiKey: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private cachedVoices: TtsVoice[] | undefined;
  private cachedAt = 0;

  constructor(
    private readonly httpService: HttpService,
    configService: ConfigService,
  ) {
    const baseUrl = (configService.get<string>('tts.baseUrl') ?? '').replace(
      /\/$/,
      '',
    );
    this.endpoint = `${baseUrl}/v1/get_voice`;
    this.apiKey = configService.get<string>('tts.apiKey')?.trim() ?? '';
    this.timeoutMs = configService.get<number>('tts.timeoutMs') ?? 0;
    this.cacheTtlMs = configService.get<number>('tts.voiceCatalogTtlMs') ?? 0;
  }

  async listVoices(
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<TtsVoice[]> {
    signal?.throwIfAborted();
    if (
      !forceRefresh &&
      this.cachedVoices &&
      Date.now() - this.cachedAt < this.cacheTtlMs
    ) {
      return [...this.cachedVoices];
    }
    if (!this.apiKey) {
      throw new Error('MINIMAX_API_KEY is not configured');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post<MiniMaxVoiceResponse>(
          this.endpoint,
          { voice_type: 'all' },
          {
            ...(signal ? { signal } : {}),
            timeout: this.timeoutMs,
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              'Content-Type': 'application/json',
            },
          },
        ),
      );
      signal?.throwIfAborted();
      const data = response.data;
      if (data?.base_resp?.status_code !== 0) {
        throw new Error(
          data?.base_resp?.status_msg ?? 'MiniMax voice catalog request failed',
        );
      }

      const voices = [
        ...this.normalize(data?.system_voice, 'system'),
        ...this.normalize(data?.voice_cloning, 'voice_cloning'),
        ...this.normalize(data?.voice_generation, 'voice_generation'),
      ];
      signal?.throwIfAborted();
      this.cachedVoices = voices;
      this.cachedAt = Date.now();
      return [...voices];
    } catch (error) {
      signal?.throwIfAborted();
      this.logger.warn(
        `MiniMax voice catalog request failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      throw error;
    }
  }

  async resolveVoice(
    query?: string,
    signal?: AbortSignal,
  ): Promise<TtsVoice | undefined> {
    signal?.throwIfAborted();
    const normalizedQuery = query?.trim();
    if (!normalizedQuery) return undefined;

    const voices = await this.listVoices(false, signal);
    signal?.throwIfAborted();
    const exact = voices.find((voice) =>
      [voice.voiceId, voice.name].some(
        (value) => value?.trim() === normalizedQuery,
      ),
    );
    if (exact) return exact;

    const queryTokens = this.getTokens(normalizedQuery);
    const querySignals = this.getSignals(normalizedQuery);
    if (querySignals.has('male') && querySignals.has('female')) {
      return undefined;
    }
    const requestedGender = querySignals.has('male')
      ? 'male'
      : querySignals.has('female')
        ? 'female'
        : undefined;
    let best: { voice: TtsVoice; score: number } | undefined;
    for (const voice of voices) {
      const searchableText = [voice.voiceId, voice.name, ...voice.descriptions]
        .filter(Boolean)
        .join(' ');
      const searchable = this.getTokens(searchableText);
      let score = 0;
      for (const token of queryTokens) {
        if (searchable.has(token)) score += 1;
      }
      const voiceSignals = this.getSignals(searchableText);
      if (
        requestedGender &&
        voiceSignals.has(requestedGender === 'male' ? 'female' : 'male')
      ) {
        continue;
      }
      for (const signal of querySignals) {
        if (voiceSignals.has(signal)) score += 3;
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { voice, score };
      }
    }
    return best?.voice;
  }

  private normalize(
    items: MiniMaxVoiceItem[] | undefined,
    type: TtsVoice['type'],
  ): TtsVoice[] {
    return (items ?? [])
      .map((item) => ({
        voiceId: item.voice_id?.trim() ?? '',
        ...(item.voice_name?.trim() ? { name: item.voice_name.trim() } : {}),
        descriptions: (item.description ?? [])
          .filter((description): description is string => Boolean(description))
          .map((description) => description.trim())
          .filter(Boolean),
        type,
      }))
      .filter((voice) => voice.voiceId);
  }

  private getTokens(value: string): Set<string> {
    const normalized = value
      .toLowerCase()
      .replace(/[\s、，,。.!！?？_()（）-]+/g, '');
    const tokens = new Set<string>();
    if (normalized.length <= 2) tokens.add(normalized);
    for (let index = 0; index < normalized.length - 1; index += 1) {
      tokens.add(normalized.slice(index, index + 2));
    }
    for (const keyword of [
      '男',
      '男生',
      '男性',
      '老年',
      '老人',
      '大爷',
      '奶奶',
      '女',
      '女生',
      '女性',
      '青年',
      '少女',
    ]) {
      if (normalized.includes(keyword)) tokens.add(keyword);
    }
    return tokens;
  }

  private getSignals(value: string): Set<string> {
    const normalized = value
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
      .toLowerCase();
    const englishWords = new Set(normalized.match(/[a-z]+/g) ?? []);
    const signals = new Set<string>();
    const groups = {
      male: ['男', '男性', '男生', '男声', '大爷', '爷爷', 'male', 'man'],
      female: ['女', '女性', '女生', '女声', '奶奶', 'female', 'woman'],
      elder: ['老', '老年', '老人', '大爷', '爷爷', '花甲', 'elder', 'senior'],
      young: ['青年', '年轻', '少年', '少女', 'young', 'youth'],
    };
    for (const [signal, keywords] of Object.entries(groups)) {
      if (
        keywords.some((keyword) =>
          /^[a-z]+$/.test(keyword)
            ? englishWords.has(keyword)
            : normalized.includes(keyword),
        )
      ) {
        signals.add(signal);
      }
    }
    return signals;
  }
}
