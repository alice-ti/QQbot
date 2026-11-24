import { jest } from '@jest/globals';
import { of } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { TtsVoiceCatalogService } from './tts-voice-catalog.service.js';

describe('TtsVoiceCatalogService', () => {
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
});
