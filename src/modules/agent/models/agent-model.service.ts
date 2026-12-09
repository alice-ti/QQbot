import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AgentReasoningEffort } from '../interfaces/agent-message.interface.js';

export interface AgentModelProfile {
  readonly model: string;
  readonly reasoningEffort?: AgentReasoningEffort;
  readonly contextWindowTokens: number;
  readonly outputTokenReserve: number;
  readonly summaryTokenLimit: number;
  readonly contextSafetyMarginTokens: number;
  readonly inputTokenBudget: number;
  readonly summaryInputTokenBudget: number;
}

interface ModelLimits {
  contextWindowTokens: number;
  maxOutputTokens: number;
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

  resolve(modelOverride?: string): AgentModelProfile {
    const configuredModel = this.configService.get<unknown>('deepseek.model');
    const model =
      modelOverride ??
      (configuredModel === undefined ? 'deepseek-v4-pro' : configuredModel);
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
        `No model limits configured for ${selectedModel}; add its contextWindowTokens and maxOutputTokens to deepseek.modelProfiles`,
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
    const outputTokenReserve = this.positive(
      (limits as ModelLimits).maxOutputTokens,
      `deepseek.modelProfiles.${selectedModel}.maxOutputTokens`,
    );
    const summaryTokenLimit = Math.min(
      this.configuredPositive('agent.summaryTokenLimit', 1_000),
      outputTokenReserve,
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
      contextWindowTokens - outputTokenReserve - contextSafetyMarginTokens;
    const summaryInputTokenBudget =
      contextWindowTokens - summaryTokenLimit - contextSafetyMarginTokens;
    if (inputTokenBudget <= 0 || summaryInputTokenBudget <= 0) {
      throw new Error(
        `The context window for ${selectedModel} must exceed its output reserve plus the safety margin`,
      );
    }

    return Object.freeze({
      model: selectedModel,
      contextWindowTokens,
      outputTokenReserve,
      summaryTokenLimit,
      contextSafetyMarginTokens,
      inputTokenBudget,
      summaryInputTokenBudget,
    });
  }

  listModels(): string[] {
    const profiles = this.configService.get<Record<string, unknown>>(
      'deepseek.modelProfiles',
    );
    return [
      ...new Set([
        ...BUILTIN_MODEL_LIMITS.keys(),
        ...Object.keys(profiles ?? {}),
      ]),
    ].filter((model) => {
      try {
        this.resolve(model);
        return true;
      } catch {
        return false;
      }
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
