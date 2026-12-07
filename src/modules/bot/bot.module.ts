import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { BotController } from './bot.controller.js';
import { BotService } from './services/bot.service.js';
import { TTSCommandHandler } from './handlers/tts-command.handler.js';
import { TtsModule } from '../tts/tts.module.js';
import { AgentModule } from '../agent/agent.module.js';
import { BotEventService } from './services/bot-event.service.js';
import { GroupConversationService } from './services/group-conversation.service.js';
import { ReplyDeliveryService } from './services/reply-delivery.service.js';

@Module({
  imports: [ConfigModule, HttpModule, TtsModule, AgentModule],
  controllers: [BotController],
  providers: [
    BotService,
    BotEventService,
    GroupConversationService,
    ReplyDeliveryService,
    TTSCommandHandler,
  ],
  exports: [BotService, BotEventService],
})
export class BotModule {}
