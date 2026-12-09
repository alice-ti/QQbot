import type { Readable } from 'node:stream';
import { runWithAbort, throwIfAborted } from '../../../common/cancellation.js';
import type {
  AgentCompletion,
  AgentCompletionOptions,
  AgentToolCall,
} from '../interfaces/agent-message.interface.js';
import {
  AgentEmptyCompletionError,
  AgentIncompleteStreamError,
  markAgentRequestNonRetryable,
} from './agent-request-error.js';
import { readDeepSeekUsage } from './deepseek-response.js';
import type { DeepSeekUsage } from './deepseek-response.js';
import { readServerSentEvents } from './server-sent-events.js';

interface ToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface DeepSeekChunk {
  choices?: Array<{
    index?: number;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ToolDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: DeepSeekUsage | null;
  error?: unknown;
}

export interface DeepSeekStreamOptions {
  readonly signal?: AbortSignal;
  readonly onContentDelta: NonNullable<
    AgentCompletionOptions['onContentDelta']
  >;
  readonly startedAt: number;
}

class DeepSeekStreamAccumulator {
  private readonly tools = new Map<number, AgentToolCall>();
  private content = '';
  private reasoning = '';
  private finishReason?: string;
  private usage?: DeepSeekUsage;
  private firstTokenLatencyMs?: number;
  private sawChoice = false;
  delivered = false;
  callbackFailed = false;

  constructor(private readonly options: DeepSeekStreamOptions) {}

  async append(data: string): Promise<void> {
    const chunk = JSON.parse(data) as DeepSeekChunk;
    if (chunk.error)
      throw new Error('DeepSeek stream returned an error response');
    if (chunk.usage) this.usage = chunk.usage;
    const choice = chunk.choices?.find(
      (entry) => entry.index === 0 || entry.index === undefined,
    );
    if (!choice) return;
    this.sawChoice = true;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (typeof delta?.reasoning_content === 'string')
      this.reasoning += delta.reasoning_content;
    for (const tool of delta?.tool_calls ?? []) this.appendTool(tool);
    if (typeof delta?.content !== 'string' || !delta.content) return;
    this.content += delta.content;
    this.delivered = true;
    this.firstTokenLatencyMs ??= Math.max(
      0,
      Date.now() - this.options.startedAt,
    );
    try {
      await runWithAbort(async () => {
        await this.options.onContentDelta(delta.content);
      }, this.options.signal);
    } catch (error) {
      this.callbackFailed = true;
      throw markAgentRequestNonRetryable(error);
    }
    throwIfAborted(this.options.signal);
  }

  complete(done: boolean): AgentCompletion {
    if (!this.sawChoice && done) throw new AgentEmptyCompletionError();
    if (!done || !this.finishReason) throw new AgentIncompleteStreamError();
    const tools =
      this.finishReason === 'tool_calls' ? this.completeTools() : [];
    return {
      ...this.baseCompletion(this.finishReason),
      message: {
        role: 'assistant',
        content:
          this.finishReason === 'content_filter' ? null : this.content || null,
        ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
        ...(tools.length > 0 ? { tool_calls: tools } : {}),
      },
    };
  }

  interrupted(): AgentCompletion {
    return {
      ...this.baseCompletion('aborted'),
      message: {
        role: 'assistant',
        content: this.content,
        ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
      },
    };
  }

  private appendTool(delta: ToolDelta): void {
    if (!Number.isSafeInteger(delta.index) || delta.index < 0) {
      throw new Error('DeepSeek stream returned an invalid tool index');
    }
    const tool = this.tools.get(delta.index) ?? {
      id: '',
      type: 'function',
      function: { name: '', arguments: '' },
    };
    if (typeof delta.id === 'string') tool.id += delta.id;
    if (typeof delta.function?.name === 'string')
      tool.function.name += delta.function.name;
    if (typeof delta.function?.arguments === 'string')
      tool.function.arguments += delta.function.arguments;
    this.tools.set(delta.index, tool);
  }

  private completeTools(): AgentToolCall[] {
    const entries = [...this.tools.entries()].sort(
      ([left], [right]) => left - right,
    );
    if (entries.length === 0) throw new AgentIncompleteStreamError();
    for (const [position, [index, tool]] of entries.entries()) {
      if (position !== index || !tool.id || !tool.function.name)
        throw new AgentIncompleteStreamError();
    }
    return entries.map(([, tool]) => tool);
  }

  private baseCompletion(
    finishReason: string,
  ): Omit<AgentCompletion, 'message'> {
    return {
      finishReason,
      usage: readDeepSeekUsage(this.usage),
      ...(this.firstTokenLatencyMs === undefined
        ? {}
        : { firstTokenLatencyMs: this.firstTokenLatencyMs }),
    };
  }
}

export async function readDeepSeekStream(
  source: Readable,
  options: DeepSeekStreamOptions,
): Promise<AgentCompletion> {
  const accumulator = new DeepSeekStreamAccumulator(options);
  const onAbort = () => source.destroy();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    throwIfAborted(options.signal);
    let done = false;
    for await (const data of readServerSentEvents(source, options.signal)) {
      throwIfAborted(options.signal);
      if (data.trim() === '[DONE]') {
        done = true;
        break;
      }
      if (data.trim()) await accumulator.append(data);
    }
    throwIfAborted(options.signal);
    return accumulator.complete(done);
  } catch (error) {
    throwIfAborted(options.signal);
    if (accumulator.callbackFailed) throw error;
    if (accumulator.delivered) return accumulator.interrupted();
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ERR_STREAM_PREMATURE_CLOSE'
    ) {
      throw new AgentIncompleteStreamError();
    }
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    source.destroy();
  }
}
