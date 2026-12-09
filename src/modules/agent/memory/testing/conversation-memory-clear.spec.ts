import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationMemoryService } from '../conversation-memory.service.js';
import type { ConversationMemoryCheckpointService } from '../conversation-memory-checkpoint.service.js';
import {
  checkpoint,
  checkpointPath,
  createCheckpointServices,
  deferred,
} from './memory-checkpoint.fixture.js';

describe('ConversationMemoryService explicit persistent clearing', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-memory-clear-'));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('rejects failed deletion and blocks old checkpoint restoration until deletion is retried successfully', async () => {
    const { memory, store } = createCheckpointServices(directory);
    await store.write('session', checkpoint('old private answer'));
    await memory.restore('session');
    await memory.flush();
    const path = checkpointPath(directory, 'session');
    const failure = Object.assign(new Error('deletion denied'), {
      code: 'EACCES',
    });
    const remove = fs.rm;
    const deleting = jest
      .spyOn(fs, 'rm')
      .mockImplementation(async (target, options) => {
        if (target === path) throw failure;
        return remove(target, options);
      });

    await expect(memory.clearPersisted('session')).rejects.toBe(failure);
    await memory.restore('session');
    expect(memory.get('session').messages).toEqual([]);
    expect((await store.read('session'))?.messages[1].content).toBe(
      'old private answer',
    );

    deleting.mockRestore();
    await memory.clearPersisted('session');
    expect(await store.read('session')).toBeUndefined();
    await store.write('session', checkpoint('fresh answer'));
    await memory.restore('session');
    expect(memory.get('session').messages[1].content).toBe('fresh answer');
    await memory.flush();
  });

  it('does not let an earlier successful clear remove the block from a later failed clear', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const read = jest.fn(async () => checkpoint('stale'));
    const clear = jest
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const memory = new ConversationMemoryService(new ConfigService(), {
      read,
      clear,
      write: async () => {},
      flush: async () => {},
    } as unknown as ConversationMemoryCheckpointService);
    const oldClear = memory.clearPersisted('session');
    const newClear = memory.clearPersisted('session');
    first.resolve(undefined);
    await oldClear;
    const failure = new Error('later clear failed');
    const rejected = expect(newClear).rejects.toBe(failure);
    second.reject(failure);
    await rejected;
    await memory.restore('session');
    expect(read).not.toHaveBeenCalled();
    expect(memory.get('session').messages).toEqual([]);
  });

  it('expires failed-delete tokens only after the old checkpoint has also expired', async () => {
    const now = Date.now();
    const time = jest.spyOn(Date, 'now').mockReturnValue(now);
    const { memory, store } = createCheckpointServices(directory, {
      idleTimeoutMs: 1_000,
    });
    await store.write('session', checkpoint('old private answer', now));
    const path = checkpointPath(directory, 'session');
    const failure = Object.assign(new Error('deletion denied'), {
      code: 'EACCES',
    });
    const remove = fs.rm;
    jest.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (target === path) throw failure;
      return remove(target, options);
    });
    await expect(memory.clearPersisted('session')).rejects.toBe(failure);
    const read = jest.spyOn(store, 'read');

    time.mockReturnValue(now + 1_000);
    await memory.restore('session');
    expect(read).not.toHaveBeenCalled();
    time.mockReturnValue(now + 1_001);
    await memory.restore('session');
    expect(read).toHaveBeenCalledWith('session', undefined);
    expect(memory.get('session').messages).toEqual([]);
    await memory.flush();
  });

  it('keeps legacy synchronous eviction safe when background deletion fails', async () => {
    const read = jest.fn(async () => checkpoint('stale'));
    const memory = new ConversationMemoryService(new ConfigService(), {
      read,
      clear: async () => {
        throw new Error('offline storage');
      },
      write: async () => {},
      flush: async () => {},
    } as unknown as ConversationMemoryCheckpointService);
    memory.append('session', ...checkpoint().messages);
    expect(memory.clear('session')).toBeUndefined();
    expect(memory.get('session').messages).toEqual([]);
    await memory.flush();
    await memory.restore('session');
    expect(read).not.toHaveBeenCalled();
  });
});
