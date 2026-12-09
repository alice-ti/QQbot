import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { VisionModule } from '../vision/vision.module.js';
import { SearchModule } from '../search/search.module.js';
import { TtsModule } from '../tts/tts.module.js';
import { HistoryModule } from '../history/history.module.js';
import { AgentService } from './runtime/agent.service.js';
import { AgentToolRegistryService } from './tools/agent-tool-registry.service.js';
import { ConversationMemoryService } from './memory/conversation-memory.service.js';
import { DeepSeekProvider } from './providers/deepseek.provider.js';
import { TtsTool } from './tools/tts.tool.js';
import { WebSearchTool } from './tools/web-search.tool.js';
import { SearchHistoryTool } from './tools/search-history/search-history.tool.js';
import { AgentUsageLogger } from './context/agent-usage-logger.service.js';
import { ConversationContextService } from './context/conversation-context.service.js';
import { ConversationSummaryService } from './context/conversation-summary.service.js';
import { AgentModelService } from './models/agent-model.service.js';

@Module({
  imports: [
    ConfigModule,
    HttpModule,
    VisionModule,
    SearchModule,
    TtsModule,
    HistoryModule,
  ],
  providers: [
    AgentService,
    AgentToolRegistryService,
    ConversationMemoryService,
    AgentUsageLogger,
    ConversationSummaryService,
    ConversationContextService,
    AgentModelService,
    DeepSeekProvider,
    {
      provide: 'AGENT_PROVIDER',
      useExisting: DeepSeekProvider,
    },
    TtsTool,
    WebSearchTool,
    SearchHistoryTool,
  ],
  exports: [AgentService],
})
export class AgentModule {}
