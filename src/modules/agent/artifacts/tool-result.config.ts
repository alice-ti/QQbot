import { isAbsolute, relative, sep } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { resolveHistoryStoragePath } from '../../history/storage/history-storage-path.js';

export interface ToolResultSettings {
  storageDir: string;
  protectedPaths: string[];
  ttlMs: number;
  maxResultBytes: number;
  maxArtifacts: number;
  inlineCharacterLimit: number;
  previewCharacters: number;
  maxReadCharacters: number;
}

export function containsToolResultPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    !path ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
  );
}

export function assertPrivateToolResultPath(
  storageDir: string,
  protectedPaths: string[],
): void {
  if (
    protectedPaths.some(
      (path) =>
        containsToolResultPath(path, storageDir) ||
        containsToolResultPath(storageDir, path),
    )
  ) {
    throw new Error(
      'toolResults.storageDir must not overlap uploads, history, group history, or memory',
    );
  }
}

function directory(
  config: ConfigService,
  key: string,
  fallback: string,
): string {
  const value = config.get<unknown>(key);
  const path = value === undefined ? fallback : value;
  if (typeof path !== 'string' || !path.trim())
    throw new Error(`${key} must be a non-empty path`);
  return resolveHistoryStoragePath(path);
}

function positive(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const value = config.get<unknown>(`toolResults.${key}`);
  const number = value === undefined ? fallback : value;
  if (
    typeof number !== 'number' ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    throw new Error(`toolResults.${key} must be a positive integer`);
  }
  return number;
}

export function toolResultSettings(config: ConfigService): ToolResultSettings {
  const storageDir = directory(
    config,
    'toolResults.storageDir',
    'qq-bot-data/tool-results',
  );
  const protectedPaths = [
    resolveHistoryStoragePath('uploads'),
    directory(config, 'history.storageDir', 'qq-bot-data/history'),
    directory(config, 'groupHistory.storageDir', 'qq-bot-data/group-history'),
    directory(config, 'memory.storageDir', 'qq-bot-data/memory'),
  ];
  assertPrivateToolResultPath(storageDir, protectedPaths);
  const maxReadCharacters = positive(config, 'maxReadCharacters', 8_000);
  if (maxReadCharacters > 8_000)
    throw new Error('toolResults.maxReadCharacters must not exceed 8000');
  return {
    storageDir,
    protectedPaths,
    ttlMs: positive(config, 'ttlMs', 30 * 60_000),
    maxResultBytes: positive(config, 'maxResultBytes', 4 * 1024 * 1024),
    maxArtifacts: positive(config, 'maxArtifacts', 1_000),
    inlineCharacterLimit: positive(config, 'inlineCharacterLimit', 4_000),
    previewCharacters: positive(config, 'previewCharacters', 1_600),
    maxReadCharacters,
  };
}
