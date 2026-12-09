import { ConfigService } from '@nestjs/config';
import { AgentToolExecutorService } from '../agent-tool-executor.service.js';
import type { AgentToolResultCache } from '../agent-tool-executor.service.js';
import { AgentToolRegistryService } from '../../tools/agent-tool-registry.service.js';
import type { AgentUsageLogger } from '../../context/agent-usage-logger.service.js';
import type {
  AgentTool,
  AgentToolCall,
  AgentToolContext,
} from '../../interfaces/index.js';

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export const flushTasks = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

export function toolCall(
  id: string,
  name = 'web_search',
  args: unknown = { query: id },
): AgentToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

export function createExecutor(
  maxParallelToolCalls?: number,
  maxParallelSearches?: number,
) {
  const registry = new AgentToolRegistryService();
  const logs: Array<Parameters<AgentUsageLogger['log']>[0]> = [];
  const usage = {
    log: (input: Parameters<AgentUsageLogger['log']>[0]) => logs.push(input),
  } as unknown as AgentUsageLogger;
  const config = new ConfigService({
    agent: { maxParallelToolCalls, maxParallelSearches },
  });
  const executor = new AgentToolExecutorService(registry, usage, config);
  const context: AgentToolContext = {
    sessionKey: 'test-session',
    messageId: 'test-message',
    userOpenid: 'test-user',
  };
  const cache: AgentToolResultCache = new Map();
  const register = (
    name: string,
    execute: AgentTool['execute'],
    isConcurrencySafe?: AgentTool['isConcurrencySafe'],
  ) => {
    registry.register({
      definition: {
        name,
        description: 'Controlled test tool',
        parameters: { type: 'object' },
      },
      execute,
      ...(isConcurrencySafe ? { isConcurrencySafe } : {}),
    });
  };
  return { executor, registry, context, cache, logs, register, usage, config };
}
