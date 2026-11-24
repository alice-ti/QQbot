import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AgentMessage } from '../interfaces/agent-message.interface.js';

export interface ConversationMemoryState {
  summary?: string;
  messages: AgentMessage[];
}

@Injectable()
export class ConversationMemoryService {
  private readonly sessions = new Map<string, ConversationMemoryState>();
  private readonly lastAccess = new Map<string, number>();
  private readonly maxMessages: number;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;

  constructor(configService: ConfigService) {
    this.maxMessages = configService.get<number>('memory.maxMessages') ?? 200;
    this.maxSessions = configService.get<number>('memory.maxSessions') ?? 1_000;
    this.idleTimeoutMs =
      configService.get<number>('memory.idleTimeoutMs') ?? 30 * 60 * 1_000;
  }

  get(sessionKey: string): ConversationMemoryState {
    this.removeExpired();
    this.lastAccess.set(sessionKey, Date.now());
    const state = this.sessions.get(sessionKey);
    return {
      summary: state?.summary,
      messages: [...(state?.messages ?? [])],
    };
  }

  append(sessionKey: string, ...messages: AgentMessage[]): void {
    const current = this.sessions.get(sessionKey) ?? { messages: [] };
    const next = [...current.messages, ...messages].slice(-this.maxMessages);
    this.sessions.set(sessionKey, {
      summary: current.summary,
      messages: next,
    });
    this.lastAccess.set(sessionKey, Date.now());
    this.removeOldestSessions();
  }

  compact(
    sessionKey: string,
    summary: string | undefined,
    messages: AgentMessage[],
  ): void {
    this.sessions.set(sessionKey, {
      ...(summary ? { summary } : {}),
      messages: messages.slice(-this.maxMessages),
    });
    this.lastAccess.set(sessionKey, Date.now());
    this.removeOldestSessions();
  }

  clear(sessionKey: string): void {
    this.sessions.delete(sessionKey);
    this.lastAccess.delete(sessionKey);
  }

  private removeExpired(): void {
    const expiresBefore = Date.now() - this.idleTimeoutMs;
    for (const [sessionKey, accessedAt] of this.lastAccess) {
      if (accessedAt < expiresBefore) {
        this.clear(sessionKey);
      }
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
