import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { ReplyDeliveryService } from '../../../src/modules/bot/replies/reply-delivery.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

describe('QQ group Markdown replies (e2e)', () => {
  const fixture = useWebhookFixture();
  const drain = () => fixture.app.get(BotEventService).onModuleDestroy();
  const key = JSON.stringify(['group', 'group-1', 'user-1']);
  const delivery = () => fixture.app.get(ReplyDeliveryService);

  it('waits for split emphasis to close and sends Markdown without replaying its published prefix', async () => {
    const opened = gate();
    const closeEmphasis = gate();
    const published = gate();
    const finish = gate();
    const emphasized = '这是需要完整展示的中文重点内容。'.repeat(16);
    const opening = `**${emphasized}`;
    const closing = '**\n\n[查看资料](';
    const linkTarget = 'https://example.com/reference)';
    fixture.agentReply = opening + closing + linkTarget;
    fixture.requestSpeech = true;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(opening);
      opened.resolve();
      await closeEmphasis.promise;
      await request.onContentDelta?.(closing);
      published.resolve();
      await finish.promise;
      await request.onContentDelta?.(linkTarget);
    };

    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('请标出重点并附资料')))
        .expect(200)
        .expect({ op: 12 });
      await opened.promise;
      expect(fixture.groupReplyBodies).toEqual([]);
      closeEmphasis.resolve();
      await published.promise;
      expect(fixture.groupReplyBodies.length).toBeGreaterThan(0);
      expect(fixture.groupReplyBodies[0]).toMatchObject({
        msg_type: 2,
        markdown: { content: expect.stringContaining(`**${emphasized}**`) },
      });
      expect(fixture.replies.join('')).not.toContain('[查看资料](');
      expect(fixture.voiceSequences).toEqual([]);
    } finally {
      closeEmphasis.resolve();
      finish.resolve();
    }

    await drain();
    expect(fixture.replies.join('')).toBe(fixture.agentReply);
    expect(fixture.groupReplyBodies.every((body) => body.msg_type === 2)).toBe(
      true,
    );
    expect(fixture.replies.join('')).toContain(
      '[查看资料](https://example.com/reference)',
    );
    const sequences = [...fixture.textSequences, ...fixture.voiceSequences];
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(Math.max(...sequences)).toBeLessThanOrEqual(5);
    expect(fixture.voiceSequences).toHaveLength(1);
  });

  it('keeps fenced source lines complete and Markdown formatted across quota pages and MORE', async () => {
    const lines = Array.from(
      { length: 320 },
      (_, index) =>
        `const value${String(index).padStart(3, '0')} = '${index}';`,
    );
    fixture.agentReply = `\`\`\`ts\n${lines.join('\n')}\n\`\`\``;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(fixture.agentReply);
    };

    await fixture
      .signedPost(JSON.stringify(fixture.payload('请给出完整代码')))
      .expect(200);
    await drain();
    expect(delivery().has(key)).toBe(true);
    expect(fixture.replies.at(-1)).toContain('/MORE');

    for (let page = 1; page <= 4 && delivery().has(key); page += 1) {
      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage(`code-more-${page}`, '/MORE')),
        )
        .expect(200);
      await drain();
    }

    expect(delivery().has(key)).toBe(false);
    const code = fixture.groupReplyBodies.filter((body) => body.msg_type === 2);
    expect(code.length).toBeGreaterThan(5);
    const restored: string[] = [];
    for (const body of code) {
      const content = body.markdown?.content ?? '';
      expect(content).toMatch(/^```ts\n[\s\S]*\n```$/u);
      restored.push(...content.split('\n').slice(1, -1).filter(Boolean));
      expect(body.msg_seq).toBeGreaterThanOrEqual(1);
      expect(body.msg_seq).toBeLessThanOrEqual(5);
    }
    expect(restored).toEqual(lines);
    expect(fixture.agentMessages).toHaveLength(1);
    const continued = code.filter((body) =>
      body.msg_id.startsWith('code-more-'),
    );
    expect(continued.length).toBeGreaterThan(0);
    expect(continued.every((body) => !!body.markdown?.content)).toBe(true);
  });

  it('retains unsent Markdown after a delivery failure and continues without rerunning the Agent', async () => {
    fixture.agentReply = Array.from(
      { length: 12 },
      (_, index) =>
        `**第 ${index + 1} 条结论：${'请保留原始强调格式。'.repeat(16)}**\n\n`,
    ).join('');
    fixture.failReplySequence = 2;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(fixture.agentReply);
    };
    await fixture
      .signedPost(JSON.stringify(fixture.payload('请给出分项结论')))
      .expect(200);
    await drain();
    expect(fixture.failReplySequence).toBeUndefined();
    expect(fixture.groupReplyBodies.length).toBeGreaterThan(0);
    expect(delivery().has(key)).toBe(true);
    const delivered = fixture.groupReplyBodies.length;

    await fixture
      .signedPost(JSON.stringify(fixture.payload('请给出分项结论')))
      .expect(200);
    await drain();
    expect(fixture.agentMessages).toHaveLength(1);
    expect(fixture.groupReplyBodies).toHaveLength(delivered);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('markdown-retry', '/MORE')),
      )
      .expect(200);
    await drain();

    expect(fixture.replies.join('')).toBe(fixture.agentReply);
    expect(fixture.groupReplyBodies.slice(delivered)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          msg_type: 2,
          msg_id: 'markdown-retry',
          markdown: { content: expect.any(String) },
        }),
      ]),
    );
    expect(fixture.groupReplyBodies.every((body) => body.msg_type === 2)).toBe(
      true,
    );
    expect(delivery().has(key)).toBe(false);
  });

  it('discards an unfinished Markdown buffer after STOP without publishing a late closing delta', async () => {
    const opened = gate();
    const finish = gate();
    const opening = `**${'停止后不应发出的重点。'.repeat(24)}`;
    fixture.agentReply = `${opening}**`;
    fixture.agentStream = async (request) => {
      await request.onRoundStart?.();
      await request.onContentDelta?.(opening);
      opened.resolve();
      await finish.promise;
    };

    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload('请生成重点')))
        .expect(200);
      await opened.promise;
      expect(fixture.groupReplyBodies).toEqual([]);
      await fixture
        .signedPost(
          JSON.stringify(fixture.groupMessage('markdown-stop', '/STOP')),
        )
        .expect(200);
      await drain();
      const delivered = [...fixture.replies];
      await Promise.resolve()
        .then(() => fixture.agentRequests[0].onContentDelta?.('**迟到内容'))
        .catch(() => undefined);
      expect(fixture.replies).toEqual(delivered);
      expect(fixture.replies.at(-1)).toContain('已停止');
      expect(delivery().has(key)).toBe(false);
    } finally {
      finish.resolve();
    }
    await drain();
    expect(fixture.replies.join('')).not.toContain('停止后不应发出的重点');
    expect(fixture.replies.join('')).not.toContain('迟到内容');
  });
});
