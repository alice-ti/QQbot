import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ConversationHistoryService } from './conversation-history.service.js';
import { GroupHistoryService } from './group-history.service.js';

@Module({
  imports: [ConfigModule],
  providers: [ConversationHistoryService, GroupHistoryService],
  exports: [ConversationHistoryService, GroupHistoryService],
})
export class HistoryModule {}
