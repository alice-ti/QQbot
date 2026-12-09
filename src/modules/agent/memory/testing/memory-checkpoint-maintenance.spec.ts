import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkpoint,
  checkpointPath,
  createCheckpointServices,
  deferred,
} from './memory-checkpoint.fixture.js';
import type { ConversationMemoryCheckpointService } from '../conversation-memory-checkpoint.service.js';

describe('memory checkpoint disk maintenance', () => {
  let directory: string;
  let stores: ConversationMemoryCheckpointService[];
  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-memory-maintenance-'));
    stores = [];
  });
  afterEach(async () => {
    await Promise.all(stores.map((store) => store.onModuleDestroy()));
    jest.restoreAllMocks();
    jest.useRealTimers();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const createStore = (settings: Record<string, unknown> = {}) => {
    const { store } = createCheckpointServices(directory, settings);
    stores.push(store);
    return store;
  };

  it('keeps disk capacity bounded across restarts and different session batches without scanning each write', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    const first = createStore({ maxSessions: 2 });
    await first.write('old-one', checkpoint('old one', now - 200));
    await first.write('old-two', checkpoint('old two', now - 100));
    await first.onModuleDestroy();
    const restarted = createStore({ maxSessions: 2 });
    await restarted.onModuleInit();
    const listing = jest.spyOn(fs, 'readdir');
    await restarted.write('new-one', checkpoint('new one', now - 50));
    await restarted.write('new-two', checkpoint('new two', now));
    expect(listing).not.toHaveBeenCalled();
    listing.mockRestore();
    expect((await fs.readdir(directory)).sort()).toEqual(
      [
        checkpointPath(directory, 'new-one').slice(directory.length + 1),
        checkpointPath(directory, 'new-two').slice(directory.length + 1),
      ].sort(),
    );
    expect(await restarted.read('old-one')).toBeUndefined();
    expect(await restarted.read('old-two')).toBeUndefined();
  });

  it('cleans unvisited expired records on startup using their original timestamp while preserving unknown files', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    await fs.writeFile(
      checkpointPath(directory, 'expired'),
      JSON.stringify(checkpoint('expired', now - 1001)),
    );
    await fs.writeFile(
      checkpointPath(directory, 'boundary'),
      JSON.stringify(checkpoint('active boundary', now - 1000)),
    );
    const unknown = join(directory, 'notes.json');
    const temporary = `${checkpointPath(directory, 'partial')}.temporary.tmp`;
    const nested = checkpointPath(directory, 'directory');
    await fs.writeFile(unknown, 'do not remove');
    await fs.writeFile(temporary, 'do not remove');
    await fs.mkdir(nested);
    const store = createStore({ idleTimeoutMs: 1000 });
    await store.onModuleInit();
    expect(await store.read('expired')).toBeUndefined();
    expect((await store.read('boundary'))?.messages[1].content).toBe(
      'active boundary',
    );
    expect(await fs.readFile(unknown, 'utf8')).toBe('do not remove');
    expect(await fs.readFile(temporary, 'utf8')).toBe('do not remove');
    expect((await fs.stat(nested)).isDirectory()).toBe(true);
  });

  it('periodically removes unvisited expired checkpoints and closes its timer on shutdown', async () => {
    jest.useFakeTimers();
    const store = createStore({ idleTimeoutMs: 1000 });
    await store.write('session', checkpoint());
    await store.onModuleInit();
    await jest.advanceTimersByTimeAsync(2000);
    await store.flush();
    expect(await store.read('session')).toBeUndefined();
    await store.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not create a missing directory just to perform startup maintenance', async () => {
    const lazy = join(directory, 'missing');
    const store = createStore({ storageDir: lazy });
    await store.onModuleInit();
    await expect(fs.stat(lazy)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps maintenance ordered with blocked replacement, clear, and a new snapshot', async () => {
    jest.useFakeTimers();
    const store = createStore({ idleTimeoutMs: 1000 });
    await store.write('session', checkpoint('old'));
    await store.onModuleInit();
    const started = deferred<void>();
    const release = deferred<void>();
    const rename = fs.rename.bind(fs);
    jest.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      started.resolve();
      await release.promise;
      await rename(from, to);
    });
    const writing = store.write('session', checkpoint('middle'));
    await started.promise;
    await jest.advanceTimersByTimeAsync(1000);
    const clearing = store.clear('session');
    const fresh = store.write('session', checkpoint('fresh'));
    release.resolve();
    await Promise.all([writing, clearing, fresh]);
    expect((await store.read('session'))?.messages[1].content).toBe('fresh');
    expect(await fs.readdir(directory)).toHaveLength(1);
  });

  it('skips symlinks named like its own checkpoints without touching their targets', async () => {
    const target = join(directory, 'external-target');
    const link = checkpointPath(directory, 'linked');
    await fs.writeFile(target, 'private target');
    try {
      await fs.symlink(target, link);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      // Windows may not grant the developer-mode symlink privilege. Exercise
      // the same lstat branch without altering any real target in that case.
      await fs.writeFile(link, 'link placeholder');
      const lstat = fs.lstat.bind(fs);
      jest.spyOn(fs, 'lstat').mockImplementation(async (path, options) => {
        const stat = await lstat(path, options as never);
        if (path === link) stat.isSymbolicLink = () => true;
        return stat;
      });
    }
    const store = createStore();
    await store.onModuleInit();
    expect(await fs.readFile(target, 'utf8')).toBe('private target');
    await expect(fs.lstat(link)).resolves.toBeDefined();
  });
});
