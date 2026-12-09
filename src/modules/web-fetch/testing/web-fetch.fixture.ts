import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { of } from 'rxjs';
import type { Observable } from 'rxjs';
import type { Agent as HttpAgent } from 'node:http';
import type { Agent as HttpsAgent } from 'node:https';
import { WebFetchSettingsService } from '../web-fetch-settings.service.js';
import { WebFetchUrlService } from '../web-fetch-url.service.js';
import { WebFetchHttpProvider } from '../web-fetch-http.provider.js';
import { WebFetchService } from '../web-fetch.service.js';
import type { ResolvedAddress } from '../interfaces/web-fetch.interface.js';

export interface FetchRequestOptions {
  signal: AbortSignal;
  httpAgent: HttpAgent;
  httpsAgent: HttpsAgent;
  [key: string]: unknown;
}

export function response(
  body: string | Buffer = '<title>Title</title><p>Page evidence</p>',
  status = 200,
  headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
  },
) {
  return { data: Buffer.from(body), status, headers };
}

export function createWebFetch(overrides: Record<string, unknown> = {}) {
  const settings = new WebFetchSettingsService(
    new ConfigService({ webFetch: overrides }),
  );
  const resolve = jest.fn<() => Promise<ResolvedAddress[]>>(async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  const urls = new WebFetchUrlService({ resolve });
  const get = jest.fn<
    (
      url: string,
      options: FetchRequestOptions,
    ) => Observable<ReturnType<typeof response>>
  >(() => of(response()));
  const provider = new WebFetchHttpProvider({ get } as never, urls, settings);
  const service = new WebFetchService(provider, settings);
  return { settings, resolve, urls, get, provider, service };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}
