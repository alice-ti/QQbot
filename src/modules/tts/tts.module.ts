import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { TtsController } from './tts.controller.js';
import { TtsService } from './tts.service.js';
import { TtsVoiceCatalogService } from './tts-voice-catalog.service.js';
import { TtsHttpRateLimitGuard } from './tts-http-rate-limit.guard.js';
import { RateLimitModule } from '../rate-limit/rate-limit.module.js';

@Module({
  imports: [ConfigModule, HttpModule, RateLimitModule],
  controllers: [TtsController],
  providers: [TtsService, TtsVoiceCatalogService, TtsHttpRateLimitGuard],
  exports: [TtsService, TtsVoiceCatalogService],
})
export class TtsModule {}
