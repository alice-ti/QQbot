import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { MusicModule } from '../music/music.module.js';
import { VisionModule } from '../vision/vision.module.js';
import { SearchModule } from '../search/search.module.js';
import { TtsModule } from '../tts/tts.module.js';
import { AgentService } from './agent.service.js';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { ConversationMemoryService } from './memory/conversation-memory.service.js';
import { DeepSeekProvider } from './providers/deepseek.provider.js';
import { MusicSearchTool } from './tools/music-search.tool.js';
import { TtsTool } from './tools/tts.tool.js';
import { WebSearchTool } from './tools/web-search.tool.js';
import { AgentUsageLogger } from './context/agent-usage-logger.service.js';
import { ConversationContextService } from './context/conversation-context.service.js';
import { ConversationSummaryService } from './context/conversation-summary.service.js';

@Module({
  imports: [
    ConfigModule,
    HttpModule,
    MusicModule,
    VisionModule,
    SearchModule,
    TtsModule,
  ],
  providers: [
    AgentService,
    AgentToolRegistryService,
    ConversationMemoryService,
    AgentUsageLogger,
    ConversationSummaryService,
    ConversationContextService,
    DeepSeekProvider,
    {
      provide: 'AGENT_PROVIDER',
      useExisting: DeepSeekProvider,
    },
    MusicSearchTool,
    TtsTool,
    WebSearchTool,
  ],
  exports: [AgentService],
})
export class AgentModule {}
