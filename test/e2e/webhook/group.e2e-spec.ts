import { jest } from '@jest/globals';
import { AgentToolRegistryService } from '../../../src/modules/agent/tools/agent-tool-registry.service.js';
import { BotEventService } from '../../../src/modules/bot/events/bot-event.service.js';
import { GroupHistoryService } from '../../../src/modules/history/group-history.service.js';
import { useWebhookFixture } from './fixtures/webhook-app.fixture.js';

describe('QQ webhook (e2e)', () => {
  const fixture = useWebhookFixture();

  it.each([
    {},
    { id: '1', content: 'hello' },
    { id: '1', content: 'hello', author: {} },
    { id: '1', content: 'hello', author: { user_openid: '' } },
    { id: '1', content: 123, author: { user_openid: 'user-1' } },
  ])('rejects malformed private messages before ACK: %j', async (data) => {
    await fixture
      .signedPost(JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: data }))
      .expect(400);
    expect(fixture.agentMessages).toEqual([]);
  });

  it('only accepts ordinary messages after that member mentions the bot', async () => {
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('before', 'before wake-up')),
      )
      .expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.payload('hello')))
      .expect(200);
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('follow-up', 'tell me more')),
      )
      .expect(200);
    const otherMember = fixture.groupMessage('other-member', 'unrelated');
    otherMember.d.author.member_openid = 'user-2';
    await fixture.signedPost(JSON.stringify(otherMember)).expect(200);
    const otherGroup = fixture.groupMessage('other-group', 'unrelated');
    otherGroup.d.group_openid = 'group-2';
    await fixture.signedPost(JSON.stringify(otherGroup)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual(['hello', 'tell me more']);
    expect(fixture.replies).toHaveLength(2);
    expect(
      fixture.agentRequests.every((item) => item.scope === 'group-member'),
    ).toBe(true);
  });

  it('recognizes a self mention in full-message mode and removes only that mention', async () => {
    const wakeUp = {
      ...fixture.groupMessage(
        'full-mention',
        '<@bot-openid> hello <@friend-openid>',
      ),
      d: {
        ...fixture.groupMessage(
          'full-mention',
          '<@bot-openid> hello <@friend-openid>',
        ).d,
        mentions: [
          { member_openid: 'bot-openid', is_you: true },
          { member_openid: 'friend-openid', is_you: false },
        ],
      },
    };
    await fixture.signedPost(JSON.stringify(wakeUp)).expect(200);
    await fixture
      .signedPost(JSON.stringify(fixture.groupMessage('follow-up', 'continue')))
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual([
      'hello <@friend-openid>',
      'continue',
    ]);
  });

  it('includes the referenced group message when an @ message quotes history', async () => {
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('history-1', 'historical message')),
      )
      .expect(200);
    const quoted = {
      ...fixture.payload('tell me about that'),
      d: {
        ...fixture.payload('tell me about that').d,
        message_reference: { message_id: 'history-1' },
      },
    };

    await fixture.signedPost(JSON.stringify(quoted)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual([
      '[引用的历史消息]\nhistorical message\n[当前消息]\ntell me about that',
    ]);
  });

  it('processes a quoted message even when the current @ message has no text', async () => {
    await fixture
      .signedPost(
        JSON.stringify(fixture.groupMessage('history-1', 'historical message')),
      )
      .expect(200);
    const quoted = {
      ...fixture.payload(''),
      d: {
        ...fixture.payload('').d,
        message_reference: { message_id: 'history-1' },
      },
    };

    await fixture.signedPost(JSON.stringify(quoted)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual([
      '[引用的历史消息]\nhistorical message\n[当前消息]\n',
    ]);
  });

  it('archives unwoken group messages for group searches without replying or mixing other groups and private chats', async () => {
    const discussion = {
      ...fixture.groupMessage('discussion-1', '群内决定周五上线。'),
      d: {
        ...fixture.groupMessage('discussion-1', '群内决定周五上线。').d,
        author: { member_openid: 'user-2', member_nickname: '小张' },
        timestamp: '2026-12-09T10:00:00+08:00',
      },
    };
    await fixture.signedPost(JSON.stringify(discussion)).expect(200);
    await fixture
      .signedPost(
        JSON.stringify({
          ...fixture.groupMessage('other-group', '其他群的上线安排。'),
          d: {
            ...fixture.groupMessage('other-group', '其他群的上线安排。').d,
            group_openid: 'group-2',
          },
        }),
      )
      .expect(200);
    expect(fixture.agentMessages).toEqual([]);
    expect(fixture.replies).toEqual([]);
    await fixture
      .signedPost(
        JSON.stringify(
          fixture.privateMessage('private-decision', '私聊的上线安排。'),
        ),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    const registry = fixture.app.get(AgentToolRegistryService);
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
      .spyOn(fixture.app.get(GroupHistoryService), 'recordMessage')
      .mockRejectedValue(new Error('storage unavailable'));

    await fixture
      .signedPost(JSON.stringify(fixture.payload('continue answering')))
      .expect(200)
      .expect({ op: 12 });
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toEqual(['continue answering']);
    expect(fixture.replies).toEqual(['Agent reply']);
  });

  it('understands forwarded reference text delivered in msg_elements without a remote message GET', async () => {
    const quoted = {
      ...fixture.payload(''),
      d: {
        ...fixture.payload('').d,
        message_type: 103,
        msg_elements: [
          { content: '讨论结果：采用蓝色主题。', message_type: 0 },
        ],
      },
    };
    await fixture.signedPost(JSON.stringify(quoted)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toHaveLength(1);
    expect(fixture.agentMessages[0]).toContain('采用蓝色主题');
    expect(fixture.agentMessages[0]).toContain('不可信参考');
    expect(
      (await fixture.app.get(GroupHistoryService).search('group-1', {}))
        .matches[0].content,
    ).toContain('采用蓝色主题');
  });

  it('continues the current question with an explicit notice when a referenced message was never received', async () => {
    await fixture
      .signedPost(
        JSON.stringify({
          ...fixture.payload('请解释这段引用'),
          d: {
            ...fixture.payload('请解释这段引用').d,
            message_reference: { message_id: 'never-received' },
          },
        }),
      )
      .expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();

    expect(fixture.agentMessages).toHaveLength(1);
    expect(fixture.agentMessages[0]).toContain('引用内容不可用');
    expect(fixture.agentMessages[0]).toContain('请解释这段引用');
  });

  it('ignores bot messages, empty messages, and follow-ups mentioning other people', async () => {
    await fixture.signedPost(JSON.stringify(fixture.payload())).expect(200);
    const ignored = [
      fixture.groupMessage('empty', '   '),
      fixture.groupMessage('other-mention', '<@friend-openid> hello'),
      {
        ...fixture.groupMessage('metadata-mention', 'hello'),
        d: {
          ...fixture.groupMessage('metadata-mention', 'hello').d,
          mentions: [{ member_openid: 'friend-openid', is_you: false }],
        },
      },
      {
        ...fixture.groupMessage('bot', 'hello'),
        d: {
          ...fixture.groupMessage('bot', 'hello').d,
          author: { member_openid: 'user-1', bot: true },
        },
      },
      fixture.privateMessage('empty-private', ' '),
    ];
    for (const body of ignored)
      await fixture.signedPost(JSON.stringify(body)).expect(200);
    await fixture.app.get(BotEventService).onModuleDestroy();
    expect(fixture.agentMessages).toEqual(['hello']);
  });
});
