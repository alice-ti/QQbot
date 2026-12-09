import { ConfigService } from '@nestjs/config';
import { AgentModelService } from './agent-model.service.js';

describe('AgentModelService', () => {
  const changedEnvironmentKeys = ['deepseek.model', 'deepseek.modelProfiles'];
  let previousEnvironment: Array<[string, string | undefined]>;

  beforeEach(() => {
    previousEnvironment = changedEnvironmentKeys.map((key) => [
      key,
      process.env[key],
    ]);
  });

  afterEach(() => {
    // ConfigService.set() also writes process.env. Restore only these test
    // configuration keys so a later model fixture cannot inherit a switch.
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('resolves a new model snapshot on each call without changing in-flight snapshots', () => {
    const config = new ConfigService({
      deepseek: {
        model: 'large-model',
        modelProfiles: {
          'large-model': { contextWindowTokens: 128_000 },
          'small-model': { contextWindowTokens: 16_000 },
        },
      },
      agent: { outputTokenLimit: 2_048, contextSafetyMarginTokens: 1_000 },
    });
    const resolver = new AgentModelService(config);
    const original = resolver.resolve();

    config.set('deepseek.model', 'small-model');
    const switched = resolver.resolve();

    expect(switched).toMatchObject({
      model: 'small-model',
      contextWindowTokens: 16_000,
      inputTokenBudget: 12_952,
      summaryInputTokenBudget: 14_000,
    });
    expect(original).toMatchObject({
      model: 'large-model',
      contextWindowTokens: 128_000,
      inputTokenBudget: 124_952,
    });
    expect(Object.isFrozen(original)).toBe(true);
    expect(Object.isFrozen(switched)).toBe(true);
  });

  it('does not reuse a previous or legacy global window for an unknown model', () => {
    const config = new ConfigService({
      deepseek: { model: 'deepseek-v4-pro', contextWindowTokens: 2_000_000 },
    });
    const resolver = new AgentModelService(config);
    expect(resolver.resolve().contextWindowTokens).toBe(1_000_000);

    config.set('deepseek.model', 'custom-model');
    expect(() => resolver.resolve()).toThrow(
      'No model limits configured for custom-model',
    );

    config.set('deepseek.modelProfiles', {
      'custom-model': { contextWindowTokens: 32_000 },
    });
    expect(resolver.resolve()).toMatchObject({
      model: 'custom-model',
      contextWindowTokens: 32_000,
      inputTokenBudget: 21_760,
    });
  });

  it('allows a model-specific override without affecting the next selected model', () => {
    const config = new ConfigService({
      deepseek: {
        model: 'deepseek-v4-pro',
        modelProfiles: {
          'deepseek-v4-pro': { contextWindowTokens: 64_000 },
        },
      },
    });
    const resolver = new AgentModelService(config);
    expect(resolver.resolve().contextWindowTokens).toBe(64_000);

    config.set('deepseek.model', 'deepseek-flash');
    expect(resolver.resolve().contextWindowTokens).toBe(1_000_000);
  });

  it('clamps reply and summary output separately to the selected model maximum', () => {
    const config = new ConfigService({
      deepseek: {
        model: 'small-output-model',
        modelProfiles: {
          'small-output-model': {
            contextWindowTokens: 4_096,
            maxOutputTokens: 512,
          },
        },
      },
      agent: {
        outputTokenLimit: 2_048,
        summaryTokenLimit: 128,
        contextSafetyMarginTokens: 256,
      },
    });

    expect(new AgentModelService(config).resolve()).toMatchObject({
      outputTokenLimit: 512,
      summaryTokenLimit: 128,
      inputTokenBudget: 3_328,
      summaryInputTokenBudget: 3_712,
    });
  });

  it('applies the verified default model when no explicit model is configured', () => {
    expect(
      new AgentModelService(new ConfigService({})).resolve(),
    ).toMatchObject({
      model: 'deepseek-v4-pro',
      contextWindowTokens: 1_000_000,
      outputTokenLimit: 2_048,
      summaryTokenLimit: 1_000,
      contextSafetyMarginTokens: 8_192,
      inputTokenBudget: 989_760,
      summaryInputTokenBudget: 990_808,
    });
  });

  it.each([
    { deepseek: { model: 'unregistered-model' } },
    { deepseek: { model: '' } },
    { deepseek: { model: 123 } },
    { deepseek: { modelProfiles: [] } },
    { deepseek: { modelProfiles: null } },
    {
      deepseek: {
        modelProfiles: { 'deepseek-v4-pro': { contextWindowTokens: 0 } },
      },
    },
    {
      deepseek: {
        modelProfiles: { 'deepseek-v4-pro': { contextWindowTokens: Infinity } },
      },
    },
    {
      deepseek: {
        modelProfiles: { 'deepseek-v4-pro': { contextWindowTokens: 1.5 } },
      },
    },
    {
      deepseek: {
        modelProfiles: {
          'deepseek-v4-pro': {
            contextWindowTokens: 16_000,
            maxOutputTokens: 0,
          },
        },
      },
    },
    { agent: { outputTokenLimit: 0 } },
    { agent: { summaryTokenLimit: 0 } },
    { agent: { contextSafetyMarginTokens: -1 } },
    { agent: { contextSafetyMarginTokens: NaN } },
    { agent: { contextSafetyMarginTokens: Number.MAX_SAFE_INTEGER + 1 } },
    {
      deepseek: {
        modelProfiles: { 'deepseek-v4-pro': { contextWindowTokens: 2_048 } },
      },
      agent: { contextSafetyMarginTokens: 0 },
    },
    {
      deepseek: {
        modelProfiles: { 'deepseek-v4-pro': { contextWindowTokens: 4_096 } },
      },
      agent: {
        outputTokenLimit: 128,
        summaryTokenLimit: 4_096,
        contextSafetyMarginTokens: 0,
      },
    },
  ])(
    'rejects invalid model configuration before making requests: %p',
    (input) => {
      expect(() => new AgentModelService(new ConfigService(input))).toThrow();
    },
  );
});
