import { Module } from '@nestjs/common';
import { RequestRateLimitService } from './request-rate-limit.service.js';

@Module({
  providers: [RequestRateLimitService],
  exports: [RequestRateLimitService],
})
export class RateLimitModule {}
