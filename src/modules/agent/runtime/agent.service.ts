import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConversationMemoryService } from '../memory/conversation-memory.service.js';
import { AgentToolRegistryService } from '../tools/agent-tool-registry.service.js';
import { ConversationContextService } from '../context/conversation-context.service.js';
import { AgentUsageLogger } from '../context/agent-usage-logger.service.js';
import { ConversationHistoryService } from '../../history/conversation-history.service.js';
import { AgentModelService } from '../models/agent-model.service.js';
import type { AgentModelProfile } from '../models/agent-model.service.js';
import { throwIfAborted } from '../../../common/cancellation.js';
import { AgentToolExecutorService } from './agent-tool-executor.service.js';
import type { AgentToolResultCache } from './agent-tool-executor.service.js';
import { decideAgentCompletion } from './agent-completion-policy.js';
import { AgentSessionSettingsService } from '../models/agent-session-settings.service.js';
import { getAgentSessionKey } from './agent-session-key.js';
import { appendAgentFollowUps } from './agent-follow-up.js';
import type { AgentFollowUp } from './agent-follow-up.js';
import { AgentTurnTraceService } from './agent-turn-trace.service.js';
import { finishFailedAgentTurn } from './agent-turn-failure.js';
import type { AgentReplyOutcome } from './agent-completion-policy.js';
import { buildAgentSystemMessage } from './agent-system-message.js';
import { buildAgentUserContent } from './agent-user-content.js';
import { ToolResultStoreService } from '../artifacts/tool-result-store.service.js';
import { completeAgentRound } from './agent-runtime-completion.js';
import type {
  CompletionContext,
  FinalizationReason,
} from './agent-runtime-completion.js';
import type {
  AgentCompletion,
  AgentCompletionOptions,
  AgentMessage,
  AgentProvider,
} from '../interfaces/index.js';
import type {
  ImageInput,
  ImageUnderstandingProvider,
} from '../../vision/interfaces/image-understanding.interface.js';

const INCOMPLETE_REPLY = '这次未能完成最终答复，请缩小问题范围后再试。';

export type AgentSession =
  | { scope?: 'group'; groupOpenid: string; userOpenid?: string }
  | { scope: 'group-member'; groupOpenid: string; userOpenid: string }
  | { scope: 'user'; userOpenid: string; groupOpenid?: never };

export type AgentRequest = AgentSession & {
  content: string;
  messageId: string;
  images?: ImageInput[];
  sendTts?: (text: string, voiceId?: string) => Promise<void>;
  signal?: AbortSignal;
  deadlineAt?: number;
  traceId?: string;
  takeFollowUp?: () => AgentFollowUp[];
  onContentDelta?: AgentCompletionOptions['onContentDelta'];
  onRoundStart?: () => void | Promise<void>;
};

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);
  private readonly maxToolRounds: number;
  private readonly appId: string;
  private readonly streamingEnabled: boolean;

  constructor(
    @Inject('AGENT_PROVIDER') private readonly provider: AgentProvider,
    private readonly memory: ConversationMemoryService,
    private readonly tools: AgentToolRegistryService,
    private readonly configService: ConfigService,
    private readonly contextService: ConversationContextService,
    private readonly usageLogger: AgentUsageLogger,
    private readonly models: AgentModelService,
    private readonly history: ConversationHistoryService,
    private readonly toolExecutor: AgentToolExecutorService,
    @Optional()
    @Inject('IMAGE_UNDERSTANDING_PROVIDER')
    private readonly imageUnderstanding?: ImageUnderstandingProvider,
    @Optional() private readonly sessionSettings?: AgentSessionSettingsService,
    @Optional() private readonly turnTrace?: AgentTurnTraceService,
    @Optional() private readonly resultStore?: ToolResultStoreService,
  ) {
    this.appId = this.configService.get<string>('qq.appId') ?? 'default';
    this.streamingEnabled =
      this.configService.get<boolean>('agent.streamingEnabled') ?? true;
    if (typeof this.streamingEnabled !== 'boolean') {
      throw new Error('agent.streamingEnabled must be a boolean');
    }
    this.maxToolRounds =
      this.configService.get<number>('agent.maxToolRounds') ?? 6;
    if (!Number.isSafeInteger(this.maxToolRounds) || this.maxToolRounds <= 0) {
      throw new Error('agent.maxToolRounds must be a positive integer');
    }
  }

  async reply(request: AgentRequest): Promise<string> {
    const sessionKey = this.getSessionKey(request);
    const traceId =
      this.turnTrace?.begin(sessionKey, request.messageId, request.traceId) ??
      request.traceId;
    const traced = { ...request, traceId };
    try {
      return await this.runTurn(traced, sessionKey);
    } catch (error) {
      finishFailedAgentTurn(this.turnTrace, traced, error);
      throw error;
    }
  }

  private async runTurn(
    request: AgentRequest,
    sessionKey: string,
  ): Promise<string> {
    try {
      throwIfAborted(request.signal);
      const modelProfile =
        this.sessionSettings?.resolve(sessionKey) ?? this.models.resolve();
      this.turnTrace?.phase(request.traceId, 'preparing', {
        model: modelProfile.model,
      });
      await this.memory.restore(sessionKey, request.signal);
      const userContent = await buildAgentUserContent(
        request,
        this.imageUnderstanding,
        this.logger,
      );
      throwIfAborted(request.signal);
      const turn = await this.prepareTurn(
        request,
        sessionKey,
        modelProfile,
        userContent,
      );
      const { userMessage, completionContext } = turn;
      let messages = turn.messages;
      const toolResults: AgentToolResultCache = new Map();
      let finalizationReason: FinalizationReason | undefined;

      // The final request is reserved for a text answer after all allowed tool
      // rounds. A round containing only cached calls ends tool use early.
      for (let round = 0; round <= this.maxToolRounds; round += 1) {
        throwIfAborted(request.signal);
        messages = appendAgentFollowUps(
          messages,
          userMessage,
          request.takeFollowUp?.() ?? [],
        );
        const finalizing = finalizationReason !== undefined;
        const result = await this.completeRound(
          messages,
          round,
          completionContext,
          finalizationReason,
        );
        messages = result.messages;
        if (!result.completion) {
          return this.rememberReply(
            sessionKey,
            userMessage,
            INCOMPLETE_REPLY,
            request,
            'incomplete',
          );
        }
        const completion = result.completion;
        const assistantMessage = completion.message;
        messages.push(assistantMessage);

        const decision = decideAgentCompletion(completion, finalizing);
        if (decision.kind === 'reply') {
          return this.rememberReply(
            sessionKey,
            userMessage,
            decision.content,
            request,
            decision.outcome,
          );
        }

        this.turnTrace?.phase(request.traceId, 'tools', {
          round: round + 1,
          toolCount: assistantMessage.tool_calls?.length ?? 0,
        });
        const execution = await this.toolExecutor.execute(
          assistantMessage.tool_calls ?? [],
          completionContext,
          toolResults,
          round,
        );
        throwIfAborted(request.signal);
        messages.push(...execution.messages);
        if (execution.executedToolCalls === 0) {
          finalizationReason = 'repeated_tool_calls';
        } else if (round + 1 === this.maxToolRounds) {
          finalizationReason = 'tool_round_limit';
        }
      }

      return this.rememberReply(
        sessionKey,
        userMessage,
        INCOMPLETE_REPLY,
        request,
        'incomplete',
      );
    } catch (error) {
      finishFailedAgentTurn(this.turnTrace, request, error);
      throwIfAborted(request.signal);
      if (error instanceof Error && error.name === 'AbortError') throw error;
      this.logger.error(
        `Agent reply failed for ${sessionKey}`,
        error instanceof Error ? error.stack : undefined,
      );
      if (
        error instanceof Error &&
        error.message === 'DEEPSEEK_API_KEY is not configured'
      ) {
        return '当前还没有配置 DeepSeek API，暂时无法进行智能对话。';
      }
      return '抱歉，我现在暂时无法处理这条消息，请稍后再试。';
    }
  }

  private async prepareTurn(
    request: AgentRequest,
    sessionKey: string,
    modelProfile: AgentModelProfile,
    userContent: string,
  ) {
    const userMessage: AgentMessage = { role: 'user', content: userContent };
    const tools = this.tools.getDefinitions();
    const prepared = await this.contextService.prepare(
      sessionKey,
      {
        role: 'system',
        content: buildAgentSystemMessage(request.scope === 'user'),
      },
      userMessage,
      tools,
      request.signal,
      modelProfile,
    );
    throwIfAborted(request.signal);
    const completionContext: CompletionContext = {
      sessionKey,
      groupOpenid: request.groupOpenid,
      messageId: request.messageId,
      userOpenid: request.userOpenid,
      sendTts: request.sendTts,
      signal: request.signal,
      tools,
      prepared,
      modelProfile,
      deadlineAt: request.deadlineAt,
      traceId: request.traceId,
      ...(this.streamingEnabled && request.onContentDelta
        ? {
            onContentDelta: request.onContentDelta,
            onRoundStart: request.onRoundStart,
          }
        : {}),
    };
    return { userMessage, messages: prepared.messages, completionContext };
  }

  private async completeRound(
    messages: AgentMessage[],
    round: number,
    context: CompletionContext,
    finalizationReason?: FinalizationReason,
  ): Promise<{ messages: AgentMessage[]; completion?: AgentCompletion }> {
    return completeAgentRound(
      {
        provider: this.provider,
        contextService: this.contextService,
        usageLogger: this.usageLogger,
        turnTrace: this.turnTrace,
        logger: this.logger,
      },
      messages,
      round,
      context,
      finalizationReason,
    );
  }

  private async rememberReply(
    sessionKey: string,
    userMessage: AgentMessage,
    content: string,
    request: Pick<AgentRequest, 'messageId' | 'signal' | 'traceId'>,
    outcome: AgentReplyOutcome = 'completed',
  ): Promise<string> {
    throwIfAborted(request.signal);
    this.turnTrace?.phase(request.traceId, 'archiving');
    try {
      await this.history.appendTurn(
        sessionKey,
        {
          messageId: request.messageId,
          userContent: userMessage.content ?? '',
          assistantContent: content,
        },
        request.signal,
      );
    } catch (error: unknown) {
      throwIfAborted(request.signal);
      if (error instanceof Error && error.name === 'AbortError') throw error;
      this.logger.warn('Conversation history archive write failed');
    }
    throwIfAborted(request.signal);
    this.memory.append(sessionKey, userMessage, { role: 'assistant', content });
    this.turnTrace?.finish(request.traceId, outcome);
    return content;
  }

  async clearSession(
    groupOpenid: string,
    userOpenid?: string,
    scope: 'group' | 'user' = 'group',
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    let session: AgentSession = { scope: 'group', groupOpenid };
    if (scope === 'user') {
      session = { scope, userOpenid: userOpenid ?? groupOpenid };
    } else if (userOpenid) {
      session = { scope: 'group-member', groupOpenid, userOpenid };
    }
    const sessionKey = this.getSessionKey(session);
    await this.history.clear(sessionKey, signal);
    await this.resultStore?.clear(sessionKey);
    throwIfAborted(signal);
    await this.memory.clearPersisted(sessionKey);
    await this.memory.flush();
    throwIfAborted(signal);
  }

  private getSessionKey(request: AgentSession): string {
    return getAgentSessionKey(this.appId, request);
  }
}
