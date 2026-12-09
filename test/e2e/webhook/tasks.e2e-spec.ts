import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it('ACKs repeated events during and after processing without executing them again', async () => {
    let release: () => void;
    fixture.commandWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.commandStarted = resolve;
    });
    const body = JSON.stringify(fixture.payload('/TTS hello'));
    try {
      await fixture.signedPost(body).expect(200).expect({ op: 12 });
      await started;
      await fixture.signedPost(body).expect(200).expect({ op: 12 });
      expect(fixture.commands).toEqual(['/TTS hello']);
    } finally {
      release();
    }
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture.signedPost(body).expect(200).expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.commands).toEqual(['/TTS hello']);
  });

  it('deduplicates the same group message across @ and full-message events', async () => {
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('message-1', 'hello')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('message-1', 'hello')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['hello']);
  });

  it('deduplicates private deliveries without colliding with a group message ID', async () => {
    await fixture
      .signedPost(JSON.stringify(fixture.payload('group')))
      .expect(200);
    const body = JSON.stringify(fixture.privateMessage('message-1', 'private'));
    await fixture.signedPost(body).expect(200);
    await fixture.signedPost(body).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture.signedPost(body).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['group', 'private']);
    expect(fixture.replies).toHaveLength(1);
    expect(fixture.privateReplies).toHaveLength(1);
  });

  it('serializes follow-ups without blocking ACKs or unrelated conversations', async () => {
    let release: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('first')))
        .expect(200);
      await firstStarted;
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('second', 'second')))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      expect(fixture.agentMessages).toEqual(['first']);

      fixture.agentWork = undefined;
      const privateStarted = new Promise<void>((resolve) => {
        fixture.agentStarted = () => resolve();
      });
      await fixture
        .signedPost(
          JSON.stringify(fixture.privateMessage('private-1', 'private')),
        )
        .expect(200);
      await privateStarted;
      expect(fixture.agentMessages).toEqual(['first', 'private']);
    } finally {
      release();
    }
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['first', 'private', 'second']);
    expect(fixture.privateReplies).toHaveLength(1);
    expect(fixture.replies).toHaveLength(2);
  });

  it('releases failed tasks so a later delivery can be processed again', async () => {
    let fail: (error: Error) => void;
    fixture.commandWork = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const started = new Promise<void>((resolve) => {
      fixture.commandStarted = resolve;
    });
    const body = JSON.stringify(fixture.payload('/TTS retry'));
    try {
      await fixture.signedPost(body).expect(200).expect({ op: 12 });
      await started;
    } finally {
      fail(new Error('Simulated command failure'));
    }
    await fixture.app.get(BotEventService).onModuleDestroy();

    fixture.commandWork = undefined;
    await fixture.signedPost(body).expect(200).expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.commands).toEqual(['/TTS retry', '/TTS retry']);
  });

  it('stops slow work immediately, skips queued requests, and discards late replies', async () => {
    let release: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    const queued = {
      ...fixture.payload('queued'),
      d: { ...fixture.payload('queued').d, id: 'queued' },
    };
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('slow')))
        .expect(200);
      await started;
      await fixture.signedPost(JSON.stringify(queued)).expect(200);
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('stop', '/stop')))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      await fixture.app.get(BotEventService).onModuleDestroy();

      expect(fixture.agentRequests[0].signal?.aborted).toBe(true);
      expect(fixture.agentMessages).toEqual(['slow']);
      expect(fixture.replies).toHaveLength(1);
      expect(fixture.replies[0]).toContain('已停止');

      // The mock intentionally ignores AbortSignal and finishes late.
      fixture.agentReply = 'late reply that must not be sent';
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fixture.replies).toHaveLength(1);
      await fixture.signedPost(JSON.stringify(queued)).expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.agentMessages).toEqual(['slow']);

      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage('after-stop', 'ignored')),
        )
        .expect(200);
      expect(fixture.agentMessages).toEqual(['slow']);
      const more = {
        ...fixture.payload('/MORE'),
        d: { ...fixture.payload('/MORE').d, id: 'more-after-stop' },
      };
      await fixture.signedPost(JSON.stringify(more)).expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.replies.at(-1)).toBe('当前没有待发送的剩余内容。');

      fixture.agentWork = undefined;
      fixture.agentReply = 'fresh reply';
      const fresh = {
        ...fixture.payload('fresh'),
        d: { ...fixture.payload('fresh').d, id: 'fresh' },
      };
      await fixture.signedPost(JSON.stringify(fresh)).expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.agentMessages).toEqual(['slow', 'fresh']);
      expect(fixture.replies.at(-1)).toBe('fresh reply');
    } finally {
      release();
    }
  });

  it('stops only the selected group member and keeps private chat independent', async () => {
    await fixture
      .signedPost(JSON.stringify(fixture.payload('first member')))
      .expect(200);
    const other = fixture.payload('second member');
    other.d.id = 'other-member';
    other.d.author.member_openid = 'user-2';
    await fixture.signedPost(JSON.stringify(other)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('stop-own', '/STOP')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('own-ignored', 'ignored')),
      )
      .expect(200);
    const followUp = fixture.groupMessage(
      'other-follow-up',
      'other keeps chatting',
    );
    followUp.d.author.member_openid = 'user-2';
    await fixture.signedPost(JSON.stringify(followUp)).expect(200);
    await fixture
      .signedPost(
        JSON.stringify(
          fixture.privateMessage(
            'private-independent',
            'private keeps chatting',
          ),
        ),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual([
      'first member',
      'second member',
      'other keeps chatting',
      'private keeps chatting',
    ]);
    expect(fixture.privateReplies).toHaveLength(1);
  });

  it('times out only the current request and keeps queued work usable', async () => {
    await fixture.app.close();
    await fixture.createApp(0, 100);
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    const slow = JSON.stringify(fixture.payload('timed request'));
    try {
      await fixture.signedPost(slow).expect(200).expect({ op: 12 });
      await started;
      fixture.agentWork = undefined;
      await fixture
        .signedPost(
          JSON.stringify(
            fixture.groupMessage('after-timeout', 'queued request'),
          ),
        )
        .expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();

      expect(fixture.agentRequests[0].signal?.reason).toMatchObject({
        name: 'TimeoutError',
      });
      expect(fixture.agentRequests[1].signal?.aborted).toBe(false);
      expect(fixture.agentMessages).toEqual([
        'timed request',
        'queued request',
      ]);
      expect(fixture.replies).toEqual(['Agent reply']);
      await fixture.signedPost(slow).expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.agentMessages).toHaveLength(2);
    } finally {
      release();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fixture.replies).toEqual(['Agent reply']);
  });

  it('clears pending continuations on STOP and allows private chat to restart', async () => {
    fixture.agentReply = 'x'.repeat(5_001);
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-long-stop', 'long')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-stop', '/STOP')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('private-no-more', '/MORE')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.privateReplies.at(-1)?.markdown?.content).toBe(
      '当前没有待发送的剩余内容。',
    );

    fixture.agentReply = 'new private reply';
    await fixture
      .signedPost(JSON.stringify(fixture.privateMessage('private-new', 'new')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['long', 'new']);
    expect(fixture.privateReplies.at(-1)?.markdown?.content).toBe(
      'new private reply',
    );
  });
});
