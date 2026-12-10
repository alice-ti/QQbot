import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { ReplyDeliveryService } from '../../../src/modules/bot/replies/reply-delivery.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ incremental replies (e2e)', () => {
  const fixture = useWebhookFixture();
  const drain = () => fixture.app.get(BotEventService).onModuleDestroy();

  it('keeps the published native prefix when starting the answer after a tool round', async () => {
    const prelude = '先读取网页资料。';
    const answer = '已核实：这是页面中的实际结论。';
    fixture.agentReply = answer;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(prelude);
      await request.onRoundStart?.();
      await request.onContentDelta?.(answer);
    };
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('native-tool-round', '读网页')),
      )
      .expect(200);
    await drain();
    expect(fixture.privateReplies).toEqual([]);
    expect(fixture.nativeFrames[0].content_raw).toBe(prelude);
    const last = fixture.nativeFrames.at(-1)!;
    expect(last.input_state).toBe(10);
    expect(last.content_raw.startsWith(prelude)).toBe(true);
    expect(last.content_raw).toContain(answer);
    expect(new Set(fixture.nativeFrames.map((frame) => frame.msg_seq))).toEqual(
      new Set([1]),
    );
  });

  it('updates one native private message before completion without spending one slot per frame', async () => {
    let release!: () => void;
    const continued = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: () => void;
    const firstFrame = new Promise<void>((resolve) => {
      observed = resolve;
    });
    fixture.agentReply = '首个公开段落。后续完整正文。';
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.('首个公开段落。');
      observed();
      await continued;
      await request.onContentDelta?.('后续完整正文。');
    };
    try {
      await fixture
        .signedPost(
          JSON.stringify(fixture.privateMessage('native-reply', '请说明')),
        )
        .expect(200)
        .expect({ op: 12 });
      await firstFrame;
      expect(fixture.nativeFrames[0]).toMatchObject({
        input_state: 1,
        content_raw: '首个公开段落。',
        msg_id: 'native-reply',
        msg_seq: 1,
      });
      expect(fixture.privateReplies).toEqual([]);
    } finally {
      release();
    }
    await drain();
    expect(fixture.nativeFrames.at(-1)).toMatchObject({
      input_state: 10,
      content_raw: fixture.agentReply,
      stream_msg_id: 'native-test-message',
    });
    expect(new Set(fixture.nativeFrames.map((frame) => frame.msg_seq))).toEqual(
      new Set([1]),
    );
    expect(fixture.nativeFrames.map((frame) => frame.index)).toEqual(
      fixture.nativeFrames.map((_frame, index) => index),
    );
    expect(fixture.privateReplies).toEqual([]);
  });

  it('sends a public prefix before completion and shares sequence numbers with speech', async () => {
    const prefix = '这是一段已经确认的结论。'.repeat(24);
    const full = prefix + '这是后续的完整说明。';
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      observed = resolve;
    });
    fixture.agentReply = full;
    fixture.requestSpeech = true;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(prefix);
      observed();
    };
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('请展开说明')))
        .expect(200)
        .expect({ op: 12 });
      await firstChunk;
      expect(fixture.replies.length).toBeGreaterThan(0);
      expect(prefix.startsWith(fixture.replies.join(''))).toBe(true);
      expect(fixture.voiceSequences).toEqual([]);
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await drain();
    expect(fixture.replies.join('')).toBe(full);
    expect(fixture.groupReplyBodies.every((body) => body.msg_type === 2)).toBe(
      true,
    );
    const sequences = [...fixture.textSequences, ...fixture.voiceSequences];
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(Math.max(...sequences)).toBeLessThanOrEqual(5);
    expect(fixture.voiceSequences).toHaveLength(1);
  });

  it('does not send a delayed suffix or revive continuation after STOP', async () => {
    const prefix = '正在返回的公开正文。'.repeat(32);
    let release!: () => void;
    fixture.agentWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observed!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      observed = resolve;
    });
    fixture.agentReply = prefix + '不应迟到发送的后缀。';
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(prefix);
      observed();
    };
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('请继续生成')))
        .expect(200);
      await firstChunk;
      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage('stop-stream', '/STOP')),
        )
        .expect(200);
      await drain();
      const delivered = [...fixture.replies];
      await Promise.resolve()
        .then(() => fixture.agentRequests[0].onContentDelta?.('迟到正文'))
        .catch(() => undefined);
      expect(fixture.replies).toEqual(delivered);
      expect(fixture.replies.at(-1)).toContain('已停止');
      expect(
        fixture.app
          .get(ReplyDeliveryService)
          .has(JSON.stringify(['group', 'group-1', 'user-1'])),
      ).toBe(false);
    } finally {
      fixture.agentWork = undefined;
      release();
    }
    await drain();
    expect(fixture.replies.join('')).not.toContain('迟到');
  });
});
