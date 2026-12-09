import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface AgentModelProfile {
  readonly model: string;
  readonly contextWindowTokens: number;
  readonly outputTokenLimit: number;
  readonly summaryTokenLimit: number;
  readonly contextSafetyMarginTokens: number;
  readonly inputTokenBudget: number;
  readonly summaryInputTokenBudget: number;
}

interface ModelLimits {
  contextWindowTokens: number;
  maxOutputTokens?: number;
}

// Exact model IDs only: a future model or another provider may have different
// limits. Source: https://api-docs.deepseek.com/quick_start/pricing
const BUILTIN_MODEL_LIMITS = new Map<string, Readonly<ModelLimits>>(
  [
    'deepseek-v4-pro',
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
  ].map((model) => [
    model,
    Object.freeze({ contextWindowTokens: 1_000_000, maxOutputTokens: 384_000 }),
  ]),
);

@Injectable()
export class AgentModelService {
  constructor(private readonly configService: ConfigService) {
    this.resolve();
  }

  resolve(): AgentModelProfile {
    const configuredModel = this.configService.get<unknown>('deepseek.model');
    const model =
      configuredModel === undefined ? 'deepseek-v4-pro' : configuredModel;
    if (typeof model !== 'string' || !model.trim()) {
      throw new Error('deepseek.model must be a non-empty string');
    }
    const selectedModel = model.trim();
    const profiles = this.configService.get<unknown>('deepseek.modelProfiles');
    if (
      profiles !== undefined &&
      (!profiles || typeof profiles !== 'object' || Array.isArray(profiles))
    ) {
      throw new Error('deepseek.modelProfiles must be a map of model limits');
    }
    const configuredProfiles = profiles as Record<string, unknown> | undefined;
    const limits: unknown =
      configuredProfiles && Object.hasOwn(configuredProfiles, selectedModel)
        ? configuredProfiles[selectedModel]
        : BUILTIN_MODEL_LIMITS.get(selectedModel);
    if (limits === undefined) {
      throw new Error(
        `No model limits configured for ${selectedModel}; add its contextWindowTokens to deepseek.modelProfiles`,
      );
    }
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) {
      throw new Error(
        `deepseek.modelProfiles.${selectedModel} must be an object`,
      );
    }
    const contextWindowTokens = this.positive(
      (limits as ModelLimits).contextWindowTokens,
      `deepseek.modelProfiles.${selectedModel}.contextWindowTokens`,
    );
    const maxOutput = (limits as ModelLimits).maxOutputTokens;
    const maxOutputTokens =
      maxOutput === undefined
        ? undefined
        : this.positive(
            maxOutput,
            `deepseek.modelProfiles.${selectedModel}.maxOutputTokens`,
          );
    const outputTokenLimit = Math.min(
      this.configuredPositive('agent.outputTokenLimit', 2_048),
      maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
    );
    const summaryTokenLimit = Math.min(
      this.configuredPositive('agent.summaryTokenLimit', 1_000),
      maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
    );
    const configuredMargin = this.configService.get<unknown>(
      'agent.contextSafetyMarginTokens',
    );
    const contextSafetyMarginTokens =
      configuredMargin === undefined ? 8_192 : configuredMargin;
    if (
      typeof contextSafetyMarginTokens !== 'number' ||
      !Number.isSafeInteger(contextSafetyMarginTokens) ||
      contextSafetyMarginTokens < 0
    ) {
      throw new Error(
        'agent.contextSafetyMarginTokens must be a non-negative integer',
      );
    }
    const inputTokenBudget =
      contextWindowTokens - outputTokenLimit - contextSafetyMarginTokens;
    const summaryInputTokenBudget =
      contextWindowTokens - summaryTokenLimit - contextSafetyMarginTokens;
    if (inputTokenBudget <= 0 || summaryInputTokenBudget <= 0) {
      throw new Error(
        `The context window for ${selectedModel} must exceed each output limit and the safety margin`,
      );
    }

    return Object.freeze({
      model: selectedModel,
      contextWindowTokens,
      outputTokenLimit,
      summaryTokenLimit,
      contextSafetyMarginTokens,
      inputTokenBudget,
      summaryInputTokenBudget,
    });
  }

  private configuredPositive(key: string, fallback: number): number {
    const value = this.configService.get<unknown>(key);
    return this.positive(value === undefined ? fallback : value, key);
  }

  private positive(value: unknown, key: string): number {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value <= 0
    ) {
      throw new Error(`${key} must be a positive integer`);
    }
    return value;
  }
}
