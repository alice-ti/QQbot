import { isAbsolute, relative, sep } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { resolveHistoryStoragePath } from '../../history/storage/history-storage-path.js';

export interface MemoryCheckpointSettings {
  storageDir: string;
  maxBytes: number;
  maxMessages: number;
  maxSessions: number;
  idleTimeoutMs: number;
  protectedDirectories: string[];
}

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    !path ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
  );
}

function directory(
  config: ConfigService,
  key: string,
  fallback: string,
): string {
  const value = config.get<unknown>(key) ?? fallback;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${key} must be a non-empty path`);
  }
  return resolveHistoryStoragePath(value);
}

function positive(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const value = config.get<unknown>(key) ?? fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return value;
}

export function resolveMemoryCheckpointSettings(
  config: ConfigService,
): MemoryCheckpointSettings {
  const storageDir = directory(
    config,
    'memory.storageDir',
    'qq-bot-data/memory',
  );
  const protectedDirectories = [
    resolveHistoryStoragePath('uploads'),
    directory(config, 'history.storageDir', 'qq-bot-data/history'),
    directory(config, 'groupHistory.storageDir', 'qq-bot-data/group-history'),
  ];
  assertPrivateMemoryCheckpointDirectory(storageDir, protectedDirectories);
  return {
    storageDir,
    maxBytes: positive(config, 'memory.maxCheckpointBytes', 4 * 1024 * 1024),
    maxMessages: positive(config, 'memory.maxMessages', 200),
    maxSessions: positive(config, 'memory.maxSessions', 1_000),
    idleTimeoutMs: positive(config, 'memory.idleTimeoutMs', 30 * 60 * 1_000),
    protectedDirectories,
  };
}

export function assertPrivateMemoryCheckpointDirectory(
  storageDir: string,
  protectedDirectories: string[],
): void {
  if (
    protectedDirectories.some(
      (path) =>
        containsPath(path, storageDir) || containsPath(storageDir, path),
    )
  ) {
    throw new Error(
      'memory.storageDir must not overlap public uploads or history archives',
    );
  }
}
