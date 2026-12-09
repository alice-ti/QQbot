import { Injectable, Logger, Optional } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import { ConversationMemoryCheckpointService } from './conversation-memory-checkpoint.service.js';
import type { MemoryCheckpoint } from './memory-checkpoint.records.js';
import type { AgentMessage } from '../interfaces/agent-message.interface.js';

export interface ConversationMemoryState {
  summary?: string;
  messages: AgentMessage[];
}

@Injectable()
export class ConversationMemoryService implements OnModuleDestroy {
  private readonly logger = new Logger(ConversationMemoryService.name);
  private readonly sessions = new Map<string, ConversationMemoryState>();
  private readonly lastAccess = new Map<string, number>();
  private readonly restoring = new Map<string, object>();
  private readonly cleared = new Map<string, { clearedAt: number }>();
  private readonly maxMessages: number;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;

  constructor(
    configService: ConfigService,
    @Optional()
    private readonly checkpoints?: ConversationMemoryCheckpointService,
  ) {
    this.maxMessages = configService.get<number>('memory.maxMessages') ?? 200;
    this.maxSessions = configService.get<number>('memory.maxSessions') ?? 1_000;
    this.idleTimeoutMs =
      configService.get<number>('memory.idleTimeoutMs') ?? 30 * 60 * 1_000;
    for (const [name, value] of [
      ['maxMessages', this.maxMessages],
      ['maxSessions', this.maxSessions],
      ['idleTimeoutMs', this.idleTimeoutMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`memory.${name} must be a positive integer`);
      }
    }
  }

  async restore(sessionKey: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    this.removeExpired();
    if (
      !this.checkpoints ||
      this.sessions.has(sessionKey) ||
      this.cleared.has(sessionKey)
    )
      return;
    // Each restore owns a generation token. Clear, append, or a newer restore
    // invalidates that token so a late read can never resurrect old state.
    const generation = {};
    this.restoring.set(sessionKey, generation);
    try {
      const checkpoint = await this.checkpoints.read(sessionKey, signal);
      throwIfAborted(signal);
      if (
        this.restoring.get(sessionKey) !== generation ||
        this.sessions.has(sessionKey) ||
        !checkpoint
      ) {
        return;
      }
      const now = Date.now();
      if (
        checkpoint.lastAccess > now ||
        checkpoint.lastAccess < now - this.idleTimeoutMs
      ) {
        this.clear(sessionKey);
        return;
      }
      this.sessions.set(sessionKey, {
        ...(checkpoint.summary ? { summary: checkpoint.summary } : {}),
        messages: checkpoint.messages.slice(-this.maxMessages),
      });
      this.lastAccess.set(sessionKey, checkpoint.lastAccess);
      this.removeOldestSessions();
    } catch {
      throwIfAborted(signal);
      this.logger.warn('Memory checkpoint restore failed');
    } finally {
      if (this.restoring.get(sessionKey) === generation) {
        this.restoring.delete(sessionKey);
      }
    }
  }

  async flush(): Promise<void> {
    await this.checkpoints?.flush();
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  get(sessionKey: string): ConversationMemoryState {
    this.removeExpired();
    this.lastAccess.set(sessionKey, Date.now());
    const state = this.sessions.get(sessionKey);
    if (state) this.persist(sessionKey);
    return {
      summary: state?.summary,
      messages: [...(state?.messages ?? [])],
    };
  }

  append(sessionKey: string, ...messages: AgentMessage[]): void {
    this.restoring.delete(sessionKey);
    const current = this.sessions.get(sessionKey) ?? { messages: [] };
    const next = [...current.messages, ...messages].slice(-this.maxMessages);
    this.sessions.set(sessionKey, {
      summary: current.summary,
      messages: next,
    });
    this.lastAccess.set(sessionKey, Date.now());
    this.removeOldestSessions();
    this.persist(sessionKey);
  }

  compact(
    sessionKey: string,
    summary: string | undefined,
    messages: AgentMessage[],
  ): void {
    this.restoring.delete(sessionKey);
    this.sessions.set(sessionKey, {
      ...(summary ? { summary } : {}),
      messages: messages.slice(-this.maxMessages),
    });
    this.lastAccess.set(sessionKey, Date.now());
    this.removeOldestSessions();
    this.persist(sessionKey);
  }

  clear(sessionKey: string): void {
    void this.clearPersisted(sessionKey).catch(() => {
      this.logger.warn('Memory checkpoint deletion failed');
    });
  }

  async clearPersisted(sessionKey: string): Promise<void> {
    this.removeExpiredClears();
    this.restoring.delete(sessionKey);
    this.sessions.delete(sessionKey);
    this.lastAccess.delete(sessionKey);
    if (this.checkpoints) {
      // Retain this token if deletion fails. A later restore in this process
      // must never reload the checkpoint that the user already cleared.
      const generation = { clearedAt: Date.now() };
      this.cleared.set(sessionKey, generation);
      await this.checkpoints.clear(sessionKey);
      if (this.cleared.get(sessionKey) === generation)
        this.cleared.delete(sessionKey);
    }
  }

  private persist(sessionKey: string): void {
    const state = this.sessions.get(sessionKey);
    if (!this.checkpoints || !state) return;
    const checkpoint: MemoryCheckpoint = {
      version: 1,
      lastAccess: this.lastAccess.get(sessionKey)!,
      ...(state.summary ? { summary: state.summary } : {}),
      messages: state.messages.flatMap((message) =>
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string' &&
        !message.tool_calls?.length &&
        !message.tool_call_id
          ? [{ role: message.role, content: message.content }]
          : [],
      ),
    };
    void this.checkpoints.write(sessionKey, checkpoint).catch(() => {
      this.logger.warn('Memory checkpoint write failed');
    });
  }

  private removeExpired(): void {
    this.removeExpiredClears();
    const expiresBefore = Date.now() - this.idleTimeoutMs;
    for (const [sessionKey, accessedAt] of this.lastAccess) {
      if (accessedAt < expiresBefore) {
        this.clear(sessionKey);
      }
    }
  }

  private removeExpiredClears(): void {
    const expiresBefore = Date.now() - this.idleTimeoutMs;
    for (const [sessionKey, generation] of this.cleared) {
      // Use the same strict expiration boundary as checkpoint restoration.
      if (generation.clearedAt < expiresBefore) this.cleared.delete(sessionKey);
    }
  }

  private removeOldestSessions(): void {
    while (this.sessions.size > this.maxSessions) {
      const oldest = [...this.lastAccess.entries()].sort(
        ([, left], [, right]) => left - right,
      )[0]?.[0];
      if (!oldest) {
        return;
      }
      this.clear(oldest);
    }
  }
}
