import { promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import type { MemoryCheckpointSettings } from './memory-checkpoint.config.js';
import { parseMemoryCheckpoint } from './memory-checkpoint.records.js';

const CHECKPOINT_FILE = /^[a-f0-9]{64}\.json$/u;

export interface MemoryCheckpointEntry {
  path: string;
  lastAccess: number;
  stat: Stats;
}

export async function scanMemoryCheckpoints(
  settings: MemoryCheckpointSettings,
): Promise<Map<string, MemoryCheckpointEntry>> {
  const entries = new Map<string, MemoryCheckpointEntry>();
  for (const name of await fs.readdir(settings.storageDir)) {
    if (!CHECKPOINT_FILE.test(name)) continue;
    const path = join(settings.storageDir, name);
    const stat = await fs.lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    let lastAccess = Number.NEGATIVE_INFINITY;
    if (stat.size <= settings.maxBytes) {
      try {
        const raw = await fs.readFile(path, 'utf8');
        if (Buffer.byteLength(raw) <= settings.maxBytes) {
          lastAccess = parseMemoryCheckpoint(JSON.parse(raw)).lastAccess;
        }
      } catch (error) {
        if (
          !(error instanceof SyntaxError) &&
          !isMissing(error) &&
          !(
            error instanceof Error &&
            error.message === 'Invalid memory checkpoint'
          )
        )
          throw error;
      }
    }
    entries.set(path, { path, lastAccess, stat });
  }
  return entries;
}

export async function pruneMemoryCheckpoints(
  entries: Map<string, MemoryCheckpointEntry>,
  settings: MemoryCheckpointSettings,
  now: number,
): Promise<void> {
  const active: MemoryCheckpointEntry[] = [];
  for (const entry of entries.values()) {
    if (
      entry.lastAccess > now ||
      entry.lastAccess < now - settings.idleTimeoutMs
    ) {
      await removeUnchangedCheckpoint(entry);
      entries.delete(entry.path);
    } else {
      active.push(entry);
    }
  }
  active.sort((left, right) => left.lastAccess - right.lastAccess);
  for (const entry of active.slice(
    0,
    Math.max(0, active.length - settings.maxSessions),
  )) {
    await removeUnchangedCheckpoint(entry);
    entries.delete(entry.path);
  }
}

async function removeUnchangedCheckpoint(
  entry: MemoryCheckpointEntry,
): Promise<void> {
  try {
    const stat = await fs.lstat(entry.path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.dev !== entry.stat.dev ||
      stat.ino !== entry.stat.ino ||
      stat.mtimeMs !== entry.stat.mtimeMs ||
      stat.size !== entry.stat.size
    )
      return;
    await fs.rm(entry.path, { force: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isMissing(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
