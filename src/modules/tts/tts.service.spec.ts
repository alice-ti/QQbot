import { jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable, of, Subject, throwError } from 'rxjs';
import { TtsService } from './tts.service.js';

describe('TtsService', () => {
  let response: unknown;
  let transportError: Error | undefined;
  const post = jest.fn<(...args: unknown[]) => Observable<{ data: unknown }>>(
    () =>
      transportError
        ? throwError(() => transportError)
        : of({ data: response }),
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

  it.each(['url', 'hex'] as const)(
    'forwards cancellation only as HTTP options for %s synthesis',
    async (format) => {
      const controller = new AbortController();
      response = {
        base_resp: { status_code: 0 },
        data: {
          status: 2,
          audio:
            format === 'hex' ? '494433' : 'https://audio.example.com/a.mp3',
        },
      };
      const service = createService();
      if (format === 'url') {
        await service.createAudioUrl(
          'hello',
          'custom-voice',
          controller.signal,
        );
      } else {
        await service.textToSpeech('hello', 'custom-voice', controller.signal);
      }

      expect(post.mock.calls[0][1]).not.toHaveProperty('signal');
      expect(post.mock.calls[0][1]).toEqual(
        expect.objectContaining({
          voice_setting: expect.objectContaining({ voice_id: 'custom-voice' }),
        }),
      );
      expect(post.mock.calls[0][2]).toEqual(
        expect.objectContaining({ signal: controller.signal }),
      );
    },
  );

  it('rejects a pre-cancelled request with its original reason before making an HTTP request', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Task timed out', 'TimeoutError');
    controller.abort(reason);

    await expect(
      createService().createAudioUrl('hello', undefined, controller.signal),
    ).rejects.toBe(reason);
    expect(post).not.toHaveBeenCalled();
  });

  it('lets the native HTTP cancellation reject without converting it to a gateway error', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Conversation stopped', 'AbortError');
    let subscribed = false;
    post.mockImplementationOnce((_url, _body, options) => {
      const { signal } = options as { signal: AbortSignal };
      return new Observable<{ data: unknown }>((subscriber) => {
        subscribed = true;
        const abort = () =>
          subscriber.error(new Error('HTTP request cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        return () => signal.removeEventListener('abort', abort);
      });
    });
    const result = createService().createAudioUrl(
      'hello',
      undefined,
      controller.signal,
    );
    const cancelled = expect(result).rejects.toBe(reason);
    expect(subscribed).toBe(true);
    controller.abort(reason);
    await cancelled;
    expect(Logger.prototype.error).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('discards a provider response that arrives after cancellation', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Conversation stopped', 'AbortError');
    const lateResponse = new Subject<{ data: unknown }>();
    post.mockReturnValueOnce(lateResponse);
    const result = createService().textToSpeech(
      'hello',
      undefined,
      controller.signal,
    );
    const cancelled = expect(result).rejects.toBe(reason);
    controller.abort(reason);
    lateResponse.next({
      data: {
        base_resp: { status_code: 0 },
        data: { status: 2, audio: '494433' },
      },
    });

    await cancelled;
    expect(Logger.prototype.error).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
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
