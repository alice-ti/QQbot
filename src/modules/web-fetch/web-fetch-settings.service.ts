import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class WebFetchSettingsService {
  readonly enabled: boolean;
  readonly timeoutMs: number;
  readonly maxRedirects: number;
  readonly maxResponseBytes: number;
  readonly maxTextCharacters: number;

  constructor(config: ConfigService) {
    const enabled = config.get<unknown>('webFetch.enabled');
    if (enabled !== undefined && typeof enabled !== 'boolean')
      throw new Error('webFetch.enabled must be a boolean');
    this.enabled = enabled !== false;
    this.timeoutMs = this.number(config, 'timeoutMs', 15_000, 1);
    if (this.timeoutMs > 2_147_483_647)
      throw new Error('webFetch.timeoutMs exceeds the supported timer range');
    this.maxRedirects = this.number(config, 'maxRedirects', 3, 0);
    this.maxResponseBytes = this.number(
      config,
      'maxResponseBytes',
      1_048_576,
      1,
    );
    this.maxTextCharacters = this.number(
      config,
      'maxTextCharacters',
      100_000,
      1,
    );
  }

  private number(
    config: ConfigService,
    key: string,
    fallback: number,
    minimum: number,
  ): number {
    const configured = config.get<unknown>(`webFetch.${key}`);
    const value = configured === undefined ? fallback : configured;
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < minimum
    )
      throw new Error(`webFetch.${key} must be an integer >= ${minimum}`);
    return value;
  }
}
