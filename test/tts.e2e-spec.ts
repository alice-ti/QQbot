import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import { TtsModule } from '../src/modules/tts/tts.module.js';

describe('MiniMax TTS (e2e)', () => {
  let app: INestApplication;
  let providerResponse: unknown;
  let transportError: Error | undefined;
  let calls: number;
  const audio = Buffer.from('49443304000000000000', 'hex');

  beforeEach(async () => {
    calls = 0;
    transportError = undefined;
    providerResponse = {
      base_resp: { status_code: 0 },
      data: { status: 2, audio: audio.toString('hex') },
    };
    const module = await Test.createTestingModule({ imports: [TtsModule] })
      .overrideProvider(ConfigService)
      .useValue({
        get: (key: string) =>
          ({
            'tts.apiKey': 'test-minimax-key',
            'tts.baseUrl': 'https://api.minimax.cn',
            'tts.model': 'speech-2.8-turbo',
            'tts.voiceId': 'female-shaonv',
            'tts.timeoutMs': 30_000,
          })[key],
      })
      .overrideProvider(HttpService)
      .useValue({
        post: () => {
          calls += 1;
          return transportError
            ? throwError(() => transportError)
            : of({ data: providerResponse });
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('keeps the synthesis URL and returns correctly labeled MP3 bytes', async () => {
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
});
