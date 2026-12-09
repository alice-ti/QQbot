import type { AgentCompletion, AgentProvider } from '../../interfaces/index.js';
import { estimateMessagesTokens } from '../agent-token-estimator.js';
import { createService } from './conversation-context.fixture.js';

describe('ConversationContextService', () => {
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

  it('does not compact a new conversation when a cancelled summary resolves late', async () => {
    let markStarted!: () => void;
    let resolveSummary!: (value: AgentCompletion) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const completion = new Promise<AgentCompletion>((resolve) => {
      resolveSummary = resolve;
    });
    const controller = new AbortController();
    const { memory, service } = createService({
      complete: (_messages, _tools, options) => {
        expect(options?.signal).toBe(controller.signal);
        markStarted();
        return completion;
      },
    });
    const sessionKey = 'cancelled-summary';
    memory.append(
      sessionKey,
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `需要被摘要的历史消息 ${index}，保留这些事实。`,
      })),
    );
    const prepared = service.prepare(
      sessionKey,
      { role: 'system', content: '系统提示词' },
      { role: 'user', content: '当前问题' },
      [],
      controller.signal,
    );
    await started;
    const reason = new DOMException('User stopped', 'AbortError');
    controller.abort(reason);
    memory.clear(sessionKey);
    memory.append(sessionKey, { role: 'user', content: '新会话' });
    resolveSummary({ message: { role: 'assistant', content: '过期摘要' } });
    await expect(prepared).rejects.toBe(reason);
    expect(memory.get(sessionKey)).toEqual({
      summary: undefined,
      messages: [{ role: 'user', content: '新会话' }],
    });
  });

  it('rechecks the complete budget after generating a fresh summary', async () => {
    let summaries = 0;
    const { memory, service } = createService({
      complete: async () => {
        summaries += 1;
        return {
          message: {
            role: 'assistant',
            content: '新摘要中的已确认事实'.repeat(100),
          },
        };
      },
    });
    memory.append(
      'fresh-summary',
      ...Array.from({ length: 8 }, (_, index) => ({
        role: (index % 2 === 0 ? 'user' : 'assistant') as const,
        content: `older conversation ${index} `.repeat(20),
      })),
    );

    const prepared = await service.prepare(
      'fresh-summary',
      { role: 'system', content: 'system' },
      { role: 'user', content: 'current question' },
      [],
    );

    expect(summaries).toBeGreaterThan(0);
    expect(prepared.summarized).toBe(true);
    expect(prepared.messages.at(-1)).toEqual({
      role: 'user',
      content: 'current question',
    });
    expect(estimateMessagesTokens(prepared.messages)).toBeLessThanOrEqual(180);
  });

  it('fits prepared input using its serialized size and retains the current user message', async () => {
    const { service } = createService({
      complete: async () => {
        throw new Error('no history should need summarizing');
      },
    });
    const prepared = await service.prepare(
      'escaped-input',
      { role: 'system', content: 'system' },
      { role: 'user', content: '"\\\n😀'.repeat(3000) },
      [],
    );
    expect(prepared.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
    expect(prepared.messages[1].content).toContain('消息因上下文预算被截断');
    expect(estimateMessagesTokens(prepared.messages)).toBeLessThanOrEqual(180);
    expect(prepared.truncated).toBe(true);
  });
});
