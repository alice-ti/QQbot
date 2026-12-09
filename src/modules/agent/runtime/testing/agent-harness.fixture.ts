import { ConfigService } from '@nestjs/config';
import { AgentService } from '../agent.service.js';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import { AgentTurnTraceService } from '../agent-turn-trace.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from '../../memory/conversation-memory.service.js';
import { ConversationContextService } from '../../context/conversation-context.service.js';
import { ConversationSummaryService } from '../../context/conversation-summary.service.js';
import { AgentUsageLogger } from '../../context/agent-usage-logger.service.js';
import { AgentModelService } from '../../models/agent-model.service.js';
import { AgentSessionSettingsService } from '../../models/agent-session-settings.service.js';
import type { AgentProvider } from '../../interfaces/index.js';
import type { HistoryTurnInput } from '../../../history/conversation-history.service.js';

export function harnessConfig(
  memory: Record<string, unknown> = {},
): ConfigService {
  return new ConfigService({
    qq: { appId: 'harness-app' },
    agent: { maxToolRounds: 3, contextSafetyMarginTokens: 0 },
    deepseek: {
      model: 'primary-model',
      reasoningEffort: 'high',
      modelProfiles: {
        'primary-model': {
          contextWindowTokens: 50_000,
          maxOutputTokens: 6_000,
        },
        'secondary-model': {
          contextWindowTokens: 25_000,
          maxOutputTokens: 4_000,
        },
      },
    },
    memory: { maxMessages: 20, ...memory },
  });
}

export function createHarness(
  provider: AgentProvider,
  options: { config?: ConfigService; memory?: ConversationMemoryService } = {},
) {
  const config = options.config ?? harnessConfig();
  const memory = options.memory ?? new ConversationMemoryService(config);
  const registry = new AgentToolRegistryService();
  const usage = new AgentUsageLogger();
  const models = new AgentModelService(config);
  const settings = new AgentSessionSettingsService(models, config);
  const trace = new AgentTurnTraceService(config);
  const historyWrites: Array<HistoryTurnInput & { sessionKey: string }> = [];
  const history = {
    appendTurn: async (sessionKey: string, turn: HistoryTurnInput) => {
      historyWrites.push({ sessionKey, ...turn });
    },
    clear: async () => undefined,
  };
  const context = new ConversationContextService(
    memory,
    new ConversationSummaryService(provider, usage, models),
    config,
    models,
  );
  const agent = new AgentService(
    provider,
    memory,
    registry,
    config,
    context,
    usage,
    models,
    history as never,
    new AgentToolExecutorService(registry, usage, config),
    undefined,
    settings,
    trace,
  );
  return { agent, memory, registry, settings, trace, historyWrites };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
