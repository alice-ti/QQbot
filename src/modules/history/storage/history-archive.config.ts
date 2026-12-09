import { isAbsolute, relative, sep } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type {
  ArchiveLimits,
  ArchiveOptions,
  HistoryEntry,
} from './file-history-records.js';
import { resolveHistoryStoragePath } from './history-storage-path.js';

export interface HistoryArchiveSettings extends ArchiveLimits {
  storageDir: string;
  retentionMs: number;
  maxSessions: number;
}

function configuredDirectory(
  config: ConfigService,
  namespace: ArchiveOptions<HistoryEntry>['namespace'],
): string {
  const directory =
    config.get<string>(`${namespace}.storageDir`) ??
    (namespace === 'history'
      ? 'qq-bot-data/history'
      : 'qq-bot-data/group-history');
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error(`${namespace}.storageDir must be a non-empty path`);
  }
  return resolveHistoryStoragePath(directory);
}

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    !path ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
  );
}

function positiveSetting(
  config: ConfigService,
  namespace: string,
  name: string,
  fallback: number,
): number {
  const value = config.get<number>(`${namespace}.${name}`) ?? fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${namespace}.${name} must be a positive integer`);
  }
  return value;
}

export function resolveArchiveSettings<T extends HistoryEntry>(
  config: ConfigService,
  options: ArchiveOptions<T>,
): HistoryArchiveSettings {
  const storageDir = configuredDirectory(config, options.namespace);
  if (containsPath(resolveHistoryStoragePath('uploads'), storageDir)) {
    throw new Error(
      `${options.namespace}.storageDir must be outside public uploads`,
    );
  }
  const otherNamespace =
    options.namespace === 'history' ? 'groupHistory' : 'history';
  const otherPath = configuredDirectory(config, otherNamespace);
  if (
    containsPath(storageDir, otherPath) ||
    containsPath(otherPath, storageDir)
  ) {
    throw new Error(
      'history.storageDir and groupHistory.storageDir must not overlap',
    );
  }
  return {
    storageDir,
    retentionMs: positiveSetting(
      config,
      options.namespace,
      'retentionMs',
      7 * 24 * 60 * 60_000,
    ),
    maxTurns: positiveSetting(
      config,
      options.namespace,
      options.recordLimitKey,
      options.defaultRecordLimit,
    ),
    maxSessions: positiveSetting(
      config,
      options.namespace,
      options.archiveLimitKey,
      1_000,
    ),
    maxBytes: positiveSetting(
      config,
      options.namespace,
      options.byteLimitKey,
      options.defaultByteLimit,
    ),
    maxCharacters: positiveSetting(
      config,
      options.namespace,
      'maxMessageCharacters',
      32_000,
    ),
  };
}
