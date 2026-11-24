import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DeepSeekSearchProvider } from './providers/deepseek-search.provider.js';
import { TavilySearchProvider } from './providers/tavily-search.provider.js';
import { WebSearchService } from './web-search.service.js';

@Module({
  imports: [ConfigModule, HttpModule],
  providers: [TavilySearchProvider, DeepSeekSearchProvider, WebSearchService],
  exports: [WebSearchService],
})
export class SearchModule {}
