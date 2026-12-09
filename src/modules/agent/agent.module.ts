import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { VisionModule } from '../vision/vision.module.js';
import { SearchModule } from '../search/search.module.js';
import { TtsModule } from '../tts/tts.module.js';
import { HistoryModule } from '../history/history.module.js';
import { AgentService } from './runtime/agent.service.js';
import { AgentToolExecutorService } from './runtime/agent-tool-executor.service.js';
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
import { AgentSessionSettingsService } from './models/agent-session-settings.service.js';
import { AgentTurnTraceService } from './runtime/agent-turn-trace.service.js';
import { AgentRequestRetryService } from './providers/agent-request-retry.service.js';
import { ConversationMemoryCheckpointService } from './memory/conversation-memory-checkpoint.service.js';
import { ToolResultStoreService } from './artifacts/tool-result-store.service.js';
import { ReadToolResultTool } from './tools/read-tool-result.tool.js';
import { WebFetchModule } from '../web-fetch/web-fetch.module.js';
import { WebFetchTool } from './tools/web-fetch.tool.js';

@Module({
  imports: [
    ConfigModule,
    HttpModule,
    VisionModule,
    SearchModule,
    TtsModule,
    HistoryModule,
    WebFetchModule,
  ],
  providers: [
    AgentService,
    AgentToolExecutorService,
    AgentToolRegistryService,
    ConversationMemoryService,
    AgentUsageLogger,
    ConversationSummaryService,
    ConversationContextService,
    AgentModelService,
    AgentSessionSettingsService,
    AgentTurnTraceService,
    AgentRequestRetryService,
    ConversationMemoryCheckpointService,
    ToolResultStoreService,
    DeepSeekProvider,
    {
      provide: 'AGENT_PROVIDER',
      useExisting: DeepSeekProvider,
    },
    TtsTool,
    WebSearchTool,
    SearchHistoryTool,
    ReadToolResultTool,
    WebFetchTool,
  ],
  exports: [AgentService, AgentSessionSettingsService, AgentTurnTraceService],
})
export class AgentModule {}
