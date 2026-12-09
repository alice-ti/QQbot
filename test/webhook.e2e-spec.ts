import type { INestApplication } from '@nestjs/common';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { AgentService } from '../src/modules/agent/agent.service.js';
import { AgentToolRegistryService } from '../src/modules/agent/agent-tool-registry.service.js';
import type { AgentRequest } from '../src/modules/agent/agent.service.js';
import type { BaseMessage } from '../src/modules/bot/dto/bot.message.dto.js';
import { TTSCommandHandler } from '../src/modules/bot/handlers/tts-command.handler.js';
import type { CommandHandler } from '../src/modules/bot/interfaces/command-handler.interface.js';
import { BotEventService } from '../src/modules/bot/services/bot-event.service.js';
import { BotService } from '../src/modules/bot/services/bot.service.js';
import { TtsService } from '../src/modules/tts/tts.service.js';
import { GroupHistoryService } from '../src/modules/history/group-history.service.js';
import {
  QQ_TEST_SECRET,
  QQ_TEST_TIMESTAMP,
  QQ_TEST_TOKEN,
  QQ_TEST_VALIDATION_SIGNATURE,
  signWebhookBody,
} from './fixtures/qq-webhook.js';

describe('QQ webhook (e2e)', () => {
  let app: INestApplication;
  let historyDirectory: string;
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
  let clearWork: Promise<void> | undefined;
  let clearStarted: (() => void) | undefined;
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
    historyDirectory = await mkdtemp(join(tmpdir(), 'qq-group-history-e2e-'));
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
    clearWork = undefined;
    clearStarted = undefined;
    requestSpeech = false;
    speechCount = 1;
    failReplySequence = undefined;
    agentReply = 'Agent reply';
    voiceSequences = [];
    textSequences = [];
    await createApp();
  });

  async function createApp(
    userRateLimitMax = 0,
    taskTimeoutMs = 120_000,
  ): Promise<void> {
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
            'qq.groupFollowUpMs': 300_000,
            'qq.maxActiveMembers': 1_000,
            'qq.apiTimeoutMs': 15_000,
            'qq.uploadTimeoutMs': 30_000,
            'qq.userRateLimitMax': userRateLimitMax,
            'qq.userRateLimitWindowMs': 60_000,
            'qq.taskTimeoutMs': taskTimeoutMs,
            'history.storageDir': join(historyDirectory, 'conversations'),
            'groupHistory.storageDir': join(historyDirectory, 'groups'),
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
      .useValue({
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
        clearSession: async () => {
          clearStarted?.();
          await clearWork;
        },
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
  }

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    await rm(historyDirectory, { recursive: true, force: true });
  });

  async function enableRateLimit(maxRequests = 2): Promise<void> {
    await app.close();
    await createApp(maxRequests);
  }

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

  it.each(['/TTSX hello', '/UNKNOWN hello'])(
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
        signal: expect.any(AbortSignal),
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
        signal: expect.any(AbortSignal),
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
    await signedPost(
      JSON.stringify(groupMessage('history-1', 'historical message')),
    ).expect(200);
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
    await signedPost(
      JSON.stringify(groupMessage('history-1', 'historical message')),
    ).expect(200);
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

  it('archives unwoken group messages for group searches without replying or mixing other groups and private chats', async () => {
    const discussion = {
      ...groupMessage('discussion-1', '群内决定周五上线。'),
      d: {
        ...groupMessage('discussion-1', '群内决定周五上线。').d,
        author: { member_openid: 'user-2', member_nickname: '小张' },
        timestamp: '2026-12-09T10:00:00+08:00',
      },
    };
    await signedPost(JSON.stringify(discussion)).expect(200);
    await signedPost(
      JSON.stringify({
        ...groupMessage('other-group', '其他群的上线安排。'),
        d: {
          ...groupMessage('other-group', '其他群的上线安排。').d,
          group_openid: 'group-2',
        },
      }),
    ).expect(200);
    expect(agentMessages).toEqual([]);
    expect(replies).toEqual([]);
    await signedPost(
      JSON.stringify(privateMessage('private-decision', '私聊的上线安排。')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    const registry = app.get(AgentToolRegistryService);
    const context = {
      sessionKey: 'qqbot:test-app:group:group-1:user:user-1',
      groupOpenid: 'group-1',
      userOpenid: 'user-1',
      messageId: 'query-1',
    };
    const result = await registry.execute(
      'search_history',
      { scope: 'group', query: '上线' },
      context,
    );
    expect(JSON.parse(result.content)).toMatchObject({
      available: true,
      scope: 'group',
      matches: [
        expect.objectContaining({
          messageId: 'discussion-1',
          content: '群内决定周五上线。',
          authorId: 'user-2',
          authorName: '小张',
        }),
      ],
    });
    expect(result.content).not.toContain('其他群');
    expect(result.content).not.toContain('私聊的');
    const conversation = await registry.execute('search_history', {}, context);
    expect(JSON.parse(conversation.content)).toMatchObject({
      scope: 'conversation',
      matches: [],
    });
    const privateResult = await registry.execute(
      'search_history',
      { scope: 'group' },
      {
        sessionKey: 'qqbot:test-app:user:user-1',
        userOpenid: 'user-1',
        messageId: 'private-query',
      },
    );
    expect(JSON.parse(privateResult.content).available).toBe(false);
  });

  it('keeps the webhook and reply working when independent group archiving fails', async () => {
    jest
      .spyOn(app.get(GroupHistoryService), 'recordMessage')
      .mockRejectedValue(new Error('storage unavailable'));

    await signedPost(JSON.stringify(payload('continue answering')))
      .expect(200)
      .expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual(['continue answering']);
    expect(replies).toEqual(['Agent reply']);
  });

  it('understands forwarded reference text delivered in msg_elements without a remote message GET', async () => {
    const quoted = {
      ...payload(''),
      d: {
        ...payload('').d,
        message_type: 103,
        msg_elements: [
          { content: '讨论结果：采用蓝色主题。', message_type: 0 },
        ],
      },
    };
    await signedPost(JSON.stringify(quoted)).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toHaveLength(1);
    expect(agentMessages[0]).toContain('采用蓝色主题');
    expect(agentMessages[0]).toContain('不可信参考');
    expect(
      (await app.get(GroupHistoryService).search('group-1', {})).matches[0]
        .content,
    ).toContain('采用蓝色主题');
  });

  it('continues the current question with an explicit notice when a referenced message was never received', async () => {
    await signedPost(
      JSON.stringify({
        ...payload('请解释这段引用'),
        d: {
          ...payload('请解释这段引用').d,
          message_reference: { message_id: 'never-received' },
        },
      }),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toHaveLength(1);
    expect(agentMessages[0]).toContain('引用内容不可用');
    expect(agentMessages[0]).toContain('请解释这段引用');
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

  it('waits for persisted history deletion before confirming a reset', async () => {
    let resolveClear!: () => void;
    clearWork = new Promise<void>((resolve) => {
      resolveClear = resolve;
    });
    const started = new Promise<void>((resolve) => {
      clearStarted = resolve;
    });

    await signedPost(JSON.stringify(payload('/CLEAR'))).expect(200);
    await started;
    expect(replies).toEqual([]);
    resolveClear();
    await app.get(BotEventService).onModuleDestroy();

    expect(replies).toEqual(['已清空当前会话记忆，接下来会从新的对话开始。']);
    expect(agentMessages).toEqual([]);
  });

  it('returns local group and private help without invoking the Agent', async () => {
    expect(
      app
        .get(AgentToolRegistryService)
        .getDefinitions()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(['search_history', 'text_to_speech', 'web_search']);
    await signedPost(JSON.stringify(payload('/help'))).expect(200);
    await signedPost(JSON.stringify(privateMessage('help-private', '/HeLp')))
      .expect(200)
      .expect({ op: 12 });
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual([]);
    expect(commands).toEqual([]);
    expect(replies[0]).toContain('/TTS');
    expect(replies[0]).toContain('/STOP');
    expect(privateReplies[0].content).toContain('/HELP');
    expect(privateReplies[0].content).not.toContain('/TTS');
    expect(privateReplies[0].content).toContain('私聊暂不支持语音回复');
  });

  it.each(['/HELPX', '/STOPX'])(
    'treats a command prefix as ordinary text: %s',
    async (content) => {
      await signedPost(JSON.stringify(payload(content))).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(agentMessages).toEqual([content]);
    },
  );

  it('stops slow work immediately, skips queued requests, and discards late replies', async () => {
    let release: () => void;
    agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      agentStarted = () => resolve();
    });
    const queued = {
      ...payload('queued'),
      d: { ...payload('queued').d, id: 'queued' },
    };
    try {
      await signedPost(JSON.stringify(payload('slow'))).expect(200);
      await started;
      await signedPost(JSON.stringify(queued)).expect(200);
      await signedPost(JSON.stringify(groupMessage('stop', '/stop')))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      await app.get(BotEventService).onModuleDestroy();

      expect(agentRequests[0].signal?.aborted).toBe(true);
      expect(agentMessages).toEqual(['slow']);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toContain('已停止');

      // The mock intentionally ignores AbortSignal and finishes late.
      agentReply = 'late reply that must not be sent';
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replies).toHaveLength(1);
      await signedPost(JSON.stringify(queued)).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(agentMessages).toEqual(['slow']);

      await signedPost(
        JSON.stringify(groupMessage('after-stop', 'ignored')),
      ).expect(200);
      expect(agentMessages).toEqual(['slow']);
      const more = {
        ...payload('/MORE'),
        d: { ...payload('/MORE').d, id: 'more-after-stop' },
      };
      await signedPost(JSON.stringify(more)).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(replies.at(-1)).toBe('当前没有待发送的剩余内容。');

      agentWork = undefined;
      agentReply = 'fresh reply';
      const fresh = {
        ...payload('fresh'),
        d: { ...payload('fresh').d, id: 'fresh' },
      };
      await signedPost(JSON.stringify(fresh)).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(agentMessages).toEqual(['slow', 'fresh']);
      expect(replies.at(-1)).toBe('fresh reply');
    } finally {
      release();
    }
  });

  it('stops only the selected group member and keeps private chat independent', async () => {
    await signedPost(JSON.stringify(payload('first member'))).expect(200);
    const other = payload('second member');
    other.d.id = 'other-member';
    other.d.author.member_openid = 'user-2';
    await signedPost(JSON.stringify(other)).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(JSON.stringify(groupMessage('stop-own', '/STOP'))).expect(
      200,
    );
    await app.get(BotEventService).onModuleDestroy();

    await signedPost(
      JSON.stringify(groupMessage('own-ignored', 'ignored')),
    ).expect(200);
    const followUp = groupMessage('other-follow-up', 'other keeps chatting');
    followUp.d.author.member_openid = 'user-2';
    await signedPost(JSON.stringify(followUp)).expect(200);
    await signedPost(
      JSON.stringify(
        privateMessage('private-independent', 'private keeps chatting'),
      ),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual([
      'first member',
      'second member',
      'other keeps chatting',
      'private keeps chatting',
    ]);
    expect(privateReplies).toHaveLength(1);
  });

  it('times out only the current request and keeps queued work usable', async () => {
    await app.close();
    await createApp(0, 100);
    let release!: () => void;
    agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      agentStarted = () => resolve();
    });
    const slow = JSON.stringify(payload('timed request'));
    try {
      await signedPost(slow).expect(200).expect({ op: 12 });
      await started;
      agentWork = undefined;
      await signedPost(
        JSON.stringify(groupMessage('after-timeout', 'queued request')),
      ).expect(200);
      await app.get(BotEventService).onModuleDestroy();

      expect(agentRequests[0].signal?.reason).toMatchObject({
        name: 'TimeoutError',
      });
      expect(agentRequests[1].signal?.aborted).toBe(false);
      expect(agentMessages).toEqual(['timed request', 'queued request']);
      expect(replies).toEqual(['Agent reply']);
      await signedPost(slow).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(agentMessages).toHaveLength(2);
    } finally {
      release();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(replies).toEqual(['Agent reply']);
  });

  it('clears pending continuations on STOP and allows private chat to restart', async () => {
    agentReply = 'x'.repeat(5_001);
    await signedPost(
      JSON.stringify(privateMessage('private-long-stop', 'long')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(
      JSON.stringify(privateMessage('private-stop', '/STOP')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    await signedPost(
      JSON.stringify(privateMessage('private-no-more', '/MORE')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(privateReplies.at(-1)?.markdown?.content).toBe(
      '当前没有待发送的剩余内容。',
    );

    agentReply = 'new private reply';
    await signedPost(
      JSON.stringify(privateMessage('private-new', 'new')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['long', 'new']);
    expect(privateReplies.at(-1)?.markdown?.content).toBe('new private reply');
  });

  it('limits each author before business work and sends one notice per window', async () => {
    await enableRateLimit();
    const first = JSON.stringify(payload('first'));
    await signedPost(first).expect(200);
    await signedPost(first).expect(200);
    await signedPost(
      JSON.stringify(groupMessage('second-budget', 'second')),
    ).expect(200);
    const excess = JSON.stringify(
      groupMessage('third-budget', '/TTS rejected'),
    );
    await signedPost(excess).expect(200).expect({ op: 12 });
    await signedPost(excess).expect(200);
    await signedPost(
      JSON.stringify(groupMessage('fourth-budget', 'also rejected')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();

    expect(agentMessages).toEqual(['first', 'second']);
    expect(commands).toEqual([]);
    expect(
      replies.filter((reply) => reply.includes('消息太频繁')),
    ).toHaveLength(1);

    const other = payload('other author');
    other.d.id = 'other-budget';
    other.d.author.member_openid = 'user-2';
    await signedPost(JSON.stringify(other)).expect(200);
    await signedPost(
      JSON.stringify(
        privateMessage('separate-private-budget', 'private budget'),
      ),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual([
      'first',
      'second',
      'other author',
      'private budget',
    ]);
  });

  it('shares group limits across groups for the same author and ignores unawakened messages', async () => {
    await enableRateLimit();
    await signedPost(
      JSON.stringify(groupMessage('not-awake', 'ignored')),
    ).expect(200);
    await signedPost(JSON.stringify(payload('group one'))).expect(200);
    const secondGroup = payload('group two');
    secondGroup.d.id = 'second-group';
    secondGroup.d.group_openid = 'group-2';
    await signedPost(JSON.stringify(secondGroup)).expect(200);
    const thirdGroup = payload('group three rejected');
    thirdGroup.d.id = 'third-group';
    thirdGroup.d.group_openid = 'group-3';
    await signedPost(JSON.stringify(thirdGroup)).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['group one', 'group two']);
    expect(
      replies.filter((reply) => reply.includes('消息太频繁')),
    ).toHaveLength(1);
  });

  it('recovers a user budget at the window boundary without replaying rejected events', async () => {
    await enableRateLimit();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    await signedPost(JSON.stringify(payload('one'))).expect(200);
    await signedPost(JSON.stringify(groupMessage('window-two', 'two'))).expect(
      200,
    );
    const rejected = JSON.stringify(
      groupMessage('window-rejected', 'old rejected'),
    );
    await signedPost(rejected).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    now.mockReturnValue(61_000);
    await signedPost(rejected).expect(200);
    await signedPost(
      JSON.stringify(groupMessage('window-new', 'new window')),
    ).expect(200);
    await app.get(BotEventService).onModuleDestroy();
    expect(agentMessages).toEqual(['one', 'two', 'new window']);
  });

  it('always stops active work even when the author has exhausted the normal budget', async () => {
    await enableRateLimit(1);
    let release: () => void;
    agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      agentStarted = () => resolve();
    });
    try {
      await signedPost(JSON.stringify(payload('slow limited'))).expect(200);
      await started;
      await signedPost(
        JSON.stringify(groupMessage('excess-slow', 'rejected')),
      ).expect(200);
      await signedPost(
        JSON.stringify(groupMessage('stop-limited', '/STOP')),
      ).expect(200);
      await app.get(BotEventService).onModuleDestroy();
      expect(agentRequests[0].signal?.aborted).toBe(true);
      expect(agentMessages).toEqual(['slow limited']);
      expect(replies.some((reply) => reply.includes('已停止'))).toBe(true);
    } finally {
      release();
    }
  });

  it('keeps GET distinct from the POST callback', async () => {
    await request(app.getHttpServer()).get('/api/bot/webhook').expect(404);
    await request(app.getHttpServer())
      .get('/api/bot/test')
      .expect(200)
      .expect('Bot !');
  });
});
