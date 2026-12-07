import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AgentService } from '../src/modules/agent/agent.service.js';
import type { AgentRequest } from '../src/modules/agent/agent.service.js';
import type { BaseMessage } from '../src/modules/bot/dto/bot.message.dto.js';
import { TTSCommandHandler } from '../src/modules/bot/handlers/tts-command.handler.js';
import type { CommandHandler } from '../src/modules/bot/interfaces/command-handler.interface.js';
import { BotEventService } from '../src/modules/bot/services/bot-event.service.js';
import { BotService } from '../src/modules/bot/services/bot.service.js';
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
  let groupReplyBodies: BaseMessage[];
  let privateReplies: {
    userOpenid: string;
    content?: string;
    markdown?: { content: string };
    msg_type: number;
    msg_id: string;
    msg_seq?: number;
  }[];
  let agentRequests: AgentRequest[];
  let commandWork: Promise<void> | undefined;
  let agentWork: Promise<void> | undefined;
  let commandStarted: (() => void) | undefined;
  let agentStarted: ((request: AgentRequest) => void) | undefined;
  let requestSpeech: boolean;
  let speechCount: number;
  let failReplySequence: number | undefined;
  let agentReply: string;
  let voiceSequences: number[];
  let textSequences: number[];

  const payload = (content = 'hello') => ({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'message-1',
      group_openid: 'group-1',
      content,
      author: { member_openid: 'user-1' },
    },
  });

  const groupMessage = (id: string, content: string) => ({
    ...payload(content),
    t: 'GROUP_MESSAGE_CREATE',
    d: { ...payload(content).d, id },
  });

  const privateMessage = (id: string, content: string) => ({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id, content, author: { user_openid: 'user-1' } },
  });

  beforeEach(async () => {
    commands = [];
    agentMessages = [];
    replies = [];
    groupReplyBodies = [];
    privateReplies = [];
    agentRequests = [];
    commandWork = undefined;
    agentWork = undefined;
    commandStarted = undefined;
    agentStarted = undefined;
    requestSpeech = false;
    speechCount = 1;
    failReplySequence = undefined;
    agentReply = 'Agent reply';
    voiceSequences = [];
    textSequences = [];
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
          ({
            'qq.secret': QQ_TEST_SECRET,
            'qq.appId': 'test-app',
            'qq.groupFollowUpMs': 120_000,
            'qq.maxActiveMembers': 1_000,
            'qq.apiTimeoutMs': 15_000,
            'qq.uploadTimeoutMs': 30_000,
            'deepseek.baseUrl': 'https://api.deepseek.com',
            'deepseek.model': 'deepseek-flash',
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
      .useValue({
        getGroupMessageContent: async (
          _groupOpenid: string,
          messageId: string,
        ) => (messageId === 'history-1' ? 'historical message' : undefined),
        sendMessage: async (_group: string, message: BaseMessage) => {
          if (
            failReplySequence !== undefined &&
            message.msg_seq === failReplySequence
          ) {
            failReplySequence = undefined;
            throw new Error('QQ unavailable');
          }
          replies.push(message.markdown?.content ?? message.content ?? '');
          groupReplyBodies.push(message);
          textSequences.push(message.msg_seq);
        },
        sendTTSMessage: async (
          _group: string,
          message: { msg_seq: number },
        ) => {
          voiceSequences.push(message.msg_seq);
        },
        sendPrivateMessage: async (
          userOpenid: string,
          message: {
            content?: string;
            markdown?: { content: string };
            msg_type: number;
            msg_id: string;
          },
        ) => {
          privateReplies.push({ userOpenid, ...message });
        },
      })
      .overrideProvider(AgentService)
      .useValue({
        clearSession: () => undefined,
        reply: async (agentRequest: AgentRequest) => {
          agentRequests.push(agentRequest);
          agentMessages.push(agentRequest.content);
          agentStarted?.(agentRequest);
          await agentWork;
          if (requestSpeech) {
            for (let index = 0; index < speechCount; index += 1) {
              await agentRequest.sendTts?.('hello');
            }
          }
          return agentReply;
        },
      })
      .overrideProvider(TTSCommandHandler)
      .useValue(handler)
      .overrideProvider(TtsService)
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
      .send(body.replace('hello', '/TTS tampered'))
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

  it('/TTS keeps ACK fast while the fixed command is running', async () => {
    const content = '/TTS hello';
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
  });

  it.each(['/TTSX hello', '/SONG hello'])(
    'passes unrecognized commands to the Agent: %s',
    async (content) => {
      await signedPost(JSON.stringify(payload(content))).expect(200);
      await app.get(BotEventService).onModuleDestroy();

      expect(commands).toEqual([]);
      expect(agentMessages).toEqual([content]);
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

  it('uses distinct reply sequences for Agent voice and final text', async () => {
    requestSpeech = true;
    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(voiceSequences).toEqual([1]);
    expect(textSequences).toEqual([2]);
  });

  it('splits long group replies into ordered QQ-safe messages', async () => {
    agentReply = `${'a'.repeat(999)}\n${'b'.repeat(999)}\nend`;

    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(replies).toEqual([
      `${'a'.repeat(999)}\n`,
      `${'b'.repeat(999)}\n`,
      'end',
    ]);
    expect(textSequences).toEqual([1, 2, 3]);
    expect(groupReplyBodies.every((body) => body.msg_type === 0)).toBe(true);
  });

  it('pages overflowing group replies without sharing them across members', async () => {
    agentReply = 'x'.repeat(5_001);
    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(replies).toEqual([
      ...Array<string>(4).fill('x'.repeat(1_000)),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);
    expect(textSequences).toEqual([1, 2, 3, 4, 5]);

    const other = payload('/MORE');
    other.d.id = 'other-more';
    other.d.author.member_openid = 'user-2';
    await signedPost(JSON.stringify(other)).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(replies.at(-1)).toBe('当前没有待发送的剩余内容。');

    await signedPost(JSON.stringify(groupMessage('more-1', '/MORE'))).expect(
      200,
    );
    await app.get(BotEventService).onModuleDestroy();
    expect(replies.slice(-2)).toEqual(['x'.repeat(1_000), 'x']);
    expect(
      groupReplyBodies.slice(-2).map((body) => [body.msg_id, body.msg_seq]),
    ).toEqual([
      ['more-1', 1],
      ['more-1', 2],
    ]);
    expect(agentMessages).toEqual(['hello']);
  });

  it('counts voice replies against the same group reply quota', async () => {
    requestSpeech = true;
    speechCount = 3;
    agentReply = 'x'.repeat(2_501);
    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(voiceSequences).toEqual([1, 2, 3]);
    expect(textSequences).toEqual([4, 5]);
    expect(replies).toEqual([
      'x'.repeat(1_000),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);

    await signedPost(
      JSON.stringify(groupMessage('more-voice', '/MORE')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(replies.slice(-2)).toEqual(['x'.repeat(1_000), 'x'.repeat(501)]);
    expect(agentMessages).toHaveLength(1);
  });

  it('keeps failed fragments for /MORE and does not rerun the Agent on redelivery', async () => {
    agentReply = 'x'.repeat(2_300);
    failReplySequence = 2;
    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(replies).toEqual(['x'.repeat(1_000)]);

    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toHaveLength(1);
    expect(replies).toHaveLength(1);

    await signedPost(
      JSON.stringify(groupMessage('retry-more', '/MORE')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(replies.join('')).toBe(agentReply);
    expect(textSequences).toEqual([1, 1, 2]);
  });

  it('clears pending reply fragments when the conversation is reset', async () => {
    agentReply = 'x'.repeat(5_001);
    await signedPost(JSON.stringify(payload())).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(JSON.stringify(groupMessage('clear', '/CLEAR'))).expect(
      200,
    );
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(
      JSON.stringify(groupMessage('more-cleared', '/MORE')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(replies.at(-1)).toBe('当前没有待发送的剩余内容。');
    expect(agentMessages).toHaveLength(1);
  });

  it.each(['/api/ollama/models', '/api/comic/download/123456'])(
    'does not expose removed feature routes: %s',
    async (path) => {
      await request(app.getHttpServer()).get(path).expect(404);
    },
  );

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

  it('accepts private chat and replies to its user with the original message ID', async () => {
    await signedPost(JSON.stringify(privateMessage('private-1', 'hello')))
      .expect(200)
      .expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();

    expect(agentRequests).toEqual([
      {
        scope: 'user',
        content: 'hello',
        userOpenid: 'user-1',
        messageId: 'private-1',
      },
    ]);
    expect(privateReplies).toEqual([
      {
        userOpenid: 'user-1',
        markdown: { content: 'Agent reply' },
        msg_id: 'private-1',
        msg_seq: 1,
        msg_type: 2,
      },
    ]);
    expect(replies).toEqual([]);
  });

  it('splits long private replies into safe chunks', async () => {
    agentReply = 'x'.repeat(1_001);

    await signedPost(JSON.stringify(privateMessage('private-long', 'hello')))
      .expect(200)
      .expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();

    expect(privateReplies.map((reply) => reply.content)).toEqual([
      'x'.repeat(1_000),
      'x',
    ]);
    expect(privateReplies.map((reply) => reply.msg_seq)).toEqual([1, 2]);
    expect(
      privateReplies.every((reply) => reply.msg_id === 'private-long'),
    ).toBe(true);
  });

  it('uses four private reply slots and continues under the new incoming message ID', async () => {
    agentReply = 'x'.repeat(4_501);
    await signedPost(
      JSON.stringify(privateMessage('private-pages', 'hello')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(privateReplies.map((reply) => reply.content)).toEqual([
      ...Array<string>(3).fill('x'.repeat(1_000)),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);
    expect(privateReplies.map((reply) => reply.msg_seq)).toEqual([1, 2, 3, 4]);

    await signedPost(
      JSON.stringify(privateMessage('private-more', '/MORE')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(privateReplies.slice(-2).map((reply) => reply.content)).toEqual([
      'x'.repeat(1_000),
      'x'.repeat(501),
    ]);
    expect(privateReplies.slice(-2).map((reply) => reply.msg_id)).toEqual([
      'private-more',
      'private-more',
    ]);
    expect(agentMessages).toHaveLength(1);
  });

  it('forwards private image attachments even when the caption is empty', async () => {
    const imageMessage = privateMessage('private-image-1', '');
    imageMessage.d.attachments = [
      {
        content_type: 'image/png',
        url: 'https://cdn.example.com/image.png',
      },
    ];

    await signedPost(JSON.stringify(imageMessage))
      .expect(200)
      .expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();

    expect(agentRequests).toEqual([
      {
        scope: 'user',
        content: '',
        userOpenid: 'user-1',
        messageId: 'private-image-1',
        images: [
          {
            contentType: 'image/png',
            url: 'https://cdn.example.com/image.png',
          },
        ],
      },
    ]);
  });

  it.each([
    {},
    { id: '1', content: 'hello' },
    { id: '1', content: 'hello', author: {} },
    { id: '1', content: 'hello', author: { user_openid: '' } },
    { id: '1', content: 123, author: { user_openid: 'user-1' } },
  ])('rejects malformed private messages before ACK: %j', async (data) => {
    await signedPost(
      JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: data }),
    ).expect(400);
    expect(agentMessages).toEqual([]);
  });

  it('only accepts ordinary messages after that member mentions the bot', async () => {
    await signedPost(
      JSON.stringify(groupMessage('before', 'before wake-up')),
    ).expect(200);
    await signedPost(JSON.stringify(payload('hello'))).expect(200);
    await signedPost(
      JSON.stringify(groupMessage('follow-up', 'tell me more')),
    ).expect(200);
    const otherMember = groupMessage('other-member', 'unrelated');
    otherMember.d.author.member_openid = 'user-2';
    await signedPost(JSON.stringify(otherMember)).expect(200);
    const otherGroup = groupMessage('other-group', 'unrelated');
    otherGroup.d.group_openid = 'group-2';
    await signedPost(JSON.stringify(otherGroup)).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual(['hello', 'tell me more']);
    expect(replies).toHaveLength(2);
    expect(agentRequests.every((item) => item.scope === 'group-member')).toBe(
      true,
    );
  });

  it('recognizes a self mention in full-message mode and removes only that mention', async () => {
    const wakeUp = {
      ...groupMessage('full-mention', '<@bot-openid> hello <@friend-openid>'),
      d: {
        ...groupMessage('full-mention', '<@bot-openid> hello <@friend-openid>')
          .d,
        mentions: [
          { member_openid: 'bot-openid', is_you: true },
          { member_openid: 'friend-openid', is_you: false },
        ],
      },
    };
    await signedPost(JSON.stringify(wakeUp)).expect(200);
    await signedPost(
      JSON.stringify(groupMessage('follow-up', 'continue')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['hello <@friend-openid>', 'continue']);
  });

  it('includes the referenced group message when an @ message quotes history', async () => {
    const quoted = {
      ...payload('tell me about that'),
      d: {
        ...payload('tell me about that').d,
        message_reference: { message_id: 'history-1' },
      },
    };

    await signedPost(JSON.stringify(quoted)).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual([
      '[引用的历史消息]\nhistorical message\n[当前消息]\ntell me about that',
    ]);
  });

  it('processes a quoted message even when the current @ message has no text', async () => {
    const quoted = {
      ...payload(''),
      d: {
        ...payload('').d,
        message_reference: { message_id: 'history-1' },
      },
    };

    await signedPost(JSON.stringify(quoted)).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual([
      '[引用的历史消息]\nhistorical message\n[当前消息]\n',
    ]);
  });

  it('ignores bot messages, empty messages, and follow-ups mentioning other people', async () => {
    await signedPost(JSON.stringify(payload())).expect(200);
    const ignored = [
      groupMessage('empty', '   '),
      groupMessage('other-mention', '<@friend-openid> hello'),
      {
        ...groupMessage('metadata-mention', 'hello'),
        d: {
          ...groupMessage('metadata-mention', 'hello').d,
          mentions: [{ member_openid: 'friend-openid', is_you: false }],
        },
      },
      {
        ...groupMessage('bot', 'hello'),
        d: {
          ...groupMessage('bot', 'hello').d,
          author: { member_openid: 'user-1', bot: true },
        },
      },
      privateMessage('empty-private', ' '),
    ];
    for (const body of ignored)
      await signedPost(JSON.stringify(body)).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['hello']);
  });

  it('deduplicates the same group message across @ and full-message events', async () => {
    await signedPost(JSON.stringify(payload())).expect(200);
    await signedPost(JSON.stringify(groupMessage('message-1', 'hello'))).expect(
      200,
    );
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(JSON.stringify(groupMessage('message-1', 'hello'))).expect(
      200,
    );
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['hello']);
  });

  it('deduplicates private deliveries without colliding with a group message ID', async () => {
    await signedPost(JSON.stringify(payload('group'))).expect(200);
    const body = JSON.stringify(privateMessage('message-1', 'private'));
    await signedPost(body).expect(200);
    await signedPost(body).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(body).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['group', 'private']);
    expect(replies).toHaveLength(1);
    expect(privateReplies).toHaveLength(1);
  });

  it('serializes follow-ups without blocking ACKs or unrelated conversations', async () => {
    let release: () => void;
    agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      agentStarted = () => resolve();
    });
    try {
      await signedPost(JSON.stringify(payload('first'))).expect(200);
      await firstStarted;
      await signedPost(JSON.stringify(groupMessage('second', 'second')))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      expect(agentMessages).toEqual(['first']);

      agentWork = undefined;
      const privateStarted = new Promise<void>((resolve) => {
        agentStarted = () => resolve();
      });
      await signedPost(
        JSON.stringify(privateMessage('private-1', 'private')),
      ).expect(200);
      await privateStarted;
      expect(agentMessages).toEqual(['first', 'private']);
    } finally {
      release();
    }
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['first', 'private', 'second']);
    expect(privateReplies).toHaveLength(1);
    expect(replies).toHaveLength(2);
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
