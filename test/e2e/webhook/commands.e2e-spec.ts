import { AgentToolRegistryService } from '../../../src/modules/agent/tools/agent-tool-registry.service.js';
import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it('/TTS keeps ACK fast while the fixed command is running', async () => {
    const content = '/TTS hello';
    let release: () => void;
    fixture.commandWork = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.commandStarted = resolve;
    });
    try {
      await fixture
        .signedPost(JSON.stringify(fixture.payload(content)))
        .timeout({ response: 2000, deadline: 4000 })
        .expect(200)
        .expect({ op: 12 });
      await started;
      expect(fixture.commands).toEqual([content]);
      expect(fixture.agentMessages).toEqual([]);
    } finally {
      release();
    }
  });

  it.each(['/TTSX hello', '/UNKNOWN hello'])(
    'passes unrecognized commands to the Agent: %s',
    async (content) => {
      await fixture
        .signedPost(JSON.stringify(fixture.payload(content)))
        .expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();

      expect(fixture.commands).toEqual([]);
      expect(fixture.agentMessages).toEqual([content]);
    },
  );

  it('waits for persisted history deletion before confirming a reset', async () => {
    let resolveClear!: () => void;
    fixture.clearWork = new Promise<void>((resolve) => {
      resolveClear = resolve;
    });
    const started = new Promise<void>((resolve) => {
      fixture.clearStarted = resolve;
    });

    await fixture
      .signedPost(JSON.stringify(fixture.payload('/CLEAR')))
      .expect(200);
    await started;
    expect(fixture.replies).toEqual([]);
    resolveClear();
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.replies).toEqual([
      '已清空当前会话记忆，接下来会从新的对话开始。',
    ]);
    expect(fixture.agentMessages).toEqual([]);
  });

  it('returns local group and private help without invoking the Agent', async () => {
    expect(
      fixture.app
        .get(AgentToolRegistryService)
        .getDefinitions()
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([
      'read_tool_result',
      'search_history',
      'text_to_speech',
      'web_fetch',
      'web_search',
    ]);
    await fixture
      .signedPost(JSON.stringify(fixture.payload('/help')))
      .expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.privateMessage('help-private', '/HeLp')),
      )
      .expect(200)
      .expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual([]);
    expect(fixture.commands).toEqual([]);
    expect(fixture.replies[0]).toContain('/TTS');
    expect(fixture.replies[0]).toContain('/STOP');
    expect(fixture.privateReplies[0].content).toContain('/HELP');
    expect(fixture.privateReplies[0].content).not.toContain('/TTS');
    expect(fixture.privateReplies[0].content).toContain('私聊暂不支持语音回复');
  });

  it.each(['/HELPX', '/STOPX'])(
    'treats a command prefix as ordinary text: %s',
    async (content) => {
      await fixture
        .signedPost(JSON.stringify(fixture.payload(content)))
        .expect(200);
      await fixture.app.get(BotEventService).onModuleDestroy();
      expect(fixture.agentMessages).toEqual([content]);
    },
  );
});
