import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DeepSeekVisionProvider } from './providers/deepseek-vision.provider.js';

@Module({
  imports: [ConfigModule, HttpModule],
  controllers: [],
  providers: [
    DeepSeekVisionProvider,
    {
      provide: 'IMAGE_UNDERSTANDING_PROVIDER',
      useExisting: DeepSeekVisionProvider,
    },
  ],
  exports: ['IMAGE_UNDERSTANDING_PROVIDER'],
})
export class VisionModule {}
