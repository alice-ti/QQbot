import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import type {
  AgentToolContext,
  AgentToolResult,
} from '../interfaces/agent-tool.interface.js';
import {
  assertPrivateToolResultPath,
  toolResultSettings,
} from './tool-result.config.js';
import type { ToolResultSettings } from './tool-result.config.js';
import { toolResultPage } from './tool-result-record.js';
import type {
  ToolResultPage,
  ToolResultReadOptions,
  ToolResultRecord,
} from './tool-result-record.js';

const RESULT_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const RESULT_FILE =
  /^[a-f0-9]{64}\.[a-f0-9-]{36}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/u;

@Injectable()
export class ToolResultStoreService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ToolResultStoreService.name);
  private readonly settings: ToolResultSettings;
  private ioTail = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly generations = new Map<
    string,
    { version: number; pending: number }
  >();

  constructor(config: ConfigService) {
    this.settings = toolResultSettings(config);
  }

  async onModuleInit(): Promise<void> {
    await this.maintainSafely();
    this.timer = setInterval(
      () => void this.maintainSafely(),
      Math.max(1_000, Math.min(this.settings.ttlMs, 60_000)),
    );
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.ioTail;
  }

  async retain(
    toolName: string,
    result: AgentToolResult,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    throwIfAborted(context.signal);
    if (
      this.stopped ||
      !context.sessionKey?.trim() ||
      toolName === 'read_tool_result' ||
      result.isError ||
      Array.from(result.content).length <= this.settings.inlineCharacterLimit
    )
      return result;
    const record: ToolResultRecord = {
      version: 1,
      id: randomUUID(),
      sessionHash: this.hash(context.sessionKey),
      toolName,
      createdAt: Date.now(),
      expiresAt: Date.now() + this.settings.ttlMs,
      result,
    };
    const raw = JSON.stringify(record);
    if (Buffer.byteLength(raw, 'utf8') > this.settings.maxResultBytes)
      return result;
    const generation = this.generations.get(record.sessionHash) ?? {
      version: 0,
      pending: 0,
    };
    this.generations.set(record.sessionHash, generation);
    const version = generation.version;
    generation.pending += 1;
    try {
      await this.exclusive(async () => {
        throwIfAborted(context.signal);
        if (generation.version !== version)
          throw new Error('Tool results were cleared');
        if (this.stopped) throw new Error('Tool result store has stopped');
        await this.ensurePrivateDirectory();
        await this.maintain(this.settings.maxArtifacts - 1, context.signal);
        await this.replace(record, raw, context.signal);
      });
      throwIfAborted(context.signal);
      if (generation.version !== version)
        throw new Error('Tool results were cleared');
      const characters = Array.from(result.content);
      return {
        ...result,
        content: JSON.stringify({
          result_id: record.id,
          tool: toolName,
          total_characters: characters.length,
          preview: characters
            .slice(
              0,
              Math.min(
                this.settings.previewCharacters,
                this.settings.inlineCharacterLimit,
              ),
            )
            .join(''),
          truncated: true,
          expires_at: new Date(record.expiresAt).toISOString(),
          read_tool: 'read_tool_result',
        }),
      };
    } catch {
      if (context.signal?.aborted) {
        await this.exclusive(() =>
          fs.rm(this.path(record.sessionHash, record.id), { force: true }),
        ).catch(() =>
          this.logger.warn('Cancelled tool result cleanup unavailable'),
        );
      }
      throwIfAborted(context.signal);
      this.logger.warn(
        'Tool result archive write unavailable; retaining inline evidence',
      );
      return result;
    } finally {
      generation.pending -= 1;
      if (
        !generation.pending &&
        this.generations.get(record.sessionHash) === generation
      )
        this.generations.delete(record.sessionHash);
    }
  }

  clear(sessionKey: string): Promise<void> {
    if (!sessionKey?.trim()) return Promise.resolve();
    const hash = this.hash(sessionKey);
    const generation = this.generations.get(hash);
    if (generation) generation.version += 1;
    return this.exclusive(async () => {
      try {
        await this.verifyPrivateDirectory();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of await this.entries()) {
        if (basename(entry.path).startsWith(`${hash}.`))
          await fs.rm(entry.path, { force: true });
      }
    });
  }

  async read(
    sessionKey: string,
    resultId: string,
    options: ToolResultReadOptions = {},
    signal?: AbortSignal,
  ): Promise<ToolResultPage | undefined> {
    throwIfAborted(signal);
    if (!sessionKey?.trim() || !RESULT_ID.test(resultId) || this.stopped)
      return undefined;
    this.validateReadOptions(options);
    return this.exclusive(async () => {
      throwIfAborted(signal);
      const path = this.path(this.hash(sessionKey), resultId);
      try {
        await this.verifyPrivateDirectory();
        throwIfAborted(signal);
        const stat = await fs.lstat(path);
        throwIfAborted(signal);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size > this.settings.maxResultBytes
        )
          return undefined;
        const raw = await fs.readFile(path, { encoding: 'utf8', signal });
        throwIfAborted(signal);
        const value: unknown = JSON.parse(raw);
        if (!this.isRecord(value, sessionKey, resultId)) return undefined;
        if (value.expiresAt <= Date.now()) {
          await fs.rm(path, { force: true });
          throwIfAborted(signal);
          return undefined;
        }
        throwIfAborted(signal);
        return toolResultPage(value, options, this.settings.maxReadCharacters);
      } catch (error) {
        throwIfAborted(signal);
        if (
          (error as NodeJS.ErrnoException).code === 'ENOENT' ||
          error instanceof SyntaxError
        )
          return undefined;
        throw error;
      }
    });
  }

  private validateReadOptions(options: ToolResultReadOptions): void {
    if (
      options.offset !== undefined &&
      (!Number.isSafeInteger(options.offset) || options.offset < 0)
    )
      throw new Error('Invalid result offset');
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > 8_000)
    )
      throw new Error('Invalid result limit');
    if (options.query !== undefined && typeof options.query !== 'string')
      throw new Error('Invalid result query');
  }

  private isRecord(
    value: unknown,
    sessionKey: string,
    resultId: string,
  ): value is ToolResultRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as Partial<ToolResultRecord>;
    return (
      record.version === 1 &&
      record.id === resultId &&
      record.sessionHash === this.hash(sessionKey) &&
      typeof record.toolName === 'string' &&
      typeof record.result?.content === 'string' &&
      record.result.isError !== true &&
      typeof record.createdAt === 'number' &&
      Number.isFinite(record.createdAt) &&
      typeof record.expiresAt === 'number' &&
      Number.isFinite(record.expiresAt) &&
      record.expiresAt >= record.createdAt
    );
  }

  private hash(sessionKey: string): string {
    return createHash('sha256').update(sessionKey).digest('hex');
  }

  private path(sessionHash: string, id: string): string {
    return join(this.settings.storageDir, `${sessionHash}.${id}.json`);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.ioTail.then(operation);
    this.ioTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async ensurePrivateDirectory(): Promise<void> {
    await fs.mkdir(this.settings.storageDir, { recursive: true, mode: 0o700 });
    await this.verifyPrivateDirectory();
  }

  private async verifyPrivateDirectory(): Promise<void> {
    const storageDir = await fs.realpath(this.settings.storageDir);
    const protectedPaths = await Promise.all(
      this.settings.protectedPaths.map(async (path) => {
        try {
          return await fs.realpath(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
          throw error;
        }
      }),
    );
    assertPrivateToolResultPath(storageDir, protectedPaths);
  }

  private async replace(
    record: ToolResultRecord,
    raw: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const path = this.path(record.sessionHash, record.id);
    const temporary = `${path}.${randomUUID()}.tmp`;
    let committed = false;
    try {
      throwIfAborted(signal);
      await fs.writeFile(temporary, raw, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
        signal,
      });
      throwIfAborted(signal);
      await fs.rename(temporary, path);
      committed = true;
      throwIfAborted(signal);
    } catch (error) {
      if (committed)
        await fs
          .rm(path, { force: true })
          .catch(() =>
            this.logger.warn('Cancelled tool result cleanup failed'),
          );
      throwIfAborted(signal);
      throw error;
    } finally {
      await fs
        .rm(temporary, { force: true })
        .catch(() => this.logger.warn('Temporary tool result cleanup failed'));
    }
  }

  private async entries(): Promise<
    Array<{ path: string; modifiedAt: number }>
  > {
    let names: string[];
    try {
      names = await fs.readdir(this.settings.storageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const entries: Array<{ path: string; modifiedAt: number }> = [];
    for (const name of names) {
      if (!RESULT_FILE.test(name)) continue;
      const path = join(this.settings.storageDir, name);
      const stat = await fs.lstat(path);
      if (stat.isFile() && !stat.isSymbolicLink())
        entries.push({ path, modifiedAt: stat.mtimeMs });
    }
    return entries.sort((left, right) => left.modifiedAt - right.modifiedAt);
  }

  private async maintain(limit: number, signal?: AbortSignal): Promise<void> {
    const retained: Array<{ path: string; modifiedAt: number }> = [];
    for (const entry of await this.entries()) {
      throwIfAborted(signal);
      if (
        entry.path.endsWith('.tmp') ||
        entry.modifiedAt <= Date.now() - this.settings.ttlMs
      )
        await fs.rm(entry.path, { force: true });
      else retained.push(entry);
    }
    for (const entry of retained.slice(
      0,
      Math.max(0, retained.length - limit),
    )) {
      throwIfAborted(signal);
      await fs.rm(entry.path, { force: true });
    }
  }

  private async maintainSafely(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.exclusive(async () => {
        await this.ensurePrivateDirectory();
        await this.maintain(this.settings.maxArtifacts);
      });
    } catch {
      this.logger.warn('Tool result archive maintenance unavailable');
    }
  }
}
