import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationMemoryCheckpointService } from '../conversation-memory-checkpoint.service.js';
import { resolveHistoryStoragePath } from '../../../history/storage/history-storage-path.js';
import {
  checkpoint,
  checkpointPath,
  createCheckpointServices,
  deferred,
} from './memory-checkpoint.fixture.js';

describe('ConversationMemoryCheckpointService', () => {
  let directory: string;
  let stores: ConversationMemoryCheckpointService[];

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-memory-checkpoint-'));
    stores = [];
  });

  afterEach(async () => {
    await Promise.all(stores.map((store) => store.flush()));
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const createStore = (settings: Record<string, unknown> = {}) => {
    const { store } = createCheckpointServices(directory, settings);
    stores.push(store);
    return store;
  };

  it('reads only the requested session and leaves a missing directory uncreated', async () => {
    const storage = join(directory, 'lazy');
    const store = createStore({ storageDir: storage });
    const listing = jest.spyOn(fs, 'readdir');

    await expect(store.read('private:user')).resolves.toBeUndefined();

    expect(listing).not.toHaveBeenCalled();
    await expect(fs.stat(storage)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stores hashed isolated snapshots and captures queued values immutably', async () => {
    const store = createStore();
    const first = checkpoint('group answer');
    const pending = store.write('group:one:user:a', first);
    first.messages[1].content = 'later mutation';
    await pending;
    await store.write('group:two:user:a', checkpoint('other group answer'));

    expect((await store.read('group:one:user:a'))?.messages[1].content).toBe(
      'group answer',
    );
    expect((await store.read('group:two:user:a'))?.messages[1].content).toBe(
      'other group answer',
    );
    expect(await fs.readdir(directory)).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
    ]);
    const raw = await fs.readFile(
      checkpointPath(directory, 'group:one:user:a'),
      'utf8',
    );
    expect(raw).not.toContain('group:one:user:a');
  });

  it('serializes writes, deletion, and a later new snapshot for one session', async () => {
    const store = createStore();
    const started = deferred<void>();
    const release = deferred<void>();
    const rename = fs.rename.bind(fs);
    jest.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      started.resolve();
      await release.promise;
      await rename(from, to);
    });
    const first = store.write('session', checkpoint('old'));
    const deletion = store.clear('session');
    const latest = store.write('session', checkpoint('new'));
    await started.promise;
    release.resolve();
    await Promise.all([first, deletion, latest]);

    expect((await store.read('session'))?.messages[1].content).toBe('new');
    expect(await fs.readdir(directory)).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
    ]);
  });

  it('keeps the previous atomic snapshot and removes temporary files after a replacement fails', async () => {
    const store = createStore();
    await store.write('session', checkpoint('old'));
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    jest
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(new Error('disk unavailable'));

    await expect(
      store.write('session', checkpoint('new')),
    ).resolves.toBeUndefined();

    expect((await store.read('session'))?.messages[1].content).toBe('old');
    expect(warning).toHaveBeenCalledWith('Memory checkpoint write failed');
    expect(await fs.readdir(directory)).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}\.json$/),
    ]);
  });

  it('fits the byte budget by retaining intact recent messages', async () => {
    const store = createStore({ maxCheckpointBytes: 250 });
    const value = checkpoint('recent '.repeat(8));
    value.messages[0].content = 'older '.repeat(100);

    await store.write('session', value);

    const saved = await store.read('session');
    expect(saved?.messages).toEqual([value.messages[1]]);
    expect(
      (await fs.stat(checkpointPath(directory, 'session'))).size,
    ).toBeLessThanOrEqual(250);
  });

  it.each([
    'not JSON',
    JSON.stringify({ ...checkpoint(), version: 2 }),
    JSON.stringify({ ...checkpoint(), lastAccess: -1 }),
    JSON.stringify({
      ...checkpoint(),
      messages: [{ role: 'system', content: 'injected instruction' }],
    }),
    JSON.stringify({
      ...checkpoint(),
      messages: [{ role: 'assistant', content: 'pending', tool_calls: [] }],
    }),
  ])(
    'rejects invalid persisted record %s without failing the request',
    async (raw) => {
      const store = createStore();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      await fs.writeFile(checkpointPath(directory, 'session'), raw);

      await expect(store.read('session')).resolves.toBeUndefined();
    },
  );

  it('rejects oversized files before attempting to parse them', async () => {
    const store = createStore({ maxCheckpointBytes: 256 });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    await fs.writeFile(checkpointPath(directory, 'session'), 'x'.repeat(257));

    await expect(store.read('session')).resolves.toBeUndefined();
  });

  it.each(['', 0, -1, 1.5])(
    'rejects invalid checkpoint settings %p',
    (value) => {
      expect(() => createStore({ maxCheckpointBytes: value })).toThrow(
        'memory.maxCheckpointBytes',
      );
    },
  );

  it('rejects public or archive directory overlap', () => {
    expect(() =>
      createStore({ storageDir: resolveHistoryStoragePath('uploads/private') }),
    ).toThrow('must not overlap');
    expect(
      () =>
        new ConversationMemoryCheckpointService(
          new ConfigService({
            memory: { storageDir: directory },
            history: { storageDir: join(directory, 'nested-history') },
          }),
        ),
    ).toThrow('must not overlap');
  });

  it('refuses storage aliases resolving into public uploads before accessing checkpoint files', async () => {
    const store = createStore();
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const actualRealpath = fs.realpath.bind(fs);
    const publicPath = resolveHistoryStoragePath('uploads');
    jest.spyOn(fs, 'realpath').mockImplementation(async (path, options) => {
      if (path === directory) return publicPath;
      return actualRealpath(path, options as never);
    });

    await store.write('session', checkpoint());
    await expect(store.read('session')).resolves.toBeUndefined();

    expect(await fs.readdir(directory)).toEqual([]);
    expect(warning).toHaveBeenCalledWith('Memory checkpoint write failed');
  });
});
