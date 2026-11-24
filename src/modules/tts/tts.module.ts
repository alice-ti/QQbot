import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { TtsController } from './tts.controller.js';
import { TtsService } from './tts.service.js';
import { TtsVoiceCatalogService } from './tts-voice-catalog.service.js';

@Module({
  imports: [ConfigModule, HttpModule],
  controllers: [TtsController],
  providers: [TtsService, TtsVoiceCatalogService],
  exports: [TtsService, TtsVoiceCatalogService],
})
export class TtsModule {}
