import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { BotController } from './bot.controller.js';
import { BotService } from './api/bot.service.js';
import { TTSCommandHandler } from './handlers/tts-command.handler.js';
import { TtsModule } from '../tts/tts.module.js';
import { AgentModule } from '../agent/agent.module.js';
import { BotEventService } from './events/bot-event.service.js';
import { BotMessageHandlerService } from './handlers/bot-message-handler.service.js';
import { BotMessageParserService } from './events/bot-message-parser.service.js';
import { BotReplyService } from './replies/bot-reply.service.js';
import { GroupConversationService } from './conversations/group-conversation.service.js';
import { ReplyDeliveryService } from './replies/reply-delivery.service.js';
import { RateLimitModule } from '../rate-limit/rate-limit.module.js';
import { ConversationTaskService } from './conversations/conversation-task.service.js';
import { HistoryModule } from '../history/history.module.js';

@Module({
  imports: [
    ConfigModule,
    HttpModule,
    TtsModule,
    AgentModule,
    RateLimitModule,
    HistoryModule,
  ],
  controllers: [BotController],
  providers: [
    BotService,
    BotEventService,
    BotMessageHandlerService,
    BotMessageParserService,
    BotReplyService,
    GroupConversationService,
    ReplyDeliveryService,
    ConversationTaskService,
    TTSCommandHandler,
  ],
  exports: [BotService, BotEventService],
})
export class BotModule {}
