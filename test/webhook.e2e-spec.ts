import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AgentService } from '../src/modules/agent/agent.service.js';
import { JmCommandHandler } from '../src/modules/bot/handlers/jm-command.handler.js';
import { SongCommandHandler } from '../src/modules/bot/handlers/song-command.handler.js';
import { TTSCommandHandler } from '../src/modules/bot/handlers/tts-command.handler.js';
import type { CommandHandler } from '../src/modules/bot/interfaces/command-handler.interface.js';
import { BotEventService } from '../src/modules/bot/services/bot-event.service.js';
import { BotService } from '../src/modules/bot/services/bot.service.js';
import { JmcomicImageService } from '../src/modules/jmcomic/jmcomic-image.service.js';
import { TtsService } from '../src/modules/tts/tts.service.js';
import {
  QQ_TEST_SECRET,
  QQ_TEST_TIMESTAMP,
  QQ_TEST_TOKEN,
  QQ_TEST_VALIDATION_SIGNATURE,
  signWebhookBody,
} from './fixtures/qq-webhook.js';

describe('QQ webhook (e2e)', () => {
  let app: INestApplication;
  let commands: string[];
  let agentMessages: string[];
  let replies: string[];
  let commandWork: Promise<void> | undefined;
  let agentWork: Promise<void> | undefined;
  let commandStarted: (() => void) | undefined;

  const payload = (content = 'hello') => ({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'message-1', group_openid: 'group-1', content },
  });

  beforeEach(async () => {
    commands = [];
    agentMessages = [];
    replies = [];
    commandWork = undefined;
    agentWork = undefined;
    commandStarted = undefined;
    const handler: CommandHandler = {
      handle: async ({ content }) => {
        commands.push(content);
        commandStarted?.();
        await commandWork;
      },
    };
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConfigService)
      .useValue({
        get: (key: string) =>
          ({ QQ_SECRET: QQ_TEST_SECRET, QQ_APPID: 'test-app' })[key],
      })
      .overrideProvider(BotService)
      .useValue({
        sendMessage: async (_group: string, message: { content: string }) => {
          replies.push(message.content);
        },
      })
      .overrideProvider(AgentService)
      .useValue({
        reply: async ({ content }: { content: string }) => {
          agentMessages.push(content);
          await agentWork;
          return 'Agent reply';
        },
      })
      .overrideProvider(JmCommandHandler)
      .useValue(handler)
      .overrideProvider(TTSCommandHandler)
      .useValue(handler)
      .overrideProvider(SongCommandHandler)
      .useValue(handler)
      .overrideProvider(TtsService)
      .useValue({})
      .overrideProvider(JmcomicImageService)
      .useValue({})
      .compile();

    app = module.createNestApplication({ rawBody: true, logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  function signedPost(body: string) {
    return request(app.getHttpServer())
      .post('/api/bot/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature-Ed25519', signWebhookBody(body))
      .set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP)
      .send(body);
  }

  it('answers the official op 13 challenge without signature headers', async () => {
    await request(app.getHttpServer())
      .post('/api/bot/webhook')
      .send({
        op: 13,
        d: { plain_token: QQ_TEST_TOKEN, event_ts: QQ_TEST_TIMESTAMP },
      })
      .expect(200)
      .expect({
        plain_token: QQ_TEST_TOKEN,
        signature: QQ_TEST_VALIDATION_SIGNATURE,
      });
    expect(commands).toEqual([]);
    expect(agentMessages).toEqual([]);
  });

  it.each([
    { op: 13 },
    { op: 13, d: {} },
    { op: 13, d: [] },
    { op: 13, d: { plain_token: '', event_ts: QQ_TEST_TIMESTAMP } },
    { op: 13, d: { plain_token: QQ_TEST_TOKEN, event_ts: 123 } },
  ])('rejects malformed validation payloads: %j', async (body) => {
    await request(app.getHttpServer())
      .post('/api/bot/webhook')
      .send(body)
      .expect(400);
    expect(agentMessages).toEqual([]);
  });

  it('accepts signed JSON with whitespace and returns op 12', async () => {
    const body = JSON.stringify(payload(), null, 2);
    await signedPost(body).expect(200).expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['hello']);
    expect(replies).toEqual(['Agent reply']);
  });

  it.each(['none', 'signature', 'timestamp'])(
    'rejects missing signature headers: %s',
    async (present) => {
      const body = JSON.stringify(payload());
      const call = request(app.getHttpServer())
        .post('/api/bot/webhook')
        .type('json');
      if (present === 'signature')
        call.set('X-Signature-Ed25519', signWebhookBody(body));
      if (present === 'timestamp')
        call.set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP);
      await call.send(body).expect(401);
      expect(agentMessages).toEqual([]);
      expect(commands).toEqual([]);
    },
  );

  it('rejects body tampering without executing any business logic', async () => {
    const body = JSON.stringify(payload());
    await request(app.getHttpServer())
      .post('/api/bot/webhook')
      .type('json')
      .set('X-Signature-Ed25519', signWebhookBody(body))
      .set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP)
      .send(body.replace('hello', '/JM 123456'))
      .expect(401);
    expect(commands).toEqual([]);
    expect(agentMessages).toEqual([]);
  });

  it('does not treat plain_token in a dispatch as an unsigned challenge', async () => {
    await request(app.getHttpServer())
      .post('/api/bot/webhook')
      .send({
        op: 0,
        d: { plain_token: QQ_TEST_TOKEN, event_ts: QQ_TEST_TIMESTAMP },
      })
      .expect(401);
  });

  it.each([
    { op: 0, d: {} },
    { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: {} },
    {
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: '1', group_openid: '1', content: 123 },
    },
    { op: 1, t: 'GROUP_AT_MESSAGE_CREATE', d: {} },
  ])('rejects malformed signed events before ACK: %j', async (body) => {
    await signedPost(JSON.stringify(body)).expect(400);
    expect(agentMessages).toEqual([]);
    expect(commands).toEqual([]);
  });

  it.each(['/JM 123456', '/TTS hello', '/SONG hello'])(
    'ACKs before a slow fixed command completes: %s',
    async (content) => {
      let release: () => void;
      commandWork = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        commandStarted = resolve;
      });
      try {
        await signedPost(JSON.stringify(payload(content)))
          .timeout({ response: 2000, deadline: 4000 })
          .expect(200)
          .expect({ op: 12 });
        await started;
        expect(commands).toEqual([content]);
        expect(agentMessages).toEqual([]);
      } finally {
        release();
      }
    },
  );

  it('ACKs before the Agent replies', async () => {
    let release: () => void;
    agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await signedPost(JSON.stringify(payload()))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      expect(replies).toEqual([]);
    } finally {
      release();
    }
    await app.get(BotEventService).onModuleDestroy();
    expect(replies).toEqual(['Agent reply']);
  });

  it('ACKs repeated events during and after processing without executing them again', async () => {
    let release: () => void;
    commandWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      commandStarted = resolve;
    });
    const body = JSON.stringify(payload('/TTS hello'));
    try {
      await signedPost(body).expect(200).expect({ op: 12 });
      await started;
      await signedPost(body).expect(200).expect({ op: 12 });
      expect(commands).toEqual(['/TTS hello']);
    } finally {
      release();
    }
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(body).expect(200).expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();
    expect(commands).toEqual(['/TTS hello']);
  });

  it('ACKs unsupported event types without dispatching them to the Agent', async () => {
    await signedPost(JSON.stringify({ op: 0, t: 'GROUP_ADD_ROBOT', d: {} }))
      .expect(200)
      .expect({ op: 12 });
    expect(commands).toEqual([]);
    expect(agentMessages).toEqual([]);
  });

  it('releases failed tasks so a later delivery can be processed again', async () => {
    let fail: (error: Error) => void;
    commandWork = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const started = new Promise<void>((resolve) => {
      commandStarted = resolve;
    });
    const body = JSON.stringify(payload('/TTS retry'));
    try {
      await signedPost(body).expect(200).expect({ op: 12 });
      await started;
    } finally {
      fail(new Error('Simulated command failure'));
    }
    await app.get(BotEventService).onModuleDestroy();

    commandWork = undefined;
    await signedPost(body).expect(200).expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();
    expect(commands).toEqual(['/TTS retry', '/TTS retry']);
  });

  it('keeps GET distinct from the POST callback', async () => {
    await request(app.getHttpServer()).get('/api/bot/webhook').expect(404);
    await request(app.getHttpServer())
      .get('/api/bot/test')
      .expect(200)
      .expect('Bot !');
  });
});
