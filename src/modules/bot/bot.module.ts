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
import { AgentSettingsCommandHandler } from './handlers/agent-settings-command.handler.js';
import { ConversationMessageQueueService } from './conversations/conversation-message-queue.service.js';
import { BotStreamingReplyService } from './replies/bot-streaming-reply.service.js';
import { QqStreamService } from './api/qq-stream.service.js';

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
    BotStreamingReplyService,
    QqStreamService,
    GroupConversationService,
    ReplyDeliveryService,
    ConversationTaskService,
    ConversationMessageQueueService,
    AgentSettingsCommandHandler,
    TTSCommandHandler,
  ],
  exports: [BotService, BotEventService],
})
export class BotModule {}
