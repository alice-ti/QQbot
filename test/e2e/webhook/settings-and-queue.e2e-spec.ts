import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { ConversationTaskService } from '../../../src/modules/bot/conversations/conversation-task.service.js';
import { AgentSessionSettingsService } from '../../../src/modules/agent/models/agent-session-settings.service.js';
import { AgentTurnTraceService } from '../../../src/modules/agent/runtime/agent-turn-trace.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ local model commands and queued follow-ups (e2e)', () => {
  const fixture = useWebhookFixture();
  const drain = () => fixture.app.get(BotEventService).onModuleDestroy();

  it('handles model and effort commands locally with member and private-chat isolation', async () => {
    await fixture
      .signedPost(JSON.stringify(fixture.payload('/MODEL deepseek-flash')))
      .expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('effort', '/EFFORT low')))
      .expect(200);
    await fixture
      .signedPost(
        JSON.stringify(
          fixture.privateMessage('private-model', '/MODEL deepseek-v4-pro'),
        ),
      )
      .expect(200);
    await drain();

    const settings = fixture.app.get(AgentSessionSettingsService);
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1'),
    ).toMatchObject({
      model: 'deepseek-flash',
      reasoningEffort: 'low',
    });
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-2').model,
    ).toBe('deepseek-v4-pro');
    expect(settings.resolve('qqbot:test-app:user:user-1').model).toBe(
      'deepseek-v4-pro',
    );
    expect(
      settings.resolve('qqbot:test-app:user:user-1').reasoningEffort,
    ).toBeUndefined();
    expect(fixture.agentMessages).toEqual([]);
    expect(fixture.replies[0]).toContain('deepseek-flash');
    expect(fixture.replies[1]).toContain('low');
    expect(fixture.privateReplies).toHaveLength(1);
  });

  it('returns safe validation and documents the new commands in help', async () => {
    await fixture
      .signedPost(JSON.stringify(fixture.payload('/MODEL unknown-model')))
      .expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('bad-effort', '/EFFORT ultra')),
      )
      .expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('help', '/HELP')))
      .expect(200);
    await drain();
    expect(fixture.agentMessages).toEqual([]);
    expect(fixture.replies[0]).toContain('未知或不可用');
    expect(fixture.replies[1]).toContain('无效');
    expect(fixture.replies[2]).toContain('/MODEL');
    expect(fixture.replies[2]).toContain('/EFFORT');
    expect(fixture.replies[2]).toContain('/STATUS');
  });

  it('merges waiting text while charging and deduplicating each original event separately', async () => {
    await fixture.enableRateLimit(3);
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    const second = JSON.stringify(fixture.groupMessage('second', '第一条补充'));
    const third = JSON.stringify(fixture.groupMessage('third', '第二条补充'));
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('active')))
        .expect(200);
      await started;
      await fixture.signedPost(second).expect(200);
      await fixture.signedPost(third).expect(200);
      await fixture.signedPost(second).expect(200);
      expect(fixture.agentMessages).toEqual(['active']);
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await drain();
    expect(fixture.agentMessages).toEqual([
      'active',
      '第一条补充\n\n第二条补充',
    ]);
    expect(fixture.agentRequests[1].messageId).toBe('third');
    await fixture.signedPost(second).expect(200);
    await fixture.signedPost(third).expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('fourth', 'over quota')))
      .expect(200);
    await drain();
    expect(fixture.agentMessages).toHaveLength(2);
    expect(fixture.replies.at(-1)).toContain('消息太频繁');
  });

  it('serves status without waiting for the ongoing model task', async () => {
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('active')))
        .expect(200);
      await started;
      const traces = fixture.app.get(AgentTurnTraceService);
      const traceId = traces.begin(
        'qqbot:test-app:group:group-1:user:user-1',
        'message-1',
        fixture.agentRequests[0].traceId,
      );
      traces.phase(traceId, 'tools', { model: 'deepseek-v4-pro' });
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('status', '/STATUS')))
        .expect(200);
      await fixture.app
        .get(ConversationTaskService)
        .enqueue('status-fence', async () => undefined);
      expect(fixture.agentMessages).toEqual(['active']);
      expect(fixture.replies).toHaveLength(1);
      expect(fixture.replies[0]).toContain('执行工具中');
      expect(fixture.replies[0]).toContain('deepseek-v4-pro');
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await drain();
  });

  it('consumes steer input at a model boundary and keeps later unconsumed input queued', async () => {
    await fixture.app.close();
    await fixture.createApp(0, 120_000, 'steer');
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    const firstFollowUp = JSON.stringify(
      fixture.groupMessage('one', '第一条补充'),
    );
    const secondFollowUp = JSON.stringify(
      fixture.groupMessage('two', '第二条补充'),
    );
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('active')))
        .expect(200);
      await started;
      await fixture.signedPost(firstFollowUp).expect(200);
      await fixture.signedPost(secondFollowUp).expect(200);
      expect(fixture.agentRequests[0].takeFollowUp?.()).toEqual([
        { content: '第一条补充', messageId: 'one' },
        { content: '第二条补充', messageId: 'two' },
      ]);
      expect(fixture.agentRequests[0].takeFollowUp?.()).toEqual([]);
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('later', '下一次处理')))
        .expect(200);
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await drain();
    expect(fixture.agentMessages).toEqual(['active', '下一次处理']);
    await fixture.signedPost(firstFollowUp).expect(200);
    await fixture.signedPost(secondFollowUp).expect(200);
    await drain();
    expect(fixture.agentMessages).toHaveLength(2);
  });

  it('bounds original pending events even when text merges and preserves STOP confirmation', async () => {
    await fixture.app.close();
    await fixture.createApp(0, 120_000, 'queue', 3);
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.agentStarted = () => resolve();
    });
    const excess = JSON.stringify(
      fixture.groupMessage('excess', 'over capacity'),
    );
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('active')))
        .expect(200);
      await started;
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('one', 'one')))
        .expect(200);
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('two', 'two')))
        .expect(200);
      await fixture.signedPost(excess).expect(200);
      await fixture
        .signedPost(JSON.stringify(fixture.groupMessage('stop', '/STOP')))
        .expect(200);
      await drain();
      expect(fixture.agentMessages).toEqual(['active']);
      expect(fixture.replies).toHaveLength(1);
      expect(fixture.replies[0]).toContain('已停止');
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await fixture.signedPost(excess).expect(200);
    await drain();
    expect(fixture.agentMessages).toEqual(['active']);
  });
});
