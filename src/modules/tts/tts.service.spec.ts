import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { of, throwError } from 'rxjs';
import { TtsService } from './tts.service.js';

describe('TtsService', () => {
  let response: unknown;
  let transportError: Error | undefined;
  const post = jest.fn(() =>
    transportError ? throwError(() => transportError) : of({ data: response }),
  );

  const createService = (key = 'test-minimax-key') =>
    new TtsService(
      new ConfigService({
        'tts.apiKey': key,
        'tts.baseUrl': 'https://api.minimax.cn/',
        'tts.model': 'speech-2.8-turbo',
        'tts.voiceId': 'female-shaonv',
        'tts.timeoutMs': 30000,
      }),
      { post } as never,
    );

  beforeEach(() => {
    post.mockClear();
    transportError = undefined;
    response = {
      base_resp: { status_code: 0 },
      data: { status: 2, audio: 'https://audio.example.com/speech.mp3' },
    };
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('requests a non-streaming MP3 URL with configured credentials and voice', async () => {
    await expect(createService().createAudioUrl('  你好  ')).resolves.toBe(
      'https://audio.example.com/speech.mp3',
    );
    expect(post).toHaveBeenCalledWith(
      'https://api.minimax.cn/v1/t2a_v2',
      expect.objectContaining({
        model: 'speech-2.8-turbo',
        text: '你好',
        stream: false,
        output_format: 'url',
        voice_setting: expect.objectContaining({ voice_id: 'female-shaonv' }),
        audio_setting: expect.objectContaining({ format: 'mp3', channel: 1 }),
      }),
      expect.objectContaining({
        timeout: 30000,
        headers: { Authorization: 'Bearer test-minimax-key' },
      }),
    );
  });

  it('uses a resolved voice ID for a single synthesis request', async () => {
    await expect(
      createService().createAudioUrl(
        'hello',
        'Chinese (Mandarin)_Humorous_Elder',
      ),
    ).resolves.toBe('https://audio.example.com/speech.mp3');
    expect(post).toHaveBeenCalledWith(
      'https://api.minimax.cn/v1/t2a_v2',
      expect.objectContaining({
        voice_setting: expect.objectContaining({
          voice_id: 'Chinese (Mandarin)_Humorous_Elder',
        }),
      }),
      expect.anything(),
    );
  });

  it('decodes hex MP3 data for the download endpoint', async () => {
    response = {
      base_resp: { status_code: 0 },
      data: { status: 2, audio: '494433' },
    };
    await expect(createService().textToSpeech('hello')).resolves.toEqual(
      Buffer.from('ID3'),
    );
    expect(post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ output_format: 'hex' }),
      expect.any(Object),
    );
  });

  it('starts without a key but rejects synthesis without making a network request', async () => {
    const service = createService('');
    expect(post).not.toHaveBeenCalled();
    await expect(service.createAudioUrl('hello')).rejects.toMatchObject({
      status: 503,
    });
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'a'.repeat(10000)])(
    'rejects invalid input before calling MiniMax',
    async (text) => {
      await expect(createService().createAudioUrl(text)).rejects.toMatchObject({
        status: 400,
      });
      expect(post).not.toHaveBeenCalled();
    },
  );

  it.each([
    {},
    { base_resp: { status_code: 1004 }, data: { status: 2, audio: 'ignored' } },
    { base_resp: { status_code: 0 }, data: { status: 1, audio: 'ignored' } },
    { base_resp: { status_code: 0 }, data: { status: 2, audio: '' } },
  ])('rejects failed or incomplete provider responses: %j', async (result) => {
    response = result;
    await expect(createService().createAudioUrl('hello')).rejects.toMatchObject(
      { status: 502 },
    );
  });

  it.each([
    'not-a-url',
    'http://audio.example.com/a.mp3',
    'https://user:password@audio.example.com/a.mp3',
  ])('rejects unusable provider audio URLs: %s', async (audio) => {
    response = { base_resp: { status_code: 0 }, data: { status: 2, audio } };
    await expect(createService().createAudioUrl('hello')).rejects.toMatchObject(
      { status: 502 },
    );
  });

  it.each(['abc', 'not-hex', '00gg'])(
    'rejects invalid hex instead of silently truncating it: %s',
    async (audio) => {
      response = { base_resp: { status_code: 0 }, data: { status: 2, audio } };
      await expect(createService().textToSpeech('hello')).rejects.toMatchObject(
        { status: 502 },
      );
    },
  );

  it('converts transport errors without exposing request credentials', async () => {
    transportError = new Error('Authorization: Bearer sensitive-test-value');
    await expect(createService().createAudioUrl('hello')).rejects.toMatchObject(
      { status: 502 },
    );
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      'MiniMax speech synthesis request failed',
    );
  });
});
