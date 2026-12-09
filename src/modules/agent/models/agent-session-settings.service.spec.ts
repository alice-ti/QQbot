import { ConfigService } from '@nestjs/config';
import { AgentModelService } from './agent-model.service.js';
import { AgentSessionSettingsService } from './agent-session-settings.service.js';

describe('AgentSessionSettingsService', () => {
  const create = () => {
    const config = new ConfigService({
      deepseek: { model: 'deepseek-v4-pro' },
      memory: { idleTimeoutMs: 1000, maxSessions: 2 },
    });
    return new AgentSessionSettingsService(
      new AgentModelService(config),
      config,
    );
  };

  it('isolates model and effort choices while preserving already captured profiles', () => {
    const settings = create();
    const original = settings.resolve('group:a:member:one');
    settings.setModel('group:a:member:one', 'deepseek-v4-flash');
    settings.setEffort('group:a:member:one', 'low');
    expect(settings.resolve('group:a:member:one')).toMatchObject({
      model: 'deepseek-v4-flash',
      reasoningEffort: 'low',
    });
    expect(settings.resolve('group:a:member:two').model).toBe(
      'deepseek-v4-pro',
    );
    expect(original.model).toBe('deepseek-v4-pro');
    expect(original.reasoningEffort).toBeUndefined();
    expect(Object.isFrozen(original)).toBe(true);
  });

  it('rejects unsupported models and efforts without replacing the current choice', () => {
    const settings = create();
    settings.setEffort('private:a', 'high');
    expect(() => settings.setModel('private:a', 'unconfigured')).toThrow();
    expect(() => settings.setEffort('private:a', 'ultra')).toThrow();
    expect(settings.resolve('private:a').reasoningEffort).toBe('high');
    settings.setEffort('private:a', 'default');
    expect(settings.resolve('private:a').reasoningEffort).toBeUndefined();
  });
});
