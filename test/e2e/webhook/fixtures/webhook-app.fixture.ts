import type { INestApplication } from '@nestjs/common';
import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../../../../src/app.module.js';
import { AgentService } from '../../../../src/modules/agent/runtime/agent.service.js';
import type { AgentRequest } from '../../../../src/modules/agent/runtime/agent.service.js';
import type { BaseMessage } from '../../../../src/modules/bot/dto/bot.message.dto.js';
import { TTSCommandHandler } from '../../../../src/modules/bot/handlers/tts-command.handler.js';
import type { CommandHandler } from '../../../../src/modules/bot/interfaces/command-handler.interface.js';
import { BotService } from '../../../../src/modules/bot/api/bot.service.js';
import { TtsService } from '../../../../src/modules/tts/tts.service.js';
import {
  QQ_TEST_SECRET,
  QQ_TEST_TIMESTAMP,
  signWebhookBody,
} from '../../../shared/qq-webhook.fixture.js';

class WebhookFixture {
  app!: INestApplication;
  historyDirectory!: string;
  commands!: string[];
  agentMessages!: string[];
  replies!: string[];
  groupReplyBodies!: BaseMessage[];
  privateReplies!: {
    userOpenid: string;
    content?: string;
    markdown?: { content: string };
    msg_type: number;
    msg_id: string;
    msg_seq?: number;
  }[];
  agentRequests!: AgentRequest[];
  commandWork!: Promise<void> | undefined;
  agentWork!: Promise<void> | undefined;
  commandStarted!: (() => void) | undefined;
  agentStarted!: ((request: AgentRequest) => void) | undefined;
  clearWork!: Promise<void> | undefined;
  clearStarted!: (() => void) | undefined;
  requestSpeech!: boolean;
  speechCount!: number;
  failReplySequence!: number | undefined;
  agentReply!: string;
  voiceSequences!: number[];
  textSequences!: number[];
  payload = (content = 'hello') => ({
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'message-1',
      group_openid: 'group-1',
      content,
      author: { member_openid: 'user-1' },
    },
  });
  groupMessage = (id: string, content: string) => ({
    ...this.payload(content),
    t: 'GROUP_MESSAGE_CREATE',
    d: { ...this.payload(content).d, id },
  });
  privateMessage = (id: string, content: string) => ({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: { id, content, author: { user_openid: 'user-1' } },
  });

  async reset() {
    this.historyDirectory = await mkdtemp(
      join(tmpdir(), 'qq-group-history-e2e-'),
    );
    this.commands = [];
    this.agentMessages = [];
    this.replies = [];
    this.groupReplyBodies = [];
    this.privateReplies = [];
    this.agentRequests = [];
    this.commandWork = undefined;
    this.agentWork = undefined;
    this.commandStarted = undefined;
    this.agentStarted = undefined;
    this.clearWork = undefined;
    this.clearStarted = undefined;
    this.requestSpeech = false;
    this.speechCount = 1;
    this.failReplySequence = undefined;
    this.agentReply = 'Agent reply';
    this.voiceSequences = [];
    this.textSequences = [];
    await this.createApp();
  }

  async createApp(
    userRateLimitMax = 0,
    taskTimeoutMs = 120_000,
  ): Promise<void> {
    const handler: CommandHandler = {
      handle: async ({ content }) => {
        this.commands.push(content);
        this.commandStarted?.();
        await this.commandWork;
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
            'history.storageDir': join(this.historyDirectory, 'conversations'),
            'groupHistory.storageDir': join(this.historyDirectory, 'groups'),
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
            this.failReplySequence !== undefined &&
            message.msg_seq === this.failReplySequence
          ) {
            this.failReplySequence = undefined;
            throw new Error('QQ unavailable');
          }
          this.replies.push(message.markdown?.content ?? message.content ?? '');
          this.groupReplyBodies.push(message);
          this.textSequences.push(message.msg_seq);
        },
        sendTTSMessage: async (
          _group: string,
          message: { msg_seq: number },
        ) => {
          this.voiceSequences.push(message.msg_seq);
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
          this.privateReplies.push({ userOpenid, ...message });
        },
      })
      .overrideProvider(AgentService)
      .useValue({
        clearSession: async () => {
          this.clearStarted?.();
          await this.clearWork;
        },
        reply: async (agentRequest: AgentRequest) => {
          this.agentRequests.push(agentRequest);
          this.agentMessages.push(agentRequest.content);
          this.agentStarted?.(agentRequest);
          await this.agentWork;
          if (this.requestSpeech) {
            for (let index = 0; index < this.speechCount; index += 1) {
              await agentRequest.sendTts?.('hello');
            }
          }
          return this.agentReply;
        },
      })
      .overrideProvider(TTSCommandHandler)
      .useValue(handler)
      .overrideProvider(TtsService)
      .useValue({})
      .compile();

    this.app = module.createNestApplication({ rawBody: true, logger: false });
    this.app.setGlobalPrefix('api');
    await this.app.init();
  }

  async enableRateLimit(maxRequests = 2): Promise<void> {
    await this.app.close();
    await this.createApp(maxRequests);
  }

  signedPost(body: string) {
    return request(this.app.getHttpServer())
      .post('/api/bot/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature-Ed25519', signWebhookBody(body))
      .set('X-Signature-Timestamp', QQ_TEST_TIMESTAMP)
      .send(body);
  }

  async close() {
    await this.app.close();
    jest.restoreAllMocks();
    await rm(this.historyDirectory, { recursive: true, force: true });
  }
}

export function useWebhookFixture() {
  const fixture = new WebhookFixture();
  beforeEach(() => fixture.reset());
  afterEach(() => fixture.close());
  return fixture;
}
