import { ConfigService } from '@nestjs/config';
import { AgentSettingsCommandHandler } from './agent-settings-command.handler.js';
import { AgentSessionSettingsService } from '../../agent/models/agent-session-settings.service.js';
import { AgentModelService } from '../../agent/models/agent-model.service.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';

describe('AgentSettingsCommandHandler', () => {
  const message = (
    content: string,
    overrides: Partial<BotMessage> = {},
  ): BotMessage => ({
    scope: 'group',
    peerId: 'group-1',
    userOpenid: 'user-1',
    id: 'command',
    content,
    images: [],
    mentioned: true,
    ...overrides,
  });
  const createHandler = () => {
    const config = new ConfigService({ qq: { appId: 'test-app' } });
    const settings = new AgentSessionSettingsService(
      new AgentModelService(config),
      config,
    );
    const handler = new AgentSettingsCommandHandler(settings, config);
    return { settings, handler, config };
  };

  it('switches only the current group member and preserves independent private selections', () => {
    const { settings, handler } = createHandler();
    expect(handler.replyFor(message('/model deepseek-flash'))).toContain(
      'deepseek-flash',
    );
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1').model,
    ).toBe('deepseek-flash');
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-2').model,
    ).toBe('deepseek-v4-pro');
    expect(
      settings.resolve('qqbot:test-app:group:group-2:user:user-1').model,
    ).toBe('deepseek-v4-pro');
    expect(settings.resolve('qqbot:test-app:user:user-1').model).toBe(
      'deepseek-v4-pro',
    );
    handler.replyFor(
      message('/MODEL deepseek-flash', { scope: 'user', peerId: 'user-1' }),
    );
    handler.replyFor(message('/MODEL default'));
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1').model,
    ).toBe('deepseek-v4-pro');
    expect(settings.resolve('qqbot:test-app:user:user-1').model).toBe(
      'deepseek-flash',
    );
  });

  it('supports effort selection, viewing, and reset without changing other sessions', () => {
    const { settings, handler } = createHandler();
    expect(handler.replyFor(message('/EFFORT low'))).toContain('low');
    expect(handler.replyFor(message('/effort'))).toContain('low');
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1')
        .reasoningEffort,
    ).toBe('low');
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-2')
        .reasoningEffort,
    ).toBeUndefined();
    expect(handler.replyFor(message('/EFFORT default'))).toContain(
      '服务商默认',
    );
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1')
        .reasoningEffort,
    ).toBeUndefined();
  });

  it('shows available models without sending the command through the model', () => {
    const { handler } = createHandler();
    const reply = handler.replyFor(message('/MODEL'));
    expect(reply).toContain('当前模型：deepseek-v4-pro');
    expect(reply).toContain('deepseek-flash');
    expect(reply).toContain('/MODEL default');
  });

  it.each([
    '/MODEL nonexistent',
    '/EFFORT ultra',
    '/MODEL a b',
    '/EFFORT low high',
  ])('returns a safe Chinese error for %s', (content) => {
    const { handler, settings } = createHandler();
    const reply = handler.replyFor(message(content));
    expect(reply).toMatch(/未知|无效|用法/);
    expect(reply).not.toContain('Error:');
    expect(reply).not.toContain('deepseek.modelProfiles');
    expect(
      settings.resolve('qqbot:test-app:group:group-1:user:user-1').model,
    ).toBe('deepseek-v4-pro');
  });

  it('rejects shared group settings when the member identity is missing', () => {
    const { handler } = createHandler();
    expect(
      handler.replyFor(
        message('/MODEL deepseek-flash', { userOpenid: undefined }),
      ),
    ).toContain('缺少成员标识');
  });

  it('does not mistake command prefixes for complete commands', () => {
    const { handler } = createHandler();
    expect(handler.replyFor(message('/MODELX'))).toBeUndefined();
    expect(handler.replyFor(message('请用 /MODEL'))).toBeUndefined();
  });

  it('reports current task metadata using the same isolated session key without exposing content', () => {
    const { settings, config } = createHandler();
    const queries: string[] = [];
    const handler = new AgentSettingsCommandHandler(settings, config, {
      getStatus: (sessionKey: string) => {
        queries.push(sessionKey);
        return {
          traceId: 'trace-12345678',
          status: 'running',
          phase: 'tools',
          model: 'deepseek-v4-pro',
          elapsedMs: 12_345,
          content: 'SECRET conversation',
        };
      },
    } as never);
    const reply = handler.replyFor(message('/status'));
    expect(queries).toEqual(['qqbot:test-app:group:group-1:user:user-1']);
    expect(reply).toContain('执行工具中');
    expect(reply).toContain('12.3 秒');
    expect(reply).toContain('deepseek-v4-pro');
    expect(reply).not.toContain('SECRET');
  });
});
