import { ConfigService } from '@nestjs/config';
import { AgentUsageLogger } from '../agent-usage-logger.service.js';
import { ConversationContextService } from '../conversation-context.service.js';
import { ConversationSummaryService } from '../conversation-summary.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import type { AgentProvider } from '../../interfaces/index.js';
import { AgentModelService } from '../../models/agent-model.service.js';

export const createConfig = () =>
  new ConfigService({
    agent: {
      contextSafetyMarginTokens: 20,
      summaryTokenLimit: 60,
      summaryTriggerRatio: 0.8,
    },
    deepseek: {
      model: 'test-model',
      modelProfiles: {
        'test-model': { contextWindowTokens: 260, maxOutputTokens: 60 },
      },
    },
    memory: {
      maxMessages: 20,
      maxSessions: 1000,
      idleTimeoutMs: 30 * 60 * 1000,
    },
  });

export const createService = (provider: AgentProvider) => {
  const config = createConfig();
  const memory = new ConversationMemoryService(config);
  const usage = new AgentUsageLogger();
  const models = new AgentModelService(config);
  const summary = new ConversationSummaryService(provider, usage, models);
  return {
    memory,
    service: new ConversationContextService(memory, summary, config, models),
  };
};

export const runtimeService = (budget = 8_000) => {
  const config = new ConfigService({
    agent: { contextSafetyMarginTokens: 8_192 },
    deepseek: {
      model: 'test-model',
      modelProfiles: {
        'test-model': {
          contextWindowTokens: budget + 2_048 + 8_192,
          maxOutputTokens: 2_048,
        },
      },
    },
  });
  return new ConversationContextService(
    new ConversationMemoryService(config),
    {} as never,
    config,
    new AgentModelService(config),
  );
};

export const toolCall = (id: string) => ({
  id,
  type: 'function' as const,
  function: { name: 'web_search', arguments: '{"query":"latest news"}' },
});
