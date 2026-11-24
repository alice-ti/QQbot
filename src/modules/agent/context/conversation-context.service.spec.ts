import { ConfigService } from '@nestjs/config';
import { AgentUsageLogger } from './agent-usage-logger.service.js';
import { ConversationContextService } from './conversation-context.service.js';
import { ConversationSummaryService } from './conversation-summary.service.js';
import { ConversationMemoryService } from '../memory/conversation-memory.service.js';
import type { AgentCompletion, AgentProvider } from '../interfaces/index.js';

describe('ConversationContextService', () => {
  const createConfig = () =>
    new ConfigService({
      agent: {
        contextTokenBudget: 180,
        summaryTokenLimit: 60,
        summaryTriggerRatio: 0.8,
      },
      memory: {
        maxMessages: 20,
        maxSessions: 1000,
        idleTimeoutMs: 30 * 60 * 1000,
      },
    });

  const createService = (provider: AgentProvider) => {
    const config = createConfig();
    const memory = new ConversationMemoryService(config);
    const usage = new AgentUsageLogger();
    const summary = new ConversationSummaryService(provider, config, usage);
    return {
      memory,
      service: new ConversationContextService(memory, summary, config),
    };
  };

  it('summarizes dropped history and keeps the latest messages within budget', async () => {
    const completions: AgentCompletion[] = [
      ...Array.from({ length: 2 }, () => ({
        message: {
          role: 'assistant' as const,
          content: '用户希望保留的事实：已经选择蓝色主题；待完成：发布。',
        },
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
      })),
    ];
    const provider: AgentProvider = {
      complete: async () => completions.shift()!,
    };
    const { memory, service } = createService(provider);
    const sessionKey = 'session-1';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `历史消息 ${index}，包含一些需要被摘要保留的内容。`,
      })),
    );

    const prepared = await service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
    );

    expect(prepared.summarized).toBe(true);
    expect(memory.get(sessionKey).summary).toContain('蓝色主题');
    expect(prepared.messages.at(-1)).toEqual({
      role: 'user',
      content: '当前问题',
    });
  });

  it('drops old messages when summary generation fails', async () => {
    const provider: AgentProvider = {
      complete: async () => {
        throw new Error('summary unavailable');
      },
    };
    const { memory, service } = createService(provider);
    const sessionKey = 'session-2';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `很长的历史消息 ${index}。`,
      })),
    );

    const prepared = await service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
    );

    expect(prepared.truncated).toBe(true);
    expect(memory.get(sessionKey).messages.length).toBeLessThan(8);
  });
});
