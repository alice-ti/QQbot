import { AgentService } from '../agent.service.js';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { ConfigService } from '@nestjs/config';
import { ConversationContextService } from '../../context/conversation-context.service.js';
import { ConversationSummaryService } from '../../context/conversation-summary.service.js';
import { AgentUsageLogger } from '../../context/agent-usage-logger.service.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import type { AgentCompletion, AgentProvider } from '../../interfaces/index.js';

export const config = new ConfigService({
  qq: { appId: 'test-app' },
  agent: {
    maxToolRounds: 6,
    contextSafetyMarginTokens: 0,
  },
  deepseek: {
    model: 'test-model',
    modelProfiles: {
      'test-model': { contextWindowTokens: 10_048, maxOutputTokens: 2_048 },
    },
  },
  memory: {
    maxMessages: 20,
    maxSessions: 1000,
    idleTimeoutMs: 30 * 60 * 1000,
  },
});

export const createService = (
  provider: AgentProvider,
  memory = new ConversationMemoryService(config),
  registry = new AgentToolRegistryService(),
  imageUnderstanding?: {
    describe: (
      images: { url: string }[],
      prompt?: string,
      signal?: AbortSignal,
    ) => Promise<string>;
  },
  serviceConfig = config,
) => {
  const usageLogger = new AgentUsageLogger();
  const models = new AgentModelService(serviceConfig);
  const summaryService = new ConversationSummaryService(
    provider,
    usageLogger,
    models,
  );
  const contextService = new ConversationContextService(
    memory,
    summaryService,
    serviceConfig,
    models,
  );
  return new AgentService(
    provider,
    memory,
    registry,
    serviceConfig,
    contextService,
    usageLogger,
    models,
    {
      appendTurn: async () => undefined,
      clear: async () => undefined,
    } as never,
    new AgentToolExecutorService(registry, usageLogger, serviceConfig),
    imageUnderstanding,
  );
};

export const toolCompletion = (
  id: string,
  args: string,
  name = 'test_tool',
): AgentCompletion => ({
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id,
        type: 'function',
        function: { name, arguments: args },
      },
    ],
  },
});
