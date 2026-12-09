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
          'large-model': {
            contextWindowTokens: 128_000,
            maxOutputTokens: 16_000,
          },
          'small-model': {
            contextWindowTokens: 16_000,
            maxOutputTokens: 4_000,
          },
        },
      },
      agent: { contextSafetyMarginTokens: 1_000 },
    });
    const resolver = new AgentModelService(config);
    const original = resolver.resolve();

    config.set('deepseek.model', 'small-model');
    const switched = resolver.resolve();

    expect(switched).toMatchObject({
      model: 'small-model',
      contextWindowTokens: 16_000,
      outputTokenReserve: 4_000,
      inputTokenBudget: 11_000,
      summaryInputTokenBudget: 14_000,
    });
    expect(original).toMatchObject({
      model: 'large-model',
      contextWindowTokens: 128_000,
      outputTokenReserve: 16_000,
      inputTokenBudget: 111_000,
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
      'custom-model': { contextWindowTokens: 32_000, maxOutputTokens: 8_000 },
    });
    expect(resolver.resolve()).toMatchObject({
      model: 'custom-model',
      contextWindowTokens: 32_000,
      outputTokenReserve: 8_000,
      inputTokenBudget: 15_808,
    });
  });

  it('allows a model-specific override without affecting the next selected model', () => {
    const config = new ConfigService({
      deepseek: {
        model: 'deepseek-v4-pro',
        modelProfiles: {
          'deepseek-v4-pro': {
            contextWindowTokens: 64_000,
            maxOutputTokens: 16_000,
          },
        },
      },
    });
    const resolver = new AgentModelService(config);
    expect(resolver.resolve()).toMatchObject({
      contextWindowTokens: 64_000,
      outputTokenReserve: 16_000,
      inputTokenBudget: 39_808,
    });

    config.set('deepseek.model', 'deepseek-flash');
    expect(resolver.resolve()).toMatchObject({
      contextWindowTokens: 1_000_000,
      outputTokenReserve: 384_000,
      inputTokenBudget: 607_808,
    });
  });

  it.each([
    {
      configuredSummaryLimit: 128,
      summaryTokenLimit: 128,
      summaryBudget: 3_712,
    },
    {
      configuredSummaryLimit: 1_024,
      summaryTokenLimit: 512,
      summaryBudget: 3_328,
    },
  ])(
    'reserves the model output maximum while independently clamping summary limit $configuredSummaryLimit',
    ({ configuredSummaryLimit, summaryTokenLimit, summaryBudget }) => {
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
          summaryTokenLimit: configuredSummaryLimit,
          contextSafetyMarginTokens: 256,
        },
      });

      expect(new AgentModelService(config).resolve()).toMatchObject({
        outputTokenReserve: 512,
        summaryTokenLimit,
        inputTokenBudget: 3_328,
        summaryInputTokenBudget: summaryBudget,
      });
    },
  );

  it('applies the verified default model when no explicit model is configured', () => {
    expect(
      new AgentModelService(new ConfigService({})).resolve(),
    ).toMatchObject({
      model: 'deepseek-v4-pro',
      contextWindowTokens: 1_000_000,
      outputTokenReserve: 384_000,
      summaryTokenLimit: 1_000,
      contextSafetyMarginTokens: 8_192,
      inputTokenBudget: 607_808,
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
    { agent: { summaryTokenLimit: 0 } },
    { agent: { contextSafetyMarginTokens: -1 } },
    { agent: { contextSafetyMarginTokens: NaN } },
    { agent: { contextSafetyMarginTokens: Number.MAX_SAFE_INTEGER + 1 } },
    {
      deepseek: {
        modelProfiles: {
          'deepseek-v4-pro': {
            contextWindowTokens: 2_048,
            maxOutputTokens: 2_048,
          },
        },
      },
      agent: { contextSafetyMarginTokens: 0 },
    },
    {
      deepseek: {
        modelProfiles: {
          'deepseek-v4-pro': {
            contextWindowTokens: 4_096,
            maxOutputTokens: 3_000,
          },
        },
      },
      agent: {
        contextSafetyMarginTokens: 1_096,
      },
    },
  ])(
    'rejects invalid model configuration before making requests: %p',
    (input) => {
      expect(() => new AgentModelService(new ConfigService(input))).toThrow();
    },
  );

  it.each(['deepseek-v4-pro', 'custom-model'])(
    'requires an explicit output maximum in the configured profile for %s',
    (model) => {
      const config = new ConfigService({
        deepseek: {
          model,
          modelProfiles: { [model]: { contextWindowTokens: 128_000 } },
        },
      });

      expect(() => new AgentModelService(config)).toThrow(
        `deepseek.modelProfiles.${model}.maxOutputTokens must be a positive integer`,
      );
    },
  );

  it.each([null, '4096', -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid output maximum: %p',
    (maxOutputTokens) => {
      const config = new ConfigService({
        deepseek: {
          model: 'custom-model',
          modelProfiles: {
            'custom-model': { contextWindowTokens: 128_000, maxOutputTokens },
          },
        },
      });

      expect(() => new AgentModelService(config)).toThrow(
        'deepseek.modelProfiles.custom-model.maxOutputTokens must be a positive integer',
      );
    },
  );
});
