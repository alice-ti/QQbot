import { Injectable } from '@nestjs/common';
import { throwIfAborted } from '../../common/cancellation.js';
import { WebFetchHttpProvider } from './web-fetch-http.provider.js';
import { WebFetchSettingsService } from './web-fetch-settings.service.js';
import { decodeWebPage, extractWebPageText } from './web-fetch-content.js';
import { WebFetchError } from './interfaces/web-fetch.interface.js';
import type {
  WebFetchRequest,
  WebFetchResult,
} from './interfaces/web-fetch.interface.js';

@Injectable()
export class WebFetchService {
  constructor(
    private readonly provider: WebFetchHttpProvider,
    private readonly settings: WebFetchSettingsService,
  ) {}

  async fetch(request: WebFetchRequest): Promise<WebFetchResult> {
    throwIfAborted(request.signal);
    if (!this.settings.enabled)
      throw new WebFetchError('NOT_AVAILABLE', '网页读取功能未启用。');
    const response = await this.provider.fetch(request);
    throwIfAborted(request.signal);
    const contentType = response.contentType
      .split(';', 1)[0]
      .trim()
      .toLowerCase();
    const source = decodeWebPage(response.body, response.contentType);
    const extracted =
      contentType === 'text/html' || contentType === 'application/xhtml+xml'
        ? extractWebPageText(source)
        : { text: source.trim(), title: '' };
    if (!extracted.text)
      throw new WebFetchError('NOT_AVAILABLE', '页面未包含可读取的静态正文。');
    const characters = Array.from(extracted.text);
    throwIfAborted(request.signal);
    return {
      finalUrl: response.url,
      title: extracted.title,
      text: characters.slice(0, this.settings.maxTextCharacters).join(''),
      contentType,
      status: response.status,
      truncated: characters.length > this.settings.maxTextCharacters,
    };
  }
}
