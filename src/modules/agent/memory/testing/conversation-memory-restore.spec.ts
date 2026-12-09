import { jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationMemoryService } from '../conversation-memory.service.js';
import type { ConversationMemoryCheckpointService } from '../conversation-memory-checkpoint.service.js';
import type { MemoryCheckpoint } from '../memory-checkpoint.records.js';
import {
  checkpoint,
  createCheckpointServices,
  deferred,
} from './memory-checkpoint.fixture.js';

describe('ConversationMemoryService checkpoints', () => {
  let directory: string;
  let memories: ConversationMemoryService[];

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'qq-memory-restore-'));
    memories = [];
  });

  afterEach(async () => {
    await Promise.all(memories.map((memory) => memory.onModuleDestroy()));
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const createServices = (settings: Record<string, unknown> = {}) => {
    const services = createCheckpointServices(directory, settings);
    memories.push(services.memory);
    return services;
  };

  const createDelayedRestore = () => {
    const pending = deferred<MemoryCheckpoint>();
    const store = {
      read: jest.fn(async () => pending.promise),
      write: jest.fn(async () => {}),
      clear: jest.fn(async () => {}),
      flush: jest.fn(async () => {}),
    };
    const memory = new ConversationMemoryService(
      new ConfigService(),
      store as unknown as ConversationMemoryCheckpointService,
    );
    memories.push(memory);
    return { memory, store, pending };
  };

  it('restores the rolling summary and recent completed conversation after restart', async () => {
    const first = createServices();
    const value = checkpoint();
    first.memory.compact('group:one:user:a', value.summary, value.messages);
    await first.memory.flush();
    const restarted = createServices();

    await restarted.memory.restore('group:one:user:a');

    expect(restarted.memory.get('group:one:user:a')).toEqual({
      summary: value.summary,
      messages: value.messages,
    });
    expect(restarted.memory.get('group:two:user:a').messages).toEqual([]);
  });

  it('does not restore an idle-expired checkpoint or reset its original access time', async () => {
    const now = Date.now();
    const time = jest.spyOn(Date, 'now').mockReturnValue(now);
    const { memory, store } = createServices({ idleTimeoutMs: 1_000 });
    await store.write('session', checkpoint('old answer', now - 900));
    await memory.restore('session');
    time.mockReturnValue(now + 200);

    expect(memory.get('session').messages).toEqual([]);
    await memory.flush();
    await expect(store.read('session')).resolves.toBeUndefined();
  });

  it('rejects future-dated checkpoints instead of extending their lifetime', async () => {
    const { memory, store } = createServices();
    await store.write('session', checkpoint('future', Date.now() + 60_000));

    await memory.restore('session');

    expect(memory.get('session').messages).toEqual([]);
    await memory.flush();
    await expect(store.read('session')).resolves.toBeUndefined();
  });

  it('keeps clear ordered after earlier saves so a restart cannot revive the session', async () => {
    const { memory } = createServices();
    memory.append('session', ...checkpoint().messages);
    memory.clear('session');
    await memory.flush();
    const restarted = createServices();

    await restarted.memory.restore('session');

    expect(restarted.memory.get('session').messages).toEqual([]);
  });

  it('does not resurrect a checkpoint whose read finishes after clear', async () => {
    const { memory, pending, store } = createDelayedRestore();
    const restoring = memory.restore('session');
    memory.clear('session');
    pending.resolve(checkpoint());
    await restoring;

    expect(memory.get('session').messages).toEqual([]);
    expect(store.clear).toHaveBeenCalledWith('session');
    expect(store.write).not.toHaveBeenCalled();
  });

  it('does not overwrite a newer append when an earlier read finishes late', async () => {
    const { memory, pending } = createDelayedRestore();
    const restoring = memory.restore('session');
    memory.append('session', { role: 'user', content: 'new question' });
    pending.resolve(checkpoint('old answer'));
    await restoring;

    expect(memory.get('session')).toEqual({
      summary: undefined,
      messages: [{ role: 'user', content: 'new question' }],
    });
  });

  it('preserves cancellation and discards a late checkpoint', async () => {
    const { memory, pending } = createDelayedRestore();
    const controller = new AbortController();
    const restoring = memory.restore('session', controller.signal);
    const reason = new DOMException('Stopped', 'AbortError');
    const rejected = expect(restoring).rejects.toBe(reason);
    controller.abort(reason);
    pending.resolve(checkpoint());
    await rejected;

    expect(memory.get('session').messages).toEqual([]);
  });

  it('restores only the configured recent message and active session capacity', async () => {
    const { store } = createServices();
    const now = Date.now();
    await store.write('older', checkpoint('older answer', now - 100));
    await store.write('newer', checkpoint('newer answer', now));
    const limited = createServices({ maxMessages: 1, maxSessions: 1 });

    await limited.memory.restore('older');
    await limited.memory.restore('newer');

    expect(limited.memory.get('newer').messages).toEqual([
      { role: 'assistant', content: 'newer answer' },
    ]);
    expect(limited.memory.get('older').messages).toEqual([]);
    await limited.memory.flush();
    await expect(limited.store.read('older')).resolves.toBeUndefined();
  });

  it('persists only final user and assistant text without tools or reasoning fields', async () => {
    const { memory, store } = createServices();
    const answer = {
      role: 'assistant' as const,
      content: 'final answer',
      reasoning_content: 'private intermediate reasoning',
    };
    memory.append(
      'session',
      { role: 'system', content: 'instructions' },
      { role: 'user', content: 'question' },
      { role: 'assistant', content: null, tool_calls: [] },
      { role: 'tool', content: 'tool output', tool_call_id: 'tool-1' },
      answer,
    );
    await memory.flush();

    expect((await store.read('session'))?.messages).toEqual([
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'final answer' },
    ]);
  });

  it('keeps direct construction without a store entirely in memory', async () => {
    const memory = new ConversationMemoryService(new ConfigService());
    memories.push(memory);
    memory.append('session', ...checkpoint().messages);

    await memory.restore('session');
    await memory.flush();

    expect(memory.get('session').messages).toEqual(checkpoint().messages);
    expect(await fs.readdir(directory)).toEqual([]);
  });
});
