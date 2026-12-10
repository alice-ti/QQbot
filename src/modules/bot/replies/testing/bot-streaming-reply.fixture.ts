import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { BotStreamingReplyService } from '../bot-streaming-reply.service.js';
import { BotReplyService } from '../bot-reply.service.js';
import { ReplyDeliveryService } from '../reply-delivery.service.js';
import type { QqStreamService } from '../../api/qq-stream.service.js';
import type { QqNativeStreamSession } from '../../api/qq-stream-session.js';
import type { BotMessage } from '../../interfaces/bot-message.interface.js';
import type { BaseMessage } from '../../dto/bot.message.dto.js';

export function message(scope: 'group' | 'user' = 'group'): BotMessage {
  return {
    scope,
    peerId: 'peer',
    userOpenid: 'user',
    id: 'incoming',
    content: 'question',
    images: [],
    mentioned: true,
  };
}

export function createStreamingReply(
  native?: QqStreamService,
  settings: {
    qq?: Record<string, unknown>;
    agent?: Record<string, unknown>;
  } = {},
) {
  const config = new ConfigService({
    qq: {
      messageChunkSize: 64,
      streamingFirstChunkCharacters: 32,
      ...settings.qq,
    },
    agent: settings.agent,
  });
  const delivered: Array<{ content: string; sequence: number }> = [];
  const bodies: BaseMessage[] = [];
  const publish = async (_peer: string, body: BaseMessage) => {
    bodies.push(body);
    delivered.push({
      content: body.content ?? body.markdown?.content ?? '',
      sequence: body.msg_seq ?? 1,
    });
  };
  const delivery = new ReplyDeliveryService(config);
  const replies = new BotReplyService(
    { sendMessage: publish, sendPrivateMessage: publish } as never,
    delivery,
    config,
  );
  const send = jest.spyOn(replies, 'sendReplyChunk');
  const service = new BotStreamingReplyService(
    replies,
    delivery,
    config,
    native,
  );
  return { service, delivery, delivered, send, bodies };
}

export function nativeFixture() {
  let published = false;
  let text = '';
  const session: QqNativeStreamSession = {
    get published() {
      return published;
    },
    get text() {
      return text;
    },
    update: jest.fn(async (fullText: string) => {
      published = true;
      text = fullText;
    }),
    complete: jest.fn(async (fullText?: string) => {
      published = true;
      text = fullText ?? text;
    }),
    reset: jest.fn(async () => {
      text = '';
    }),
    cancel: jest.fn(() => {}),
  };
  const open = jest.fn(() => session);
  return { session, open, native: { open } as unknown as QqStreamService };
}

export async function remainingText(
  delivery: ReplyDeliveryService,
  key: string,
): Promise<string> {
  const chunks: string[] = [];
  await delivery.deliver(key, 100, async (content) => {
    chunks.push(content);
  });
  return chunks.join('');
}
