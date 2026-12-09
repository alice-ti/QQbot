import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import { AgentUsageLogger } from '../context/agent-usage-logger.service.js';
import { AgentToolRegistryService } from '../tools/agent-tool-registry.service.js';
import { toolErrorResult } from '../tools/tool-error-result.js';
import { ToolResultStoreService } from '../artifacts/tool-result-store.service.js';
import type {
  AgentMessage,
  AgentToolCall,
  AgentToolContext,
  AgentToolResult,
} from '../interfaces/index.js';

export type AgentToolResultCache = Map<string, Promise<AgentToolResult>>;

interface ExecutedToolCall {
  message: AgentMessage;
  executedToolCalls: number;
}

interface PreparedToolCall {
  call: AgentToolCall;
  args: unknown;
  validArguments: boolean;
  cacheKey: string;
  index: number;
}

interface ToolCallExecution {
  prepared: PreparedToolCall;
  pending: Promise<AgentToolResult>;
  cached: boolean;
  startedAt: number;
}

interface SettledToolCall {
  pending: Promise<AgentToolResult>;
}

interface ToolBatchState {
  results: ExecutedToolCall[];
  inFlight: Map<Promise<AgentToolResult>, Promise<SettledToolCall>>;
  started: Promise<SettledToolCall>[];
  failure?: { error: unknown };
}

@Injectable()
export class AgentToolExecutorService {
  private readonly maxParallelToolCalls: number;

  constructor(
    private readonly registry: AgentToolRegistryService,
    private readonly usageLogger: AgentUsageLogger,
    configService: ConfigService,
    @Optional() private readonly resultStore?: ToolResultStoreService,
  ) {
    const canonical = configService.get<unknown>('agent.maxParallelToolCalls');
    const configured =
      canonical === undefined
        ? configService.get<unknown>('agent.maxParallelSearches')
        : canonical;
    const maximum = configured === undefined ? 3 : configured;
    if (
      typeof maximum !== 'number' ||
      !Number.isSafeInteger(maximum) ||
      maximum <= 0
    ) {
      throw new Error('agent.maxParallelToolCalls must be a positive integer');
    }
    this.maxParallelToolCalls = maximum;
  }

  async execute(
    toolCalls: AgentToolCall[],
    context: AgentToolContext,
    cache: AgentToolResultCache,
    round: number,
  ): Promise<{ messages: AgentMessage[]; executedToolCalls: number }> {
    throwIfAborted(context.signal);
    const prepared = toolCalls.map((call, index) => {
      const { args, validArguments } = this.parseArguments(
        call.function.arguments,
      );
      return {
        call,
        args,
        validArguments,
        cacheKey: validArguments
          ? this.getToolCallKey(call.function.name, args)
          : JSON.stringify([
              'invalid_json',
              call.function.name,
              call.function.arguments,
            ]),
        index,
      };
    });
    const state: ToolBatchState = {
      results: new Array<ExecutedToolCall>(toolCalls.length),
      inFlight: new Map(),
      started: [],
    };
    await this.runPool(prepared, context, cache, round, state);
    throwIfAborted(context.signal);
    return {
      messages: state.results.map((result) => result.message),
      executedToolCalls: state.results.reduce(
        (total, result) => total + result.executedToolCalls,
        0,
      ),
    };
  }

  private async runPool(
    calls: PreparedToolCall[],
    context: AgentToolContext,
    cache: AgentToolResultCache,
    round: number,
    state: ToolBatchState,
  ): Promise<void> {
    let next = 0;
    try {
      while (next < calls.length || state.inFlight.size > 0) {
        throwIfAborted(context.signal);
        if (state.failure) break;
        next = this.fillPool(calls, next, context, cache, round, state);
        if (state.failure) break;
        if (state.inFlight.size > 0) {
          const settled = await Promise.race(state.inFlight.values());
          state.inFlight.delete(settled.pending);
        }
      }
    } catch (error) {
      state.failure ??= { error };
    }
    // A cancelled or failed batch owns every started task until it settles.
    // The outer conversation task remains the boundary for fast cancellation.
    await Promise.allSettled(state.started);
    throwIfAborted(context.signal);
    if (state.failure) throw state.failure.error;
  }

  private fillPool(
    calls: PreparedToolCall[],
    next: number,
    context: AgentToolContext,
    cache: AgentToolResultCache,
    round: number,
    state: ToolBatchState,
  ): number {
    while (next < calls.length && !state.failure) {
      throwIfAborted(context.signal);
      const prepared = calls[next];
      // Reclassify the next original call after every wait; a call that became
      // exclusive stays an ordering barrier even when its result is cached.
      const parallel =
        prepared.validArguments &&
        this.registry.isConcurrencySafe(
          prepared.call.function.name,
          prepared.args,
        ) === true;
      const pending = cache.get(prepared.cacheKey);
      const shared = pending !== undefined && state.inFlight.has(pending);
      if (!parallel && state.inFlight.size > 0) break;
      if (
        parallel &&
        !shared &&
        state.inFlight.size >= this.maxParallelToolCalls
      ) {
        break;
      }
      this.startCall(prepared, context, cache, round, state);
      next += 1;
      if (!parallel) break;
    }
    return next;
  }

  private startCall(
    prepared: PreparedToolCall,
    context: AgentToolContext,
    cache: AgentToolResultCache,
    round: number,
    state: ToolBatchState,
  ): void {
    throwIfAborted(context.signal);
    const startedAt = Date.now();
    const existing = cache.get(prepared.cacheKey);
    const execution: ToolCallExecution = {
      prepared,
      pending: existing ?? this.createExecution(prepared, context, cache),
      cached: existing !== undefined,
      startedAt,
    };
    const observed = this.executeCall(execution, context, round).then(
      (result) => {
        try {
          throwIfAborted(context.signal);
          state.results[prepared.index] = result;
        } catch (error) {
          state.failure ??= { error };
        }
      },
      (error: unknown) => {
        state.failure ??= { error };
      },
    );
    const settled = observed.then(() => ({ pending: execution.pending }));
    state.started.push(settled);
    // Calls sharing one pending result contribute no additional pool slot.
    if (!state.inFlight.has(execution.pending)) {
      state.inFlight.set(execution.pending, settled);
    }
  }

  private createExecution(
    prepared: PreparedToolCall,
    context: AgentToolContext,
    cache: AgentToolResultCache,
  ): Promise<AgentToolResult> {
    let resolve!: (
      value: AgentToolResult | PromiseLike<AgentToolResult>,
    ) => void;
    let reject!: (error: unknown) => void;
    const pending = new Promise<AgentToolResult>(
      (resolvePending, rejectPending) => {
        resolve = resolvePending;
        reject = rejectPending;
      },
    );
    // Register before invoking the tool so reentrant or concurrent duplicates
    // observe the same promise. Dispatch follows classification without a wait.
    cache.set(prepared.cacheKey, pending);
    void pending.then(
      (result) => {
        if (
          result.isError &&
          result.error?.retryable === true &&
          cache.get(prepared.cacheKey) === pending
        ) {
          cache.delete(prepared.cacheKey);
        }
      },
      () => {
        if (cache.get(prepared.cacheKey) === pending)
          cache.delete(prepared.cacheKey);
      },
    );
    try {
      throwIfAborted(context.signal);
      if (!prepared.validArguments) {
        resolve(toolErrorResult('INVALID_ARGS', '工具参数必须是有效的 JSON。'));
        return pending;
      }
      const result = this.registry.execute(
        prepared.call.function.name,
        prepared.args,
        context,
      );
      resolve(
        result.then(async (value) => {
          throwIfAborted(context.signal);
          if (
            !this.resultStore ||
            value.isError ||
            prepared.call.function.name === 'read_tool_result'
          )
            return value;
          let retained: AgentToolResult;
          try {
            retained = await this.resultStore.retain(
              prepared.call.function.name,
              value,
              context,
            );
          } catch {
            throwIfAborted(context.signal);
            return value;
          }
          throwIfAborted(context.signal);
          return retained;
        }),
      );
    } catch (error) {
      reject(error);
    }
    return pending;
  }

  private async executeCall(
    execution: ToolCallExecution,
    context: AgentToolContext,
    round: number,
  ): Promise<ExecutedToolCall> {
    const { pending, cached, startedAt, prepared } = execution;
    const toolCall = prepared.call;
    let result: AgentToolResult;
    try {
      result = await pending;
    } catch (error) {
      throwIfAborted(context.signal);
      throw error;
    }
    throwIfAborted(context.signal);
    this.usageLogger.log({
      event: 'agent.tool.result',
      sessionKey: context.sessionKey,
      messageId: context.messageId,
      round: round + 1,
      metadata: {
        tool: toolCall.function.name,
        cached,
        resultCharacters: result.content.length,
        latencyMs: Date.now() - startedAt,
        ...(context.traceId ? { traceId: context.traceId } : {}),
      },
    });
    throwIfAborted(context.signal);
    return {
      message: {
        role: 'tool',
        content: result.content,
        tool_call_id: toolCall.id,
        name: toolCall.function.name,
      },
      executedToolCalls: cached ? 0 : 1,
    };
  }

  private parseArguments(input: string): {
    args: unknown;
    validArguments: boolean;
  } {
    try {
      return { args: JSON.parse(input || '{}'), validArguments: true };
    } catch {
      return { args: {}, validArguments: false };
    }
  }

  private getToolCallKey(name: string, args: unknown): string {
    // Match parsed JSON values recursively, retaining significant array order.
    return JSON.stringify([name, args], (_key, value: unknown): unknown => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return value;
      }
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => {
          if (left < right) return -1;
          return left > right ? 1 : 0;
        }),
      );
    });
  }
}
