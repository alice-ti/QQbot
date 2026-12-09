import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentModelService } from './agent-model.service.js';
import type { AgentModelProfile } from './agent-model.service.js';
import type { AgentReasoningEffort } from '../interfaces/index.js';

interface SessionSelection {
  model?: string;
  effort?: AgentReasoningEffort;
  lastAccess: number;
}

const EFFORTS: readonly string[] = ['none', 'low', 'high', 'max'];

@Injectable()
export class AgentSessionSettingsService {
  private readonly selections = new Map<string, SessionSelection>();
  private readonly ttlMs: number;
  private readonly maxSessions: number;

  constructor(
    private readonly models: AgentModelService,
    private readonly config: ConfigService,
  ) {
    this.ttlMs = this.config.get<number>('memory.idleTimeoutMs') ?? 1_800_000;
    this.maxSessions = this.config.get<number>('memory.maxSessions') ?? 1_000;
    if (
      !Number.isSafeInteger(this.ttlMs) ||
      this.ttlMs <= 0 ||
      !Number.isSafeInteger(this.maxSessions) ||
      this.maxSessions <= 0
    ) {
      throw new Error('Session settings require positive memory limits');
    }
    this.defaultEffort();
  }

  resolve(sessionKey: string): AgentModelProfile {
    const selection = this.read(sessionKey);
    const profile = this.models.resolve(selection?.model);
    const reasoningEffort = selection?.effort ?? this.defaultEffort();
    return Object.freeze({
      ...profile,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    });
  }

  setModel(sessionKey: string, model: string): AgentModelProfile {
    const next = this.read(sessionKey) ?? { lastAccess: Date.now() };
    if (model.toLowerCase() === 'default') delete next.model;
    else {
      this.models.resolve(model);
      next.model = model;
    }
    this.save(sessionKey, next);
    return this.resolve(sessionKey);
  }

  setEffort(sessionKey: string, effort: string): AgentModelProfile {
    const next = this.read(sessionKey) ?? { lastAccess: Date.now() };
    if (effort === 'default') delete next.effort;
    else {
      if (!EFFORTS.includes(effort))
        throw new Error('Invalid reasoning effort');
      next.effort = effort as AgentReasoningEffort;
    }
    this.save(sessionKey, next);
    return this.resolve(sessionKey);
  }

  listModels(): string[] {
    return this.models.listModels();
  }

  private defaultEffort(): AgentReasoningEffort | undefined {
    const value = this.config.get<unknown>('deepseek.reasoningEffort');
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !EFFORTS.includes(value)) {
      throw new Error(
        'deepseek.reasoningEffort must be none, low, high, or max',
      );
    }
    return value as AgentReasoningEffort;
  }

  private read(sessionKey: string): SessionSelection | undefined {
    const now = Date.now();
    for (const [key, value] of this.selections) {
      if (now - value.lastAccess >= this.ttlMs) this.selections.delete(key);
    }
    const selection = this.selections.get(sessionKey);
    if (selection) {
      selection.lastAccess = now;
      this.selections.delete(sessionKey);
      this.selections.set(sessionKey, selection);
    }
    return selection ? { ...selection } : undefined;
  }

  private save(sessionKey: string, selection: SessionSelection): void {
    this.selections.delete(sessionKey);
    this.selections.set(sessionKey, { ...selection, lastAccess: Date.now() });
    while (this.selections.size > this.maxSessions) {
      this.selections.delete(this.selections.keys().next().value);
    }
  }
}
