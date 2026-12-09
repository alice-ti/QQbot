import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { AgentUsage } from '../interfaces/index.js';

@Injectable()
export class AgentUsageLogger {
  private readonly logger = new Logger(AgentUsageLogger.name);

  log(input: {
    event: string;
    sessionKey: string;
    messageId?: string;
    round?: number;
    estimatedPromptTokens?: number;
    usage?: AgentUsage;
    metadata?: Record<string, unknown>;
  }): void {
    this.logger.log(
      JSON.stringify({
        event: input.event,
        session: this.hash(input.sessionKey),
        ...(input.messageId ? { message: this.hash(input.messageId) } : {}),
        ...(input.round === undefined ? {} : { round: input.round }),
        ...(input.estimatedPromptTokens === undefined
          ? {}
          : { estimatedPromptTokens: input.estimatedPromptTokens }),
        promptTokens: input.usage?.promptTokens ?? null,
        completionTokens: input.usage?.completionTokens ?? null,
        ...(input.usage?.reasoningTokens === undefined
          ? {}
          : { reasoningTokens: input.usage.reasoningTokens }),
        totalTokens: input.usage?.totalTokens ?? null,
        ...(input.usage?.promptCacheHitTokens === undefined
          ? {}
          : { promptCacheHitTokens: input.usage.promptCacheHitTokens }),
        ...(input.usage?.promptCacheMissTokens === undefined
          ? {}
          : { promptCacheMissTokens: input.usage.promptCacheMissTokens }),
        ...(input.metadata ?? {}),
      }),
    );
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex').slice(0, 16);
  }
}
