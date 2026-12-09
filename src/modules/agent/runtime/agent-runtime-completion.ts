import type { Logger } from '@nestjs/common';
import { throwIfAborted } from '../../../common/cancellation.js';
import type {
  ConversationContextService,
  PreparedAgentContext,
} from '../context/conversation-context.service.js';
import type { AgentUsageLogger } from '../context/agent-usage-logger.service.js';
import type { AgentModelProfile } from '../models/agent-model.service.js';
import type {
  AgentCompletion,
  AgentCompletionOptions,
  AgentMessage,
  AgentProvider,
  AgentToolContext,
  AgentToolDefinition,
} from '../interfaces/index.js';
import type { AgentTurnTraceService } from './agent-turn-trace.service.js';

export type FinalizationReason = 'tool_round_limit' | 'repeated_tool_calls';

export interface CompletionContext extends AgentToolContext {
  tools: AgentToolDefinition[];
  prepared: PreparedAgentContext;
  modelProfile: AgentModelProfile;
  deadlineAt?: number;
  onContentDelta?: AgentCompletionOptions['onContentDelta'];
  onRoundStart?: () => void | Promise<void>;
}

interface CompletionDependencies {
  provider: AgentProvider;
  contextService: ConversationContextService;
  usageLogger: AgentUsageLogger;
  turnTrace?: AgentTurnTraceService;
  logger: Logger;
}

export async function completeAgentRound(
  dependencies: CompletionDependencies,
  messages: AgentMessage[],
  round: number,
  context: CompletionContext,
  finalizationReason?: FinalizationReason,
): Promise<{ messages: AgentMessage[]; completion?: AgentCompletion }> {
  const { provider, contextService, usageLogger, turnTrace, logger } =
    dependencies;
  const { sessionKey, messageId, tools, prepared, modelProfile } = context;
  const finalizing = finalizationReason !== undefined;
  if (finalizing) {
    messages = messages.map((message, index) =>
      index === 0
        ? {
            ...message,
            content: `${message.content ?? ''}\n\n本次工具调用已结束。请直接基于已有结果回答当前问题，不再请求工具。若证据不足或任务未完成，请说明已知结果和未完成的部分，不要声称未执行的操作已完成。`,
          }
        : message,
    );
  }
  const runtimeContext = contextService.fitRuntimeMessages(
    messages,
    tools,
    modelProfile,
  );
  messages = runtimeContext.messages;
  const startedAt = Date.now();
  turnTrace?.phase(context.traceId, 'model', {
    model: modelProfile.model,
    round: round + 1,
    remainingDeadlineMs:
      context.deadlineAt === undefined
        ? undefined
        : Math.max(0, context.deadlineAt - startedAt),
  });
  let completion: AgentCompletion;
  try {
    throwIfAborted(context.signal);
    await context.onRoundStart?.();
    throwIfAborted(context.signal);
    completion = await provider.complete(messages, tools, {
      model: modelProfile.model,
      ...(modelProfile.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: modelProfile.reasoningEffort }),
      ...(context.deadlineAt === undefined
        ? {}
        : { deadlineAt: context.deadlineAt }),
      ...(finalizing ? { toolChoice: 'none' } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
      ...(context.onContentDelta
        ? { onContentDelta: context.onContentDelta }
        : {}),
    });
  } catch (error) {
    throwIfAborted(context.signal);
    if (!finalizing || (error as { name?: string })?.name === 'AbortError')
      throw error;
    logger.warn('Agent finalization request failed');
    return { messages };
  }
  throwIfAborted(context.signal);
  const metadata = {
    model: modelProfile.model,
    finishReason: completion.finishReason,
    round: round + 1,
    latencyMs: Date.now() - startedAt,
    ...(completion.firstTokenLatencyMs === undefined
      ? {}
      : { firstTokenLatencyMs: completion.firstTokenLatencyMs }),
  };
  usageLogger.log({
    event: 'agent.completion.usage',
    sessionKey,
    messageId,
    round: round + 1,
    estimatedPromptTokens: runtimeContext.estimatedPromptTokens,
    usage: completion.usage,
    metadata: {
      ...metadata,
      inputTokenBudget: modelProfile.inputTokenBudget,
      contextMessages: messages.length,
      summarized: prepared.summarized,
      truncated: prepared.truncated || runtimeContext.truncated,
      finalizing,
      ...(context.traceId ? { traceId: context.traceId } : {}),
      ...(finalizing ? { finalizationReason } : {}),
    },
  });
  turnTrace?.phase(context.traceId, 'model', {
    ...metadata,
    ...completion.usage,
  });
  return { messages, completion };
}
