import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { throwIfAborted } from '../../common/cancellation.js';
import { WebFetchSettingsService } from './web-fetch-settings.service.js';
import { WebFetchUrlService } from './web-fetch-url.service.js';
import type { WebFetchTarget } from './web-fetch-url.service.js';
import { WebFetchError } from './interfaces/web-fetch.interface.js';
import type { WebFetchRequest } from './interfaces/web-fetch.interface.js';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'application/json',
]);
const PERMANENT_TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export interface WebFetchResponse {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
}

@Injectable()
export class WebFetchHttpProvider {
  private readonly logger = new Logger(WebFetchHttpProvider.name);

  constructor(
    private readonly http: HttpService,
    private readonly urls: WebFetchUrlService,
    private readonly settings: WebFetchSettingsService,
  ) {}

  async fetch(request: WebFetchRequest): Promise<WebFetchResponse> {
    throwIfAborted(request.signal);
    const budget = new AbortController();
    const timer = setTimeout(
      () =>
        budget.abort(
          new DOMException('Web fetch deadline exceeded', 'TimeoutError'),
        ),
      this.settings.timeoutMs,
    );
    timer.unref();
    const signal = request.signal
      ? AbortSignal.any([request.signal, budget.signal])
      : budget.signal;
    try {
      return await this.follow(request.url, signal);
    } catch (error) {
      throwIfAborted(request.signal);
      if (signal.aborted)
        throw new WebFetchError('TOOL_TIMEOUT', '网页请求超时。', true);
      if (error instanceof WebFetchError) throw error;
      const record = error as { code?: string; message?: string };
      this.logger.warn(
        JSON.stringify({
          event: 'web.fetch.failed',
          code: record?.code ?? 'FETCH_FAILED',
        }),
      );
      if (record?.code === 'ECONNABORTED' || record?.code === 'ETIMEDOUT')
        throw new WebFetchError('TOOL_TIMEOUT', '网页请求超时。', true);
      if (record?.message?.includes('maxContentLength'))
        throw new WebFetchError('NOT_AVAILABLE', '网页响应超过读取字节上限。');
      throw new WebFetchError(
        'UPSTREAM_ERROR',
        '网页暂时无法访问。',
        !PERMANENT_TLS_CODES.has(record?.code ?? ''),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async follow(
    initial: string,
    signal: AbortSignal,
  ): Promise<WebFetchResponse> {
    let next = initial;
    for (let redirects = 0; ; redirects += 1) {
      throwIfAborted(signal);
      const target = await this.urls.resolve(next, signal);
      throwIfAborted(signal);
      const response = await this.request(target, signal);
      throwIfAborted(signal);
      if (REDIRECTS.has(response.status)) {
        const location: unknown = response.headers.location;
        if (typeof location !== 'string' || !location.trim())
          throw new WebFetchError('UPSTREAM_ERROR', '页面重定向缺少有效目标。');
        if (redirects >= this.settings.maxRedirects)
          throw new WebFetchError('NOT_AVAILABLE', '页面重定向次数超过限制。');
        try {
          next = new URL(location, target.url).toString();
        } catch {
          throw new WebFetchError('UPSTREAM_ERROR', '页面重定向目标无效。');
        }
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new WebFetchError(
          'UPSTREAM_ERROR',
          `网页返回 HTTP ${response.status}。`,
          response.status === 408 ||
            response.status === 429 ||
            (response.status >= 500 &&
              response.status <= 599 &&
              response.status !== 501 &&
              response.status !== 505),
        );
      }
      const contentType = String(
        response.headers['content-type'] ?? 'application/octet-stream',
      );
      if (!CONTENT_TYPES.has(contentType.split(';', 1)[0].trim().toLowerCase()))
        throw new WebFetchError(
          'NOT_AVAILABLE',
          '网页返回了不支持的内容类型。',
        );
      const body = Buffer.isBuffer(response.data)
        ? response.data
        : Buffer.from(response.data);
      if (body.byteLength > this.settings.maxResponseBytes)
        throw new WebFetchError('NOT_AVAILABLE', '网页响应超过读取字节上限。');
      return {
        url: target.url.toString(),
        status: response.status,
        contentType,
        body,
      };
    }
  }

  private async request(target: WebFetchTarget, signal: AbortSignal) {
    const lookup: LookupFunction = (hostname, options, callback) => {
      const normalized = hostname
        .toLowerCase()
        .replace(/^\[|\]$/gu, '')
        .replace(/\.+$/u, '');
      if (normalized !== target.hostname) {
        callback(new Error('Pinned hostname mismatch'), '');
        return;
      }
      if (options.all) callback(null, [target.address]);
      else callback(null, target.address.address, target.address.family);
    };
    const httpAgent = new HttpAgent({ keepAlive: false, lookup });
    const httpsAgent = new HttpsAgent({
      keepAlive: false,
      lookup,
      rejectUnauthorized: true,
      ...(isIP(target.hostname) ? {} : { servername: target.hostname }),
    });
    try {
      return await firstValueFrom(
        this.http.get<ArrayBuffer>(target.url.toString(), {
          timeout: this.settings.timeoutMs,
          signal,
          proxy: false,
          maxRedirects: 0,
          maxContentLength: this.settings.maxResponseBytes,
          maxBodyLength: this.settings.maxResponseBytes,
          responseType: 'arraybuffer',
          decompress: true,
          httpAgent,
          httpsAgent,
          validateStatus: () => true,
          headers: {
            Accept:
              'text/html,application/xhtml+xml,text/plain,text/markdown,application/json',
            'User-Agent': 'xaku-bot-web-fetch',
          },
        }),
      );
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
    }
  }
}
