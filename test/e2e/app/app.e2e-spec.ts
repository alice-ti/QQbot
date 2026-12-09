import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../../src/app.module.js';
import { BotService } from '../../../src/modules/bot/api/bot.service.js';
import { ConfigService } from '@nestjs/config';
import { QQ_TEST_SECRET } from '../../shared/qq-webhook.fixture.js';

describe('AppController (e2e)', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ConfigService)
      .useValue({
        get: (key: string) =>
          ({
            'qq.secret': QQ_TEST_SECRET,
            'qq.appId': 'test-app',
            'qq.groupFollowUpMs': 300_000,
            'qq.maxActiveMembers': 1_000,
            'qq.apiTimeoutMs': 15_000,
            'qq.uploadTimeoutMs': 30_000,
            'deepseek.baseUrl': 'https://api.deepseek.com',
            'deepseek.model': 'deepseek-v4-pro',
            'deepseek.timeoutMs': 30_000,
            'tts.baseUrl': 'https://api.minimax.cn',
            'tts.model': 'speech-2.8-turbo',
            'tts.voiceId': 'female-shaonv',
            'tts.timeoutMs': 30_000,
            'search.enabled': false,
            'search.provider': 'tavily',
            'search.fallbackProvider': 'deepseek',
            'search.tavily.baseUrl': 'https://api.tavily.com',
            'search.tavily.timeoutMs': 8_000,
            'search.deepseek.baseUrl': 'https://api.deepseek.com',
            'search.deepseek.timeoutMs': 8_000,
          })[key],
      })
      .overrideProvider(BotService)
      .useValue({})
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });
});
