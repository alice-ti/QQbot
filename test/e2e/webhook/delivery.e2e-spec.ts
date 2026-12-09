import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it('ACKs before the Agent replies', async () => {
    let release: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload()))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      expect(fixture.replies).toEqual([]);
    } finally {
      release();
    }
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies).toEqual(['Agent reply']);
  });

  it('uses distinct reply sequences for Agent voice and final text', async () => {
    fixture.requestSpeech = true;
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.voiceSequences).toEqual([1]);
    expect(fixture.textSequences).toEqual([2]);
  });

  it('splits long group replies into ordered QQ-safe messages', async () => {
    fixture.agentReply = `${'a'.repeat(999)}\n${'b'.repeat(999)}\nend`;

    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.replies).toEqual([
      `${'a'.repeat(999)}\n`,
      `${'b'.repeat(999)}\n`,
      'end',
    ]);
    expect(fixture.textSequences).toEqual([1, 2, 3]);
    expect(fixture.groupReplyBodies.every((body) => body.msg_type === 0)).toBe(
      true,
    );
  });

  it('pages overflowing group replies without sharing them across members', async () => {
    fixture.agentReply = 'x'.repeat(5_001);
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.replies).toEqual([
      ...Array<string>(4).fill('x'.repeat(1_000)),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);
    expect(fixture.textSequences).toEqual([1, 2, 3, 4, 5]);

    const other = fixture.payload('/MORE');
    other.d.id = 'other-more';
    other.d.author.member_openid = 'user-2';
    await fixture.signedPost(JSON.stringify(other)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies.at(-1)).toBe('当前没有待发送的剩余内容。');

    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('more-1', '/MORE')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies.slice(-2)).toEqual(['x'.repeat(1_000), 'x']);
    expect(
      fixture.groupReplyBodies
        .slice(-2)
        .map((body) => [body.msg_id, body.msg_seq]),
    ).toEqual([
      ['more-1', 1],
      ['more-1', 2],
    ]);
    expect(fixture.agentMessages).toEqual(['hello']);
  });

  it('counts voice replies against the same group reply quota', async () => {
    fixture.requestSpeech = true;
    fixture.speechCount = 3;
    fixture.agentReply = 'x'.repeat(2_501);
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.voiceSequences).toEqual([1, 2, 3]);
    expect(fixture.textSequences).toEqual([4, 5]);
    expect(fixture.replies).toEqual([
      'x'.repeat(1_000),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);

    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('more-voice', '/MORE')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies.slice(-2)).toEqual([
      'x'.repeat(1_000),
      'x'.repeat(501),
    ]);
    expect(fixture.agentMessages).toHaveLength(1);
  });

  it('keeps failed fragments for /MORE and does not rerun the Agent on redelivery', async () => {
    fixture.agentReply = 'x'.repeat(2_300);
    fixture.failReplySequence = 2;
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies).toEqual(['x'.repeat(1_000)]);

    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toHaveLength(1);
    expect(fixture.replies).toHaveLength(1);

    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('retry-more', '/MORE')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.replies.join('')).toBe(fixture.agentReply);
    expect(fixture.textSequences).toEqual([1, 1, 2]);
  });

  it('clears pending reply fragments when the conversation is reset', async () => {
    fixture.agentReply = 'x'.repeat(5_001);
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('clear', '/CLEAR')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('more-cleared', '/MORE')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.replies.at(-1)).toBe('当前没有待发送的剩余内容。');
    expect(fixture.agentMessages).toHaveLength(1);
  });

  it('accepts private chat and replies to its user with the original message ID', async () => {
    await fixture
      .signedPost(JSON.stringify(fixture.privateMessage('private-1', 'hello')))
      .expect(200)
      .expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentRequests).toEqual([
      {
        scope: 'user',
        content: 'hello',
        userOpenid: 'user-1',
        messageId: 'private-1',
        signal: expect.any(AbortSignal),
        deadlineAt: expect.any(Number),
        traceId: expect.any(String),
        onContentDelta: expect.any(Function),
        onRoundStart: expect.any(Function),
      },
    ]);
    expect(fixture.privateReplies).toEqual([
      {
        userOpenid: 'user-1',
        markdown: { content: 'Agent reply' },
        msg_id: 'private-1',
        msg_seq: 1,
        msg_type: 2,
      },
    ]);
    expect(fixture.replies).toEqual([]);
  });

  it('splits long private replies into safe chunks', async () => {
    fixture.agentReply = 'x'.repeat(1_001);

    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-long', 'hello')),
      )
      .expect(200)
      .expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.privateReplies.map((reply) => reply.content)).toEqual([
      'x'.repeat(1_000),
      'x',
    ]);
    expect(fixture.privateReplies.map((reply) => reply.msg_seq)).toEqual([
      1, 2,
    ]);
    expect(
      fixture.privateReplies.every((reply) => reply.msg_id === 'private-long'),
    ).toBe(true);
  });

  it('uses four private reply slots and continues under the new incoming message ID', async () => {
    fixture.agentReply = 'x'.repeat(4_501);
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-pages', 'hello')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.privateReplies.map((reply) => reply.content)).toEqual([
      ...Array<string>(3).fill('x'.repeat(1_000)),
      '回复较长，发送 /MORE 查看剩余内容。',
    ]);
    expect(fixture.privateReplies.map((reply) => reply.msg_seq)).toEqual([
      1, 2, 3, 4,
    ]);

    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-more', '/MORE')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(
      fixture.privateReplies.slice(-2).map((reply) => reply.content),
    ).toEqual(['x'.repeat(1_000), 'x'.repeat(501)]);
    expect(
      fixture.privateReplies.slice(-2).map((reply) => reply.msg_id),
    ).toEqual(['private-more', 'private-more']);
    expect(fixture.agentMessages).toHaveLength(1);
  });

  it('forwards private image attachments even when the caption is empty', async () => {
    const imageMessage = fixture.privateMessage('private-image-1', '');
    imageMessage.d.attachments = [
      {
        content_type: 'image/png',
        url: 'https://cdn.example.com/image.png',
      },
    ];

    await fixture
      .signedPost(JSON.stringify(imageMessage))
      .expect(200)
      .expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentRequests).toEqual([
      {
        scope: 'user',
        content: '',
        userOpenid: 'user-1',
        messageId: 'private-image-1',
        signal: expect.any(AbortSignal),
        deadlineAt: expect.any(Number),
        traceId: expect.any(String),
        onContentDelta: expect.any(Function),
        onRoundStart: expect.any(Function),
        images: [
          {
            contentType: 'image/png',
            url: 'https://cdn.example.com/image.png',
          },
        ],
      },
    ]);
  });
});
