import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../common/cancellation.js';
import { resolveHistoryStoragePath } from './history-storage-path.js';

export interface HistoryEntry {
  messageId: string;
  createdAt: string;
  truncated?: boolean;
}
export interface ArchiveQuery {
  query?: string;
  since?: string;
  until?: string;
  limit?: number;
  excludeMessageId?: string;
}
interface ArchiveOptions<T extends HistoryEntry> {
  namespace: 'history' | 'groupHistory';
  collection: 'turns' | 'messages';
  recordLimitKey: string;
  archiveLimitKey: string;
  byteLimitKey: string;
  defaultRecordLimit: number;
  defaultByteLimit: number;
  textFields: Array<keyof T & string>;
  searchFields?: Array<keyof T & string>;
  validate: (value: unknown) => value is T;
}
interface Archive<T> {
  version: 1;
  turns: T[];
}
export function isHistoryEntry(value: unknown): value is HistoryEntry {
  return (
    !!value &&
    typeof value === 'object' &&
    'messageId' in value &&
    typeof value.messageId === 'string' &&
    value.messageId.length > 0 &&
    value.messageId.length <= 1024 &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (!('truncated' in value) || typeof value.truncated === 'boolean')
  );
}

export abstract class FileHistoryArchive<T extends HistoryEntry>
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(FileHistoryArchive.name);
  private readonly storageDir: string;
  private readonly retentionMs: number;
  private readonly maxTurns: number;
  private readonly maxSessions: number;
  private readonly maxBytes: number;
  private readonly maxCharacters: number;
  private readonly queues = new Map<string, Promise<void>>();
  // File replacement and directory maintenance share a queue so eviction or
  // clearing cannot race a late read/modify/write. This store is single-process.
  private ioTail = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private nextSweepAt = 0;
  private stopped = false;

  protected constructor(
    config: ConfigService,
    private readonly options: ArchiveOptions<T>,
  ) {
    const directory =
      config.get<string>(`${options.namespace}.storageDir`) ??
      (options.namespace === 'history'
        ? 'qq-bot-data/history'
        : 'qq-bot-data/group-history');
    if (typeof directory !== 'string' || !directory.trim()) {
      throw new Error(
        `${options.namespace}.storageDir must be a non-empty path`,
      );
    }
    this.storageDir = resolveHistoryStoragePath(directory);
    const publicPath = relative(
      resolveHistoryStoragePath('uploads'),
      this.storageDir,
    );
    if (
      !publicPath ||
      (!isAbsolute(publicPath) &&
        publicPath !== '..' &&
        !publicPath.startsWith(`..${sep}`))
    ) {
      throw new Error(
        `${options.namespace}.storageDir must be outside public uploads`,
      );
    }
    const otherNamespace =
      options.namespace === 'history' ? 'groupHistory' : 'history';
    const otherDirectory =
      config.get<string>(`${otherNamespace}.storageDir`) ??
      (otherNamespace === 'history'
        ? 'qq-bot-data/history'
        : 'qq-bot-data/group-history');
    if (typeof otherDirectory !== 'string' || !otherDirectory.trim())
      throw new Error(`${otherNamespace}.storageDir must be a non-empty path`);
    const otherPath = resolveHistoryStoragePath(otherDirectory);
    const nested = (parent: string, child: string) => {
      const path = relative(parent, child);
      return (
        !path ||
        (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
      );
    };
    if (
      nested(this.storageDir, otherPath) ||
      nested(otherPath, this.storageDir)
    )
      throw new Error(
        'history.storageDir and groupHistory.storageDir must not overlap',
      );
    this.retentionMs = this.positive(
      config,
      'retentionMs',
      7 * 24 * 60 * 60_000,
    );
    this.maxTurns = this.positive(
      config,
      options.recordLimitKey,
      options.defaultRecordLimit,
    );
    this.maxSessions = this.positive(config, options.archiveLimitKey, 1_000);
    this.maxBytes = this.positive(
      config,
      options.byteLimitKey,
      options.defaultByteLimit,
    );
    this.maxCharacters = this.positive(config, 'maxMessageCharacters', 32_000);
  }

  async onModuleInit(): Promise<void> {
    await this.maintainSafely();
    this.timer = setInterval(
      () => void this.maintainSafely(),
      Math.max(1_000, Math.min(this.retentionMs, 60 * 60_000)),
    );
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.drain();
  }

  async drain(): Promise<void> {
    while (this.queues.size) await Promise.all([...this.queues.values()]);
    await this.ioTail;
  }

  protected appendRecord(
    sessionKey: string,
    record: T,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.run(sessionKey, signal, async (path) => {
      if (!this.options.validate(record))
        throw new Error('Invalid history record');
      await this.sweepIfDue(signal);
      const previous = await this.read(path, signal);
      const turns = this.retained(previous?.archive.turns ?? []);
      if (!turns.some((entry) => entry.messageId === record.messageId))
        turns.push(record);
      const next = this.fit(this.retained(turns));
      if (!next.length) {
        if (previous) await fs.rm(path, { force: true });
        return;
      }
      await fs.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
      throwIfAborted(signal);
      await this.enforceCapacity(path, signal);
      await this.replace(path, this.serialize(next), previous?.raw, signal);
    });
  }

  protected searchRecords(
    sessionKey: string,
    request: ArchiveQuery,
    signal?: AbortSignal,
  ): Promise<{ matches: T[]; truncated: boolean }> {
    return this.run(sessionKey, signal, async (path) => {
      const since = this.timestamp(request.since);
      const until = this.timestamp(request.until);
      if (
        (request.query !== undefined && typeof request.query !== 'string') ||
        (request.limit !== undefined &&
          (!Number.isSafeInteger(request.limit) || request.limit < 1)) ||
        (request.excludeMessageId !== undefined &&
          typeof request.excludeMessageId !== 'string') ||
        (since !== undefined && until !== undefined && since > until)
      ) {
        throw new Error('Invalid history search');
      }
      await this.sweepIfDue(signal);
      const previous = await this.read(path, signal);
      if (!previous) return { matches: [], truncated: false };
      const turns = this.fit(this.retained(previous.archive.turns));
      const raw = this.serialize(turns);
      if (raw !== previous.raw) {
        if (turns.length) await this.replace(path, raw, previous.raw, signal);
        else await fs.rm(path, { force: true });
      }
      throwIfAborted(signal);
      const query = request.query?.trim().toLocaleLowerCase() ?? '';
      const matches = turns
        .filter((turn) => {
          const time = Date.parse(turn.createdAt);
          return (
            turn.messageId !== request.excludeMessageId &&
            (since === undefined || time >= since) &&
            (until === undefined || time <= until) &&
            (!query ||
              (this.options.searchFields ?? this.options.textFields)
                .map((field) => turn[field] ?? '')
                .join('\n')
                .toLocaleLowerCase()
                .includes(query))
          );
        })
        .reverse()
        .sort(
          (left, right) =>
            Date.parse(right.createdAt) - Date.parse(left.createdAt),
        );
      const selected = matches.slice(0, Math.min(request.limit ?? 5, 10));
      return {
        matches: selected,
        truncated:
          matches.length > selected.length ||
          selected.some((turn) => Boolean(turn.truncated)),
      };
    });
  }

  protected clearRecords(
    sessionKey: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.run(sessionKey, signal, async (path) => {
      await fs.rm(path, { force: true });
      throwIfAborted(signal);
    });
  }

  protected getRecord(
    sessionKey: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    return this.run(sessionKey, signal, async (path) => {
      await this.sweepIfDue(signal);
      const previous = await this.read(path, signal);
      throwIfAborted(signal);
      return this.fit(this.retained(previous?.archive.turns ?? [])).find(
        (entry) => entry.messageId === messageId,
      );
    });
  }

  private positive(
    config: ConfigService,
    name: string,
    fallback: number,
  ): number {
    const value =
      config.get<number>(`${this.options.namespace}.${name}`) ?? fallback;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(
        `${this.options.namespace}.${name} must be a positive integer`,
      );
    }
    return value;
  }

  private timestamp(value?: string): number | undefined {
    if (value === undefined) return undefined;
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) ||
      !Number.isFinite(Date.parse(value))
    ) {
      throw new Error('History dates must use ISO 8601');
    }
    return Date.parse(value);
  }

  private run<T>(
    sessionKey: string,
    signal: AbortSignal | undefined,
    operation: (path: string) => Promise<T>,
  ): Promise<T> {
    if (!sessionKey || this.stopped) {
      return Promise.reject(new Error('History session is unavailable'));
    }
    const hash = createHash('sha256').update(sessionKey).digest('hex');
    const pending = (this.queues.get(hash) ?? Promise.resolve()).then(() =>
      this.exclusive(async () => {
        try {
          throwIfAborted(signal);
          return await operation(join(this.storageDir, `${hash}.json`));
        } catch (error) {
          throwIfAborted(signal);
          throw error;
        }
      }),
    );
    const settled = pending.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(hash, settled);
    void settled.then(() => {
      if (this.queues.get(hash) === settled) this.queues.delete(hash);
    });
    return pending;
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.ioTail.then(operation);
    this.ioTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async read(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ archive: Archive<T>; raw: string } | undefined> {
    try {
      const stat = await fs.stat(path);
      if (!stat.isFile() || stat.size > this.maxBytes) {
        throw new Error('History archive exceeds its storage limit');
      }
      const raw = await fs.readFile(path, { encoding: 'utf8', signal });
      const archive: unknown = JSON.parse(raw);
      const collection = this.options.collection;
      if (
        !archive ||
        typeof archive !== 'object' ||
        !('version' in archive) ||
        archive.version !== 1 ||
        !(collection in archive)
      )
        throw new Error('Invalid history archive');
      const records: unknown = (archive as Record<string, unknown>)[collection];
      if (!Array.isArray(records) || !records.every(this.options.validate))
        throw new Error('Invalid history archive');
      return { archive: { version: 1, turns: records as T[] }, raw };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error instanceof SyntaxError
        ? new Error('Invalid history archive')
        : error;
    }
  }

  private retained(turns: T[]): T[] {
    const cutoff = Date.now() - this.retentionMs;
    return turns.filter((turn) => Date.parse(turn.createdAt) > cutoff);
  }

  private fit(turns: T[]): T[] {
    const next = [...turns]
      .sort(
        (left, right) =>
          Date.parse(left.createdAt) - Date.parse(right.createdAt),
      )
      .slice(-this.maxTurns)
      .map((turn) => {
        const result = { ...turn };
        for (const field of this.options.textFields) {
          const characters = Array.from(String(turn[field]));
          if (characters.length > this.maxCharacters)
            Object.assign(result, {
              [field]: characters.slice(0, this.maxCharacters).join(''),
              truncated: true,
            });
        }
        return result;
      });
    while (
      next.length > 1 &&
      Buffer.byteLength(this.serialize(next)) > this.maxBytes
    ) {
      next.shift();
    }
    while (Buffer.byteLength(this.serialize(next)) > this.maxBytes) {
      const turn = next[0];
      if (!turn || this.options.textFields.every((field) => !turn[field]))
        throw new Error('History record metadata exceeds its storage limit');
      for (const field of this.options.textFields) {
        const characters = Array.from(String(turn[field]));
        Object.assign(turn, {
          [field]: characters
            .slice(0, Math.floor(characters.length / 2))
            .join(''),
        });
      }
      turn.truncated = true;
    }
    return next;
  }

  private serialize(turns: T[]): string {
    return JSON.stringify({ version: 1, [this.options.collection]: turns });
  }

  private async replace(
    path: string,
    raw: string,
    previous?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      throwIfAborted(signal);
      await fs.writeFile(temporary, raw, { flag: 'wx', mode: 0o600, signal });
      throwIfAborted(signal);
      await fs.rename(temporary, path);
      renamed = true;
      throwIfAborted(signal);
    } catch (error) {
      if (renamed && signal?.aborted) {
        try {
          if (previous === undefined) await fs.rm(path, { force: true });
          else {
            await fs.writeFile(temporary, previous, { mode: 0o600 });
            await fs.rename(temporary, path);
          }
        } catch {
          this.logger.error('Unable to roll back cancelled history write');
        }
      }
      throwIfAborted(signal);
      throw error;
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => {
        this.logger.warn('Unable to remove a temporary history file');
      });
    }
  }

  private async entries(): Promise<
    Array<{ path: string; modifiedAt: number }>
  > {
    let names: string[];
    try {
      names = await fs.readdir(this.storageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const entries: Array<{ path: string; modifiedAt: number }> = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(name)) continue;
      const path = join(this.storageDir, name);
      const stat = await fs.stat(path);
      if (stat.isFile()) entries.push({ path, modifiedAt: stat.mtimeMs });
    }
    return entries.sort((left, right) => left.modifiedAt - right.modifiedAt);
  }

  private async enforceCapacity(
    path?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const entries = (await this.entries()).filter((entry) =>
      entry.path.endsWith('.json'),
    );
    let excess =
      entries.length +
      (path && !entries.some((entry) => entry.path === path) ? 1 : 0) -
      this.maxSessions;
    for (const entry of entries) {
      if (excess <= 0) break;
      if (entry.path === path) continue;
      throwIfAborted(signal);
      await fs.rm(entry.path, { force: true });
      excess -= 1;
    }
  }

  private async sweepIfDue(signal?: AbortSignal): Promise<void> {
    if (Date.now() < this.nextSweepAt) return;
    for (const entry of await this.entries()) {
      throwIfAborted(signal);
      if (entry.modifiedAt <= Date.now() - this.retentionMs) {
        await fs.rm(entry.path, { force: true });
      } else if (entry.path.endsWith('.json')) {
        try {
          const previous = await this.read(entry.path, signal);
          if (!previous) continue;
          const turns = this.fit(this.retained(previous.archive.turns));
          if (!turns.length) await fs.rm(entry.path, { force: true });
          else if (this.serialize(turns) !== previous.raw) {
            await this.replace(
              entry.path,
              this.serialize(turns),
              previous.raw,
              signal,
            );
          }
        } catch {
          throwIfAborted(signal);
          this.logger.warn('Unable to maintain a history archive');
        }
      }
    }
    await this.enforceCapacity(undefined, signal);
    this.nextSweepAt =
      Date.now() + Math.max(1_000, Math.min(this.retentionMs, 60 * 60_000));
  }

  private async maintainSafely(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.exclusive(() => this.sweepIfDue());
    } catch {
      this.logger.warn('History maintenance is temporarily unavailable');
    }
  }
}
