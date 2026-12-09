import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationHistoryService } from './conversation-history.service.js';
import { GroupHistoryService } from './group-history.service.js';

describe('GroupHistoryService', () => {
  let directory: string;
  let stores: Array<GroupHistoryService | ConversationHistoryService>;

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-group-history-'));
    stores = [];
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(stores.map((store) => store.onModuleDestroy()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const config = (
    groupSettings: Record<string, unknown> = {},
    appId = 'test-app',
  ) =>
    new ConfigService({
      qq: { appId },
      history: { storageDir: join(directory, 'conversations') },
      groupHistory: { storageDir: join(directory, 'groups'), ...groupSettings },
    });

  const createStore = (
    settings: Record<string, unknown> = {},
    appId?: string,
  ) => {
    const store = new GroupHistoryService(config(settings, appId));
    stores.push(store);
    return store;
  };

  it('persists real group messages with authors independently of completed conversation turns', async () => {
    const store = createStore();
    const conversation = new ConversationHistoryService(config());
    stores.push(conversation);
    const pending = store.recordMessage('group-1', {
      messageId: 'real-message',
      content: '明天在 Main Street 集合',
      authorId: 'member-2',
      authorName: '小明',
      createdAt: new Date(Date.now() - 1_000).toISOString(),
    });
    // Reads are ordered after admission of the corresponding write.
    const quoted = store.getMessage('group-1', 'real-message');
    await pending;
    expect(await quoted).toMatchObject({
      messageId: 'real-message',
      authorId: 'member-2',
      authorName: '小明',
    });
    await conversation.appendTurn('group-1:member-1', {
      messageId: 'conversation-message',
      userContent: '问机器人',
      assistantContent: '机器人答复',
    });
    await conversation.clear('group-1:member-1');

    const restarted = createStore();
    expect(
      (await restarted.search('group-1', { query: 'MAIN' })).matches,
    ).toEqual([
      expect.objectContaining({
        messageId: 'real-message',
        content: '明天在 Main Street 集合',
        authorId: 'member-2',
      }),
    ]);
    expect((await conversation.search('group-1:member-1', {})).matches).toEqual(
      [],
    );
    const [file] = await fs.readdir(join(directory, 'groups'));
    const archive = JSON.parse(
      await fs.readFile(join(directory, 'groups', file), 'utf8'),
    );
    expect(archive.version).toBe(1);
    expect(archive.messages).toHaveLength(1);
    expect(archive.turns).toBeUndefined();
  });

  it('isolates groups and applications even when message IDs repeat', async () => {
    const first = createStore();
    await first.recordMessage('group-1', {
      messageId: 'same-id',
      content: 'first group',
    });
    await first.recordMessage('group-2', {
      messageId: 'same-id',
      content: 'second group',
    });
    const otherApp = createStore({}, 'other-app');
    expect((await otherApp.search('group-1', {})).matches).toEqual([]);
    await otherApp.recordMessage('group-1', {
      messageId: 'same-id',
      content: 'other app',
    });
    expect((await first.search('group-1', {})).matches[0].content).toBe(
      'first group',
    );
    expect((await first.search('group-2', {})).matches[0].content).toBe(
      'second group',
    );
    expect((await otherApp.search('group-1', {})).matches[0].content).toBe(
      'other app',
    );
  });

  it('deduplicates repeated event IDs and excludes the current query message', async () => {
    const store = createStore();
    const first = store.recordMessage('group', {
      messageId: 'same',
      content: 'original',
    });
    const second = store.recordMessage('group', {
      messageId: 'same',
      content: 'duplicate full event',
    });
    await Promise.all([first, second]);
    await store.recordMessage('group', {
      messageId: 'current',
      content: 'what was said?',
    });
    const result = await store.search('group', { excludeMessageId: 'current' });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].content).toBe('original');
  });

  it('orders by actual message time and supports inclusive bounds and author queries', async () => {
    const now = Date.now();
    const store = createStore();
    const firstTime = new Date(now - 2_000).toISOString();
    const lastTime = new Date(now - 1_000).toISOString();
    await store.recordMessage('group', {
      messageId: 'later',
      content: 'second',
      authorName: 'Alice',
      createdAt: lastTime,
    });
    await store.recordMessage('group', {
      messageId: 'earlier',
      content: 'first',
      authorName: 'Bob',
      createdAt: firstTime,
    });
    expect(
      (await store.search('group', {})).matches.map((entry) => entry.messageId),
    ).toEqual(['later', 'earlier']);
    expect(
      (await store.search('group', { since: firstTime, until: lastTime }))
        .matches,
    ).toHaveLength(2);
    expect(
      (await store.search('group', { query: 'ALICE' })).matches[0].messageId,
    ).toBe('later');
    expect(
      (await store.search('group', { until: firstTime })).matches[0].messageId,
    ).toBe('earlier');
  });

  it('prunes expired records and caps stored messages and group files', async () => {
    const clock = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-12-09T10:00:00Z'));
    const store = createStore({
      retentionMs: 1_000,
      maxMessagesPerGroup: 2,
      maxGroups: 1,
    });
    await store.recordMessage('first', {
      messageId: 'expired',
      content: 'old',
    });
    clock.mockReturnValue(Date.parse('2026-12-09T10:00:01Z'));
    await store.recordMessage('first', { messageId: 'one', content: 'one' });
    await store.recordMessage('first', { messageId: 'two', content: 'two' });
    await store.recordMessage('first', {
      messageId: 'three',
      content: 'three',
    });
    expect(
      (await store.search('first', {})).matches.map((entry) => entry.messageId),
    ).toEqual(['three', 'two']);
    expect(await store.getMessage('first', 'expired')).toBeUndefined();
    await store.recordMessage('second', {
      messageId: 'new-group',
      content: 'new group',
    });
    expect((await store.search('first', {})).matches).toEqual([]);
    expect(await fs.readdir(join(directory, 'groups'))).toHaveLength(1);
  });

  it('bounds Unicode content and author metadata while retaining upstream truncation flags', async () => {
    const store = createStore({
      maxMessageCharacters: 100,
      maxGroupBytes: 1_400,
    });
    await store.recordMessage('group', {
      messageId: 'long',
      content: '😀'.repeat(2_000),
      authorName: '人'.repeat(400),
      authorId: 'x'.repeat(400),
      truncated: true,
    });
    const result = await store.search('group', {});
    expect(result.truncated).toBe(true);
    expect(result.matches[0].content).toMatch(/^(?:😀)*$/u);
    expect(Array.from(result.matches[0].content).length).toBeLessThanOrEqual(
      100,
    );
    expect(
      Array.from(result.matches[0].authorName!).length,
    ).toBeLessThanOrEqual(256);
    expect(result.matches[0].authorId?.length).toBeLessThanOrEqual(256);
    const [file] = await fs.readdir(join(directory, 'groups'));
    expect(
      (await fs.stat(join(directory, 'groups', file))).size,
    ).toBeLessThanOrEqual(1_400);
  });

  it('bounds queued writes and releases admission after they settle', async () => {
    const store = createStore({ maxPendingMessages: 1 });
    const first = store.recordMessage('group', {
      messageId: 'first',
      content: 'one',
    });
    await expect(
      store.recordMessage('group', { messageId: 'overflow', content: 'two' }),
    ).rejects.toThrow('queue is full');
    await first;
    await store.recordMessage('group', { messageId: 'next', content: 'three' });
    await store.drain();
    expect((await store.search('group', {})).matches).toHaveLength(2);
  });

  it('preserves a cancellation reason even while group write admission is full', async () => {
    const store = createStore({ maxPendingMessages: 1 });
    const pending = store.recordMessage('group', {
      messageId: 'first',
      content: 'one',
    });
    const controller = new AbortController();
    const reason = new DOMException('Deadline reached', 'TimeoutError');
    controller.abort(reason);
    await expect(
      store.recordMessage(
        'group',
        { messageId: 'cancelled', content: 'discard' },
        controller.signal,
      ),
    ).rejects.toBe(reason);
    await pending;
    expect((await store.search('group', {})).matches).toHaveLength(1);
  });

  it('rolls back a late committed group write after cancellation', async () => {
    const store = createStore();
    await store.recordMessage('group', {
      messageId: 'original',
      content: 'retained',
    });
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    const rename = fs.rename.bind(fs);
    const spy = jest
      .spyOn(fs, 'rename')
      .mockImplementation(async (from, to) => {
        await rename(from, to);
        controller.abort(reason);
      });
    await expect(
      store.recordMessage(
        'group',
        { messageId: 'late', content: 'discard' },
        controller.signal,
      ),
    ).rejects.toBe(reason);
    spy.mockRestore();
    expect(
      (await store.search('group', {})).matches.map((entry) => entry.messageId),
    ).toEqual(['original']);
  });

  it.each(['same', 'group-within-conversation', 'conversation-within-group'])(
    'rejects %s overlapping archive directories',
    (layout) => {
      const conversation = join(directory, 'archive');
      let group = directory;
      if (layout === 'same') {
        group = conversation;
      } else if (layout === 'group-within-conversation') {
        group = join(conversation, 'groups');
      }
      const settings = new ConfigService({
        history: { storageDir: conversation },
        groupHistory: { storageDir: group },
      });
      expect(() => new GroupHistoryService(settings)).toThrow(
        'must not overlap',
      );
      expect(() => new ConversationHistoryService(settings)).toThrow(
        'must not overlap',
      );
    },
  );

  it('surfaces corrupt group archives without returning other records', async () => {
    const store = createStore();
    await store.recordMessage('group', {
      messageId: 'one',
      content: 'original',
    });
    const [file] = await fs.readdir(join(directory, 'groups'));
    await fs.writeFile(
      join(directory, 'groups', file),
      '{"version":1,"turns":[]}',
    );
    await expect(store.search('group', {})).rejects.toThrow(
      'Invalid history archive',
    );
  });
});
