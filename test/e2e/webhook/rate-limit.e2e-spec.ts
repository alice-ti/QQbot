import { jest } from '@jest/globals';
import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it('limits each author before business work and sends one notice per window', async () => {
    await fixture.enableRateLimit();
    const first = JSON.stringify(fixture.payload('first'));
    await fixture.signedPost(first).expect(200);
    await fixture.signedPost(first).expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('second-budget', 'second')),
      )
      .expect(200);
    const excess = JSON.stringify(
      fixture.groupMessage('third-budget', '/TTS rejected'),
    );
    await fixture.signedPost(excess).expect(200).expect({ op: 12 });
    await fixture.signedPost(excess).expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('fourth-budget', 'also rejected')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual(['first', 'second']);
    expect(fixture.commands).toEqual([]);
    expect(
      fixture.replies.filter((reply) => reply.includes('消息太频繁')),
    ).toHaveLength(1);

    const other = fixture.payload('other author');
    other.d.id = 'other-budget';
    other.d.author.member_openid = 'user-2';
    await fixture.signedPost(JSON.stringify(other)).expect(200);
    await fixture
      .signedPost(
        JSON.stringify(
          fixture.privateMessage('separate-private-budget', 'private budget'),
        ),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual([
      'first',
      'second',
      'other author',
      'private budget',
    ]);
  });

  it('shares group limits across groups for the same author and ignores unawakened messages', async () => {
    await fixture.enableRateLimit();
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('not-awake', 'ignored')))
      .expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.payload('group one')))
      .expect(200);
    const secondGroup = fixture.payload('group two');
    secondGroup.d.id = 'second-group';
    secondGroup.d.group_openid = 'group-2';
    await fixture.signedPost(JSON.stringify(secondGroup)).expect(200);
    const thirdGroup = fixture.payload('group three rejected');
    thirdGroup.d.id = 'third-group';
    thirdGroup.d.group_openid = 'group-3';
    await fixture.signedPost(JSON.stringify(thirdGroup)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['group one', 'group two']);
    expect(
      fixture.replies.filter((reply) => reply.includes('消息太频繁')),
    ).toHaveLength(1);
  });

  it('recovers a user budget at the window boundary without replaying rejected events', async () => {
    await fixture.enableRateLimit();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    await fixture
      .signedPost(JSON.stringify(fixture.payload('one')))
      .expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('window-two', 'two')))
      .expect(200);
    const rejected = JSON.stringify(
      fixture.groupMessage('window-rejected', 'old rejected'),
    );
    await fixture.signedPost(rejected).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    now.mockReturnValue(61_000);
    await fixture.signedPost(rejected).expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('window-new', 'new window')),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['one', 'two', 'new window']);
  });

  it('always stops active work even when the author has exhausted the normal budget', async () => {
    await fixture.enableRateLimit(1);
    let release: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('slow limited')))
        .expect(200);
      await started;
      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage('excess-slow', 'rejected')),
        )
        .expect(200);
      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage('stop-limited', '/STOP')),
        )
        .expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.agentRequests[0].signal?.aborted).toBe(true);
      expect(fixture.agentMessages).toEqual(['slow limited']);
      expect(fixture.replies.some((reply) => reply.includes('已停止'))).toBe(
        true,
      );
    } finally {
      release();
    }
  });
});
