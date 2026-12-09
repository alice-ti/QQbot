import type { INestApplication } from '@nestjs/common';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import { TtsModule } from '../../../src/modules/tts/tts.module.js';

describe('MiniMax TTS (e2e)', () => {
  let app: INestApplication;
  let providerResponse: unknown;
  let transportError: Error | undefined;
  let calls: number;
  let providerAuthorization: string[];
  const audio = Buffer.from('49443304000000000000', 'hex');

  async function createApp(
    apiKey = 'test-minimax-key',
  ): Promise<INestApplication> {
    const module = await Test.createTestingModule({ imports: [TtsModule] })
      .overrideProvider(ConfigService)
      .useValue({
        get: (key: string) =>
          ({
            'tts.apiKey': apiKey,
            'tts.baseUrl': 'https://api.minimax.cn',
            'tts.model': 'speech-2.8-turbo',
            'tts.voiceId': 'female-shaonv',
            'tts.timeoutMs': 30_000,
            'tts.httpRateLimitMax': 2,
            'tts.httpRateLimitWindowMs': 60_000,
          })[key],
      })
      .overrideProvider(HttpService)
      .useValue({
        post: (
          _url: string,
          _body: unknown,
          options: { headers: { Authorization: string } },
        ) => {
          calls += 1;
          providerAuthorization.push(options.headers.Authorization);
          return transportError
            ? throwError(() => transportError)
            : of({ data: providerResponse });
        },
      })
      .compile();
    const application = module.createNestApplication({ logger: false });
    application.setGlobalPrefix('api');
    await application.init();
    return application;
  }

  beforeEach(async () => {
    calls = 0;
    providerAuthorization = [];
    transportError = undefined;
    providerResponse = {
      base_resp: { status_code: 0 },
      data: { status: 2, audio: audio.toString('hex') },
    };
    app = await createApp();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('synthesizes without client credentials using the configured MiniMax key', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send({ text: '你好' })
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
        res.on('error', callback);
      })
      .expect(200)
      .expect('Content-Type', /audio\/mpeg/)
      .expect('Content-Disposition', 'attachment; filename="speech.mp3"');
    expect(response.body).toEqual(audio);
    expect(calls).toBe(1);
    expect(providerAuthorization).toEqual(['Bearer test-minimax-key']);
  });

  it.each([
    {},
    { text: '' },
    { text: '  ' },
    { text: 42 },
    { text: 'a'.repeat(10000) },
  ])('rejects invalid input without calling MiniMax', async (body) => {
    await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send(body)
      .expect(400);
    expect(calls).toBe(0);
  });

  it('does not turn an HTTP 200 provider business error into successful audio', async () => {
    providerResponse = {
      base_resp: { status_code: 1004, status_msg: 'invalid credentials' },
    };
    await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send({ text: '你好' })
      .expect(502);
  });

  it('returns a gateway error for provider timeouts without exposing credentials', async () => {
    transportError = new Error('Authorization: Bearer sensitive-test-value');
    const response = await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send({ text: '你好' })
      .expect(502);
    expect(JSON.stringify(response.body)).not.toContain('sensitive-test-value');
  });

  it('returns unavailable without calling MiniMax when its API key is missing', async () => {
    await app.close();
    app = await createApp('');
    await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send({ text: '你好' })
      .expect(503);
    expect(calls).toBe(0);
    await request(app.getHttpServer())
      .get('/api/tts/test')
      .expect(200)
      .expect('Hello TTS !');
  });

  it('shares a quota across caller addresses and resets it after the window', async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    for (let index = 0; index < 2; index++) {
      await request(app.getHttpServer())
        .post('/api/tts/synthesize')
        .set('X-Forwarded-For', `192.0.2.${index + 1}`)
        .send({ text: '你好' })
        .expect(200);
    }
    const response = await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .set('X-Forwarded-For', '192.0.2.200')
      .send({ text: '你好' })
      .expect(429);
    expect(response.headers['retry-after']).toBe('60');
    expect(calls).toBe(2);
    now += 60_000;
    await request(app.getHttpServer())
      .post('/api/tts/synthesize')
      .send({ text: '你好' })
      .expect(200);
    expect(calls).toBe(3);
  });
});
