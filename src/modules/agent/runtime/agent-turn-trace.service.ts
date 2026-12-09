import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type AgentTurnPhase =
  'queued' | 'preparing' | 'model' | 'tools' | 'archiving' | 'sending';

export type AgentTurnStatus =
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'timed-out'
  | 'failed'
  | 'incomplete'
  | 'filtered';

export interface AgentTurnTraceMetadata {
  model?: string;
  finishReason?: string;
  errorCode?: string;
  causeCode?: string;
  remainingDeadlineMs?: number;
  queueWaitMs?: number;
  round?: number;
  toolCount?: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
  inputTokenBudget?: number;
  latencyMs?: number;
  firstTokenLatencyMs?: number;
}

export interface AgentTurnTraceStatus {
  traceId: string;
  model?: string;
  phase: AgentTurnPhase;
  status: AgentTurnStatus;
  elapsedMs: number;
  startedAt: number;
  finishedAt?: number;
}

interface TurnTrace {
  traceId: string;
  session: string;
  message: string;
  model?: string;
  phase: AgentTurnPhase;
  status: AgentTurnStatus;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
}

const STRING_METADATA = [
  'model',
  'finishReason',
  'errorCode',
  'causeCode',
] as const;
const NUMBER_METADATA = [
  'remainingDeadlineMs',
  'queueWaitMs',
  'round',
  'toolCount',
  'promptTokens',
  'completionTokens',
  'reasoningTokens',
  'totalTokens',
  'promptCacheHitTokens',
  'promptCacheMissTokens',
  'inputTokenBudget',
  'latencyMs',
  'firstTokenLatencyMs',
] as const;

@Injectable()
export class AgentTurnTraceService {
  private readonly logger = new Logger(AgentTurnTraceService.name);
  private readonly traces = new Map<string, TurnTrace>();
  private readonly ttlMs: number;
  private readonly maxTraces: number;

  constructor(config: ConfigService) {
    this.ttlMs = this.positive(config, 'agent.turnTraceTtlMs', 30 * 60 * 1_000);
    this.maxTraces = this.positive(config, 'agent.maxTurnTraces', 1_000);
    if (this.maxTraces > 1_000) {
      throw new Error('agent.maxTurnTraces must not exceed 1000');
    }
  }

  begin(sessionKey: string, messageId: string, traceId?: string): string {
    this.removeExpired();
    const session = this.hash(sessionKey);
    const message = this.hash(messageId);
    let id =
      typeof traceId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(traceId)
        ? traceId
        : randomUUID();
    const previous = this.traces.get(id);
    if (previous?.session === session && previous.message === message)
      return id;
    if (previous) id = randomUUID();
    const now = Date.now();
    const trace: TurnTrace = {
      traceId: id,
      session,
      message,
      phase: 'preparing',
      status: 'running',
      startedAt: now,
      updatedAt: now,
    };
    this.traces.set(id, trace);
    this.enforceCapacity();
    this.log('agent.turn.started', trace);
    return id;
  }

  phase(
    traceId: string,
    phase: AgentTurnPhase,
    metadata: AgentTurnTraceMetadata = {},
  ): void {
    this.removeExpired();
    const trace = this.traces.get(traceId);
    if (!trace || trace.status !== 'running') return;
    const safe = this.safeMetadata(metadata);
    trace.phase = phase;
    trace.updatedAt = Date.now();
    if (safe.model !== undefined) trace.model = safe.model;
    this.log('agent.turn.phase', trace, safe);
  }

  finish(
    traceId: string,
    status: Exclude<AgentTurnStatus, 'running'>,
    metadata: AgentTurnTraceMetadata = {},
  ): void {
    this.removeExpired();
    const trace = this.traces.get(traceId);
    // A transport stage uses its own task trace. It must not accidentally
    // reopen or emit a second terminal event for a completed model turn.
    if (!trace || trace.status !== 'running') return;
    const safe = this.safeMetadata(metadata);
    trace.status = status;
    trace.finishedAt = Date.now();
    trace.updatedAt = trace.finishedAt;
    if (safe.model !== undefined) trace.model = safe.model;
    this.log('agent.turn.finished', trace, safe);
  }

  getStatus(sessionKey: string): AgentTurnTraceStatus | undefined {
    this.removeExpired();
    const session = this.hash(sessionKey);
    const trace = [...this.traces.values()]
      .reverse()
      .find((entry) => entry.session === session);
    if (!trace) return undefined;
    return {
      traceId: trace.traceId,
      ...(trace.model === undefined ? {} : { model: trace.model }),
      phase: trace.phase,
      status: trace.status,
      elapsedMs: this.elapsed(trace),
      startedAt: trace.startedAt,
      ...(trace.finishedAt === undefined
        ? {}
        : { finishedAt: trace.finishedAt }),
    };
  }

  private log(
    event: string,
    trace: TurnTrace,
    metadata: AgentTurnTraceMetadata = {},
  ): void {
    this.logger.log(
      JSON.stringify({
        event,
        traceId: trace.traceId,
        session: trace.session,
        message: trace.message,
        ...(trace.model === undefined ? {} : { model: trace.model }),
        phase: trace.phase,
        status: trace.status,
        elapsedMs: this.elapsed(trace),
        ...metadata,
      }),
    );
  }

  private safeMetadata(
    metadata: AgentTurnTraceMetadata,
  ): AgentTurnTraceMetadata {
    const safe: AgentTurnTraceMetadata = {};
    for (const key of STRING_METADATA) {
      const value = metadata[key];
      if (
        typeof value === 'string' &&
        value.length <= 128 &&
        /^[A-Za-z0-9._:/-]+$/.test(value)
      ) {
        safe[key] = value;
      }
    }
    for (const key of NUMBER_METADATA) {
      const value = metadata[key];
      if (typeof value === 'number' && Number.isFinite(value))
        safe[key] = value;
    }
    return safe;
  }

  private elapsed(trace: TurnTrace): number {
    return Math.max(0, (trace.finishedAt ?? Date.now()) - trace.startedAt);
  }

  private removeExpired(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, trace] of this.traces) {
      if (trace.updatedAt < cutoff) this.traces.delete(id);
    }
  }

  private enforceCapacity(): void {
    while (this.traces.size > this.maxTraces) {
      const oldest =
        [...this.traces.values()].find((trace) => trace.status !== 'running') ??
        this.traces.values().next().value!;
      this.traces.delete(oldest.traceId);
    }
  }

  private positive(
    config: ConfigService,
    key: string,
    fallback: number,
  ): number {
    const value = config.get<unknown>(key) ?? fallback;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(`${key} must be a positive integer`);
    }
    return value;
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }
}
