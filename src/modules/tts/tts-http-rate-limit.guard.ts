import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { RequestRateLimitService } from '../rate-limit/request-rate-limit.service.js';

@Injectable()
export class TtsHttpRateLimitGuard implements CanActivate {
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(
    configService: ConfigService,
    private readonly rateLimit: RequestRateLimitService,
  ) {
    this.maxRequests = configService.get<number>('tts.httpRateLimitMax') ?? 6;
    this.windowMs =
      configService.get<number>('tts.httpRateLimitWindowMs') ?? 60_000;
    for (const [key, value] of [
      ['tts.httpRateLimitMax', this.maxRequests],
      ['tts.httpRateLimitWindowMs', this.windowMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${key} must be a positive integer`);
      }
    }
  }

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const response = http.getResponse<Response>();
    // All callers share one budget, regardless of their IP or headers.
    const result = this.rateLimit.consume(
      'tts:http:synthesize',
      this.maxRequests,
      this.windowMs,
    );
    if (!result.allowed) {
      response.setHeader(
        'Retry-After',
        Math.max(1, Math.ceil(result.retryAfterMs / 1_000)),
      );
      throw new HttpException(
        'Too many TTS synthesis requests',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }
}
