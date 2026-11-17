import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BotModule } from '../bot/bot.module.js';
import { WebhookController } from './webhook.controller.js';
import { WebhookSignatureGuard } from './webhook-signature.guard.js';
import { WebhookService } from './webhook.service.js';

@Module({
  imports: [ConfigModule, BotModule],
  controllers: [WebhookController],
  providers: [WebhookService, WebhookSignatureGuard],
})
export class WebhookModule {}
