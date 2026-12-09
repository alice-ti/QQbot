import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { ConversationMemoryCheckpointService } from '../conversation-memory-checkpoint.service.js';
import { ConversationMemoryService } from '../conversation-memory.service.js';
import type { MemoryCheckpoint } from '../memory-checkpoint.records.js';

export function checkpoint(
  content = 'saved answer',
  lastAccess = Date.now(),
): MemoryCheckpoint {
  return {
    version: 1,
    lastAccess,
    summary: 'confirmed facts',
    messages: [
      { role: 'user', content: 'saved question' },
      { role: 'assistant', content },
    ],
  };
}

export function checkpointPath(directory: string, sessionKey: string): string {
  const hash = createHash('sha256').update(sessionKey).digest('hex');
  return join(directory, `${hash}.json`);
}

export function createCheckpointServices(
  directory: string,
  settings: Record<string, unknown> = {},
) {
  const config = new ConfigService({
    memory: { storageDir: directory, ...settings },
  });
  const store = new ConversationMemoryCheckpointService(config);
  const memory = new ConversationMemoryService(config, store);
  return { store, memory, config };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
