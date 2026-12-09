import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationHistoryService } from './conversation-history.service.js';
import type { HistoryTurnInput } from './conversation-history.service.js';

describe('ConversationHistoryService', () => {
  let directory: string;
  let services: ConversationHistoryService[];

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-history-test-'));
    services = [];
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(services.map((service) => service.onModuleDestroy()));
    await fs.rm(directory, { recursive: true, force: true });
  });

  const createService = (settings: Record<string, unknown> = {}) => {
    const service = new ConversationHistoryService(
      new ConfigService({ history: { storageDir: directory, ...settings } }),
    );
    services.push(service);
    return service;
  };

  const turn = (
    messageId: string,
    userContent = `question ${messageId}`,
    assistantContent = `answer ${messageId}`,
  ): HistoryTurnInput => ({ messageId, userContent, assistantContent });

  it('keeps the directory lazy and persists paired turns across service restarts', async () => {
    const storage = join(directory, 'archive');
    const service = createService({ storageDir: storage });
    await service.onModuleInit();
    await expect(fs.stat(storage)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(service.search('group:user', {})).resolves.toEqual({
      matches: [],
      truncated: false,
    });
    await expect(fs.stat(storage)).rejects.toMatchObject({ code: 'ENOENT' });

    await service.appendTurn(
      'group:user',
      turn('message-1', '地址是哪里', 'Use Main Street'),
    );
    const restarted = createService({ storageDir: storage });
    const result = await restarted.search('group:user', { query: 'MAIN' });

    expect(result).toEqual({
      matches: [
        expect.objectContaining(
          turn('message-1', '地址是哪里', 'Use Main Street'),
        ),
      ],
      truncated: false,
    });
    expect(result.matches[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await fs.readdir(storage)).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
    ]);
  });

  it('matches question or answer text within inclusive time bounds and returns newest first', async () => {
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-12-01T10:00:00Z'));
    const service = createService();
    await service.appendTurn(
      'session',
      turn('first', 'Blue theme', 'Confirmed'),
    );
    now.mockReturnValue(Date.parse('2026-12-01T11:00:00Z'));
    await service.appendTurn(
      'session',
      turn('second', 'Which theme?', 'BLUE again'),
    );
    now.mockReturnValue(Date.parse('2026-12-01T12:00:00Z'));
    await service.appendTurn(
      'session',
      turn('third', 'Green theme', 'Confirmed'),
    );

    const matches = await service.search('session', {
      query: 'blue',
      since: '2026-12-01T10:00:00Z',
      until: '2026-12-01T11:00:00Z',
    });

    expect(matches.matches.map((match) => match.messageId)).toEqual([
      'second',
      'first',
    ]);
    expect(
      (
        await service.search('session', { since: '2026-12-01T11:30:00Z' })
      ).matches.map((match) => match.messageId),
    ).toEqual(['third']);
  });

  it('isolates exact session keys for members, groups, and private chats', async () => {
    const service = createService();
    const sessions = [
      'qqbot:app:group:group-1:user:user-1',
      'qqbot:app:group:group-1:user:user-2',
      'qqbot:app:group:group-2:user:user-1',
      'qqbot:app:user:user-1',
    ];
    await Promise.all(
      sessions.map((session, index) =>
        service.appendTurn(
          session,
          turn(`message-${index}`, 'shared keyword', `answer-${index}`),
        ),
      ),
    );

    for (const [index, session] of sessions.entries()) {
      const result = await service.search(session, { query: 'keyword' });
      expect(result.matches.map((match) => match.messageId)).toEqual([
        `message-${index}`,
      ]);
    }
  });

  it('deduplicates retried message IDs without replacing the original turn', async () => {
    const service = createService();
    await Promise.all([
      service.appendTurn('session', turn('retry', 'original', 'first answer')),
      service.appendTurn('session', turn('retry', 'modified', 'second answer')),
    ]);

    const result = await service.search('session', {});
    expect(result.matches).toEqual([
      expect.objectContaining(turn('retry', 'original', 'first answer')),
    ]);
  });

  it('limits recent searches and signals omitted matching records', async () => {
    const service = createService();
    for (let index = 0; index < 12; index += 1) {
      await service.appendTurn('session', turn(`message-${index}`));
    }

    const recent = await service.search('session', {});
    expect(recent.matches).toHaveLength(5);
    expect(recent.matches[0].messageId).toBe('message-11');
    expect(recent.truncated).toBe(true);
    const capped = await service.search('session', { limit: 100 });
    expect(capped.matches).toHaveLength(10);
    expect(capped.truncated).toBe(true);
  });

  it('serializes append and clear so cleared history cannot reappear after restart', async () => {
    const service = createService();
    const append = service.appendTurn('session', turn('before-clear'));
    const clear = service.clear('session');
    await Promise.all([append, clear]);

    expect((await createService().search('session', {})).matches).toEqual([]);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it.each(['AbortError', 'TimeoutError'])(
    'rolls back a late committed append and preserves the exact %s reason',
    async (errorName) => {
      const service = createService();
      await service.appendTurn('session', turn('original'));
      const controller = new AbortController();
      const reason = new DOMException('Cancelled', errorName);
      const rename = fs.rename.bind(fs);
      const spy = jest
        .spyOn(fs, 'rename')
        .mockImplementation(async (from, to) => {
          await rename(from, to);
          controller.abort(reason);
        });

      await expect(
        service.appendTurn('session', turn('late'), controller.signal),
      ).rejects.toBe(reason);
      spy.mockRestore();

      expect(
        (await service.search('session', {})).matches.map(
          (match) => match.messageId,
        ),
      ).toEqual(['original']);
      expect(
        (await fs.readdir(directory)).every((name) => name.endsWith('.json')),
      ).toBe(true);
    },
  );

  it('removes a cancelled first write and prevents queued cancelled work from restoring cleared data', async () => {
    const service = createService();
    const controller = new AbortController();
    const reason = new DOMException('Stopped', 'AbortError');
    const rename = fs.rename.bind(fs);
    const spy = jest
      .spyOn(fs, 'rename')
      .mockImplementationOnce(async (from, to) => {
        await rename(from, to);
        controller.abort(reason);
      });
    const appended = service.appendTurn(
      'session',
      turn('cancelled'),
      controller.signal,
    );
    const cleared = service.clear('session');

    await expect(appended).rejects.toBe(reason);
    await cleared;
    spy.mockRestore();

    const alreadyCancelled = new AbortController();
    alreadyCancelled.abort(reason);
    await expect(
      service.appendTurn('session', turn('queued'), alreadyCancelled.signal),
    ).rejects.toBe(reason);
    expect((await createService().search('session', {})).matches).toEqual([]);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('prunes expired turns from active files and removes expired files on startup', async () => {
    const origin = Date.parse('2026-12-01T10:00:00Z');
    const now = jest.spyOn(Date, 'now').mockReturnValue(origin);
    const service = createService({ retentionMs: 1_000 });
    await service.appendTurn('active', turn('old'));
    await service.appendTurn('expired', turn('expired'));
    now.mockReturnValue(origin + 500);
    await service.appendTurn('active', turn('fresh'));
    now.mockReturnValue(origin + 1_000);

    const restarted = createService({ retentionMs: 1_000 });
    await restarted.onModuleInit();

    expect(
      (await restarted.search('active', {})).matches.map(
        (match) => match.messageId,
      ),
    ).toEqual(['fresh']);
    expect((await restarted.search('expired', {})).matches).toEqual([]);
    const files = await fs.readdir(directory);
    expect(files).toHaveLength(1);
    expect(await fs.readFile(join(directory, files[0]), 'utf8')).not.toContain(
      '"messageId":"old"',
    );
  });

  it('bounds stored turns and evicts the oldest session while retaining a new session', async () => {
    const service = createService({ maxTurnsPerSession: 2, maxSessions: 1 });
    await service.appendTurn('first', turn('one'));
    await service.appendTurn('first', turn('two'));
    await service.appendTurn('first', turn('three'));
    expect(
      (await service.search('first', {})).matches.map(
        (match) => match.messageId,
      ),
    ).toEqual(['three', 'two']);

    await service.appendTurn('second', turn('new'));

    expect((await service.search('first', {})).matches).toEqual([]);
    expect(
      (await createService({ maxSessions: 1 }).search('second', {})).matches[0]
        .messageId,
    ).toBe('new');
    expect(await fs.readdir(directory)).toHaveLength(1);
  });

  it('limits archive bytes and flags Unicode-safe content truncation', async () => {
    const service = createService({
      maxSessionBytes: 450,
      maxMessageCharacters: 100,
    });
    await service.appendTurn(
      'session',
      turn('long', '😀'.repeat(1_000), '答'.repeat(1_000)),
    );

    const result = await service.search('session', {});
    expect(result.truncated).toBe(true);
    expect(result.matches[0].truncated).toBe(true);
    expect(
      Array.from(result.matches[0].userContent).length,
    ).toBeLessThanOrEqual(100);
    expect(result.matches[0].userContent).toMatch(/^(?:😀)*$/u);
    const [file] = await fs.readdir(directory);
    expect((await fs.stat(join(directory, file))).size).toBeLessThanOrEqual(
      450,
    );
  });

  it('rejects corrupt archives without silently replacing their data', async () => {
    const service = createService();
    await service.appendTurn('session', turn('original'));
    const [file] = await fs.readdir(directory);
    const path = join(directory, file);
    const invalid = '{"version":2,"turns":[]}';
    await fs.writeFile(path, invalid);

    await expect(service.search('session', {})).rejects.toThrow(
      'Invalid history archive',
    );
    await expect(service.appendTurn('session', turn('new'))).rejects.toThrow(
      'Invalid history archive',
    );
    expect(await fs.readFile(path, 'utf8')).toBe(invalid);
  });

  it('rejects oversized archives before reading their contents', async () => {
    const service = createService({ maxSessionBytes: 450 });
    await service.appendTurn('session', turn('original'));
    const [file] = await fs.readdir(directory);
    await fs.writeFile(join(directory, file), 'x'.repeat(1_000));

    await expect(service.search('session', {})).rejects.toThrow(
      'storage limit',
    );
  });

  it('propagates filesystem failures without creating a replacement archive', async () => {
    const path = join(directory, 'not-a-directory');
    await fs.writeFile(path, 'existing file');
    const service = createService({ storageDir: path });

    await expect(
      service.appendTurn('session', turn('new')),
    ).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(await fs.readFile(path, 'utf8')).toBe('existing file');
  });

  it.each([
    { since: 'yesterday' },
    { since: '2026-12-02', until: '2026-12-01' },
    { limit: 0 },
    { limit: 1.5 },
  ])('rejects invalid search input %p', async (request) => {
    await expect(createService().search('session', request)).rejects.toThrow();
  });

  it.each([
    { retentionMs: 0 },
    { maxTurnsPerSession: -1 },
    { maxSessions: Infinity },
    { maxSessionBytes: 1.5 },
    { maxMessageCharacters: NaN },
    { storageDir: '' },
    { storageDir: 'uploads/history' },
  ])('rejects invalid history configuration %p', (settings) => {
    expect(() => createService(settings)).toThrow('history.');
  });
});
