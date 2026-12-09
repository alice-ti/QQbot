import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { WebFetchService } from './web-fetch.service.js';
import { WebFetchHttpProvider } from './web-fetch-http.provider.js';
import { WebFetchSettingsService } from './web-fetch-settings.service.js';
import { WebFetchUrlService } from './web-fetch-url.service.js';

@Module({
  imports: [ConfigModule, HttpModule],
  providers: [
    WebFetchSettingsService,
    WebFetchUrlService,
    WebFetchHttpProvider,
    WebFetchService,
  ],
  exports: [WebFetchService],
})
export class WebFetchModule {}
