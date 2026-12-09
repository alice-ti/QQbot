import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import {
  assertPrivateMemoryCheckpointDirectory,
  resolveMemoryCheckpointSettings,
} from './memory-checkpoint.config.js';
import type { MemoryCheckpointSettings } from './memory-checkpoint.config.js';
import {
  parseMemoryCheckpoint,
  serializeMemoryCheckpoint,
} from './memory-checkpoint.records.js';
import type { MemoryCheckpoint } from './memory-checkpoint.records.js';
import {
  pruneMemoryCheckpoints,
  scanMemoryCheckpoints,
} from './memory-checkpoint-maintenance.js';
import type { MemoryCheckpointEntry } from './memory-checkpoint-maintenance.js';

@Injectable()
export class ConversationMemoryCheckpointService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(
    ConversationMemoryCheckpointService.name,
  );
  private readonly settings: MemoryCheckpointSettings;
  private ioTail = Promise.resolve();
  private entries = new Map<string, MemoryCheckpointEntry>();
  private readonly maintenanceIntervalMs: number;
  private lastMaintenanceAt?: number;
  private timer?: ReturnType<typeof setInterval>;

  constructor(config: ConfigService) {
    this.settings = resolveMemoryCheckpointSettings(config);
    this.maintenanceIntervalMs = Math.max(
      1_000,
      Math.min(60_000, this.settings.idleTimeoutMs),
    );
  }

  async onModuleInit(): Promise<void> {
    await this.maintainSafely();
    this.timer = setInterval(
      () => void this.maintainSafely(),
      this.maintenanceIntervalMs,
    );
    this.timer.unref();
  }

  async read(
    sessionKey: string,
    signal?: AbortSignal,
  ): Promise<MemoryCheckpoint | undefined> {
    try {
      return await this.run(sessionKey, async (path) => {
        throwIfAborted(signal);
        await this.verifyPrivateDirectory();
        const entry = await fs.lstat(path);
        if (entry.isSymbolicLink() || !entry.isFile()) {
          throw new Error('Invalid memory checkpoint file');
        }
        const handle = await fs.open(path, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > this.settings.maxBytes) {
            throw new Error('Memory checkpoint exceeds its byte budget');
          }
          throwIfAborted(signal);
          const raw = await handle.readFile({ encoding: 'utf8', signal });
          throwIfAborted(signal);
          if (Buffer.byteLength(raw) > this.settings.maxBytes) {
            throw new Error('Memory checkpoint exceeds its byte budget');
          }
          const checkpoint = parseMemoryCheckpoint(JSON.parse(raw));
          checkpoint.messages = checkpoint.messages.slice(
            -this.settings.maxMessages,
          );
          return checkpoint;
        } finally {
          await handle.close();
        }
      });
    } catch (error) {
      throwIfAborted(signal);
      if (!this.isMissing(error))
        this.logger.warn('Memory checkpoint read failed');
      return undefined;
    }
  }

  async write(sessionKey: string, checkpoint: MemoryCheckpoint): Promise<void> {
    try {
      // Capture immutable content synchronously before waiting behind earlier
      // writes; later in-memory changes cannot rewrite an older queued state.
      const content = serializeMemoryCheckpoint(
        checkpoint,
        this.settings.maxMessages,
        this.settings.maxBytes,
      );
      const lastAccess = checkpoint.lastAccess;
      await this.run(sessionKey, async (path) => {
        await fs.mkdir(this.settings.storageDir, {
          recursive: true,
          mode: 0o700,
        });
        await this.verifyPrivateDirectory();
        await this.maintainIfDue();
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
          await fs.rename(temporary, path);
          this.entries.delete(path);
          this.entries.set(path, {
            path,
            lastAccess,
            stat: await fs.lstat(path),
          });
          await pruneMemoryCheckpoints(this.entries, this.settings, Date.now());
        } finally {
          await fs.rm(temporary, { force: true });
        }
      });
    } catch {
      this.logger.warn('Memory checkpoint write failed');
    }
  }

  async clear(sessionKey: string): Promise<void> {
    try {
      await this.run(sessionKey, async (path) => {
        await this.verifyPrivateDirectory();
        await fs.rm(path, { force: true });
        this.entries.delete(path);
      });
    } catch (error) {
      if (this.isMissing(error)) return;
      this.logger.warn('Memory checkpoint deletion failed');
      throw error;
    }
  }

  async flush(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.ioTail;
      await tail;
    } while (tail !== this.ioTail);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  private run<T>(
    sessionKey: string,
    operation: (path: string) => Promise<T>,
  ): Promise<T> {
    if (typeof sessionKey !== 'string' || !sessionKey.trim()) {
      return Promise.reject(new Error('Memory session is unavailable'));
    }
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    return this.exclusive(() =>
      operation(join(this.settings.storageDir, `${hash}.json`)),
    );
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.ioTail.then(operation);
    this.ioTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async maintainIfDue(): Promise<void> {
    const now = Date.now();
    if (
      this.lastMaintenanceAt !== undefined &&
      now - this.lastMaintenanceAt < this.maintenanceIntervalMs
    )
      return;
    this.entries = await scanMemoryCheckpoints(this.settings);
    await pruneMemoryCheckpoints(this.entries, this.settings, now);
    this.lastMaintenanceAt = now;
  }

  private async maintainSafely(): Promise<void> {
    try {
      await this.exclusive(async () => {
        await this.verifyPrivateDirectory();
        await this.maintainIfDue();
      });
    } catch (error) {
      if (!this.isMissing(error))
        this.logger.warn('Memory checkpoint maintenance failed');
    }
  }

  private isMissing(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    );
  }

  private async verifyPrivateDirectory(): Promise<void> {
    const storageDir = await fs.realpath(this.settings.storageDir);
    const protectedDirectories = await Promise.all(
      this.settings.protectedDirectories.map(async (path) => {
        try {
          return await fs.realpath(path);
        } catch (error) {
          if (this.isMissing(error)) return path;
          throw error;
        }
      }),
    );
    assertPrivateMemoryCheckpointDirectory(storageDir, protectedDirectories);
  }
}
