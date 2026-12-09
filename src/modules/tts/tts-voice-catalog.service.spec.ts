import { jest } from '@jest/globals';
import { of, Subject } from 'rxjs';
import type { Observable } from 'rxjs';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TtsVoiceCatalogService } from './tts-voice-catalog.service.js';

describe('TtsVoiceCatalogService', () => {
  afterEach(() => jest.restoreAllMocks());

  const createService = (systemVoice: Record<string, unknown>[]) => {
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          base_resp: { status_code: 0 },
          system_voice: systemVoice,
        },
      }),
    );
    return new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );
  };

  it('loads the current account voice catalog and resolves natural descriptions', async () => {
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          base_resp: { status_code: 0 },
          system_voice: [
            {
              voice_id: 'Chinese (Mandarin)_Humorous_Elder',
              voice_name: '搞笑大爷',
              description: ['一位幽默的老年男性普通话声音'],
            },
          ],
        },
      }),
    );
    const service = new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );

    await expect(service.resolveVoice('男生老年音色')).resolves.toEqual({
      voiceId: 'Chinese (Mandarin)_Humorous_Elder',
      name: '搞笑大爷',
      descriptions: ['一位幽默的老年男性普通话声音'],
      type: 'system',
    });
    expect(post).toHaveBeenCalledWith(
      'https://api.minimax.cn/v1/get_voice',
      { voice_type: 'all' },
      expect.objectContaining({ timeout: 5_000 }),
    );
  });

  it('uses the cache for repeated lookups', async () => {
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          base_resp: { status_code: 0 },
          system_voice: [{ voice_id: 'voice-1', voice_name: '测试音色' }],
        },
      }),
    );
    const service = new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );

    await service.listVoices();
    await service.listVoices();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('forwards a lookup signal as HTTP options and preserves the cancellation reason', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Lookup timed out', 'TimeoutError');
    const post = jest.fn<(...args: unknown[]) => Observable<unknown>>(() => {
      controller.abort(reason);
      return of({
        data: {
          base_resp: { status_code: 0 },
          system_voice: [{ voice_id: 'late-voice', voice_name: 'Late Voice' }],
        },
      });
    });
    const service = new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );
    const warning = jest.spyOn(Logger.prototype, 'warn');

    await expect(
      service.resolveVoice('Late Voice', controller.signal),
    ).rejects.toBe(reason);
    expect(post.mock.calls[0][1]).not.toHaveProperty('signal');
    expect(post.mock.calls[0][2]).toEqual(
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(warning).not.toHaveBeenCalled();
  });

  it('does not start or return a cached lookup after cancellation', async () => {
    const post = jest.fn().mockReturnValue(
      of({
        data: {
          base_resp: { status_code: 0 },
          system_voice: [{ voice_id: 'voice-1', voice_name: 'Voice One' }],
        },
      }),
    );
    const service = new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );
    const controller = new AbortController();
    const reason = new DOMException('Conversation stopped', 'AbortError');
    controller.abort(reason);
    await expect(service.listVoices(false, controller.signal)).rejects.toBe(
      reason,
    );
    expect(post).not.toHaveBeenCalled();
    await service.listVoices();
    await expect(
      service.resolveVoice('Voice One', controller.signal),
    ).rejects.toBe(reason);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not cache a response that arrives after cancellation', async () => {
    const lateResponse = new Subject<{ data: unknown }>();
    const post = jest
      .fn()
      .mockReturnValueOnce(lateResponse)
      .mockReturnValueOnce(
        of({
          data: {
            base_resp: { status_code: 0 },
            system_voice: [{ voice_id: 'fresh-voice' }],
          },
        }),
      );
    const service = new TtsVoiceCatalogService(
      { post } as never,
      new ConfigService({
        tts: {
          apiKey: 'test-key',
          baseUrl: 'https://api.minimax.cn',
          timeoutMs: 5_000,
          voiceCatalogTtlMs: 60_000,
        },
      }),
    );
    const controller = new AbortController();
    const reason = new DOMException('Conversation stopped', 'AbortError');
    const result = service.listVoices(false, controller.signal);
    const cancelled = expect(result).rejects.toBe(reason);
    controller.abort(reason);
    lateResponse.next({
      data: {
        base_resp: { status_code: 0 },
        system_voice: [{ voice_id: 'late-voice' }],
      },
    });
    await cancelled;

    await expect(service.listVoices()).resolves.toEqual([
      { voiceId: 'fresh-voice', descriptions: [], type: 'system' },
    ]);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each(
    [false, true].flatMap((reverse) =>
      [
        ['male', 'male-voice'],
        ['female', 'female-voice'],
        ['man', 'male-voice'],
        ['woman', 'female-voice'],
        ['男声', 'male-voice'],
        ['女声', 'female-voice'],
      ].map(([query, expected]) => ({ reverse, query, expected })),
    ),
  )(
    'matches $query without confusing gender labels (reversed=$reverse)',
    async ({ reverse, query, expected }) => {
      const voices = [
        { voice_id: 'female-voice', voice_name: 'Female Voice' },
        { voice_id: 'male-voice', voice_name: 'Male Voice' },
      ];
      const service = createService(reverse ? voices.reverse() : voices);

      await expect(service.resolveVoice(query)).resolves.toMatchObject({
        voiceId: expected,
      });
    },
  );

  it.each([
    ['femaleVoice02', 'maleVoice01'],
    ['female_voice_02', 'male_voice_01'],
    ['female2voice', 'male1voice'],
    ['FEMALEVoice02', 'MALEVoice01'],
  ])('recognizes gender words in IDs %s and %s', async (femaleId, maleId) => {
    const service = createService([
      { voice_id: femaleId },
      { voice_id: maleId },
    ]);

    await expect(service.resolveVoice('male')).resolves.toMatchObject({
      voiceId: maleId,
    });
    await expect(service.resolveVoice('female')).resolves.toMatchObject({
      voiceId: femaleId,
    });
  });

  it('does not return an opposite or ambiguous gender voice', async () => {
    const onlyFemale = createService([
      { voice_id: 'female-voice', voice_name: 'Female Voice' },
    ]);
    await expect(
      onlyFemale.resolveVoice('male voice'),
    ).resolves.toBeUndefined();

    const ambiguous = createService([
      {
        voice_id: 'mixed-voice',
        voice_name: 'Mixed voice',
        description: ['male and female voice blend'],
      },
    ]);
    await expect(ambiguous.resolveVoice('female')).resolves.toBeUndefined();
  });

  it.each(['male female', 'male 女声'])(
    'does not guess a gender when the request conflicts: %s',
    async (query) => {
      const service = createService([
        { voice_id: 'female-voice', voice_name: 'Female Voice' },
        { voice_id: 'male-voice', voice_name: 'Male Voice' },
      ]);
      await expect(service.resolveVoice(query)).resolves.toBeUndefined();
    },
  );

  it('still checks gender when a description exactly matches the query', async () => {
    const service = createService([
      { voice_id: 'male-voice', description: ['female'] },
    ]);
    await expect(service.resolveVoice('female')).resolves.toBeUndefined();
  });

  it('keeps exact voice IDs higher priority than natural-language filtering', async () => {
    const service = createService([
      { voice_id: 'female-voice', voice_name: '自定义男声' },
      { voice_id: 'male-voice', voice_name: 'Male Voice' },
    ]);

    await expect(service.resolveVoice('female-voice')).resolves.toMatchObject({
      voiceId: 'female-voice',
    });
    await expect(service.resolveVoice('自定义男声')).resolves.toMatchObject({
      voiceId: 'female-voice',
    });
  });

  it('combines age and gender signals when choosing a natural voice', async () => {
    const service = createService([
      {
        voice_id: 'male-young',
        voice_name: '年轻男声',
        description: ['young male voice'],
      },
      {
        voice_id: 'male-elder',
        voice_name: '老年男声',
        description: ['elder male voice'],
      },
    ]);

    await expect(service.resolveVoice('男生老年音色')).resolves.toMatchObject({
      voiceId: 'male-elder',
    });
  });
});
