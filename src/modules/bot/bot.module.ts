import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { BotController } from './bot.controller.js';
import { BotService } from './services/bot.service.js';
import { TTSCommandHandler } from './handlers/tts-command.handler.js';
import { SongCommandHandler } from './handlers/song-command.handler.js';
import { TtsModule } from '../tts/tts.module.js';
import { MusicModule } from '../music/music.module.js';
import { AgentModule } from '../agent/agent.module.js';
import { BotEventService } from './services/bot-event.service.js';
import { GroupConversationService } from './services/group-conversation.service.js';

@Module({
  imports: [ConfigModule, HttpModule, TtsModule, MusicModule, AgentModule],
  controllers: [BotController],
  providers: [
    BotService,
    BotEventService,
    GroupConversationService,
    TTSCommandHandler,
    SongCommandHandler,
  ],
  exports: [BotService, BotEventService],
})
export class BotModule {}
