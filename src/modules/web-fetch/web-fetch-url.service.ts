import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { runWithAbort, throwIfAborted } from '../../common/cancellation.js';
import { isPublicWebAddress } from './web-fetch-address.js';
import { WebFetchError } from './interfaces/web-fetch.interface.js';
import type {
  ResolvedAddress,
  WebFetchHostResolver,
} from './interfaces/web-fetch.interface.js';

export interface WebFetchTarget {
  url: URL;
  hostname: string;
  address: ResolvedAddress;
}

@Injectable()
export class WebFetchUrlService {
  constructor(
    @Optional()
    @Inject('WEB_FETCH_RESOLVER')
    private readonly resolver?: WebFetchHostResolver,
  ) {}

  async resolve(input: string, signal?: AbortSignal): Promise<WebFetchTarget> {
    throwIfAborted(signal);
    const url = this.parse(input);
    const hostname = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .replace(/\.+$/u, '');
    const family = isIP(hostname);
    if (family) {
      this.assertPublic([{ address: hostname, family: family as 4 | 6 }]);
      return {
        url,
        hostname,
        address: { address: hostname, family: family as 4 | 6 },
      };
    }
    if (
      !hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid)$/u.test(
        hostname,
      )
    )
      throw this.blocked();
    let addresses: ResolvedAddress[];
    try {
      addresses = await runWithAbort(async () => {
        if (this.resolver) return this.resolver.resolve(hostname);
        const records = await dns.lookup(hostname, {
          all: true,
          verbatim: true,
        });
        return records.map(({ address, family: version }) => ({
          address,
          family: version as 4 | 6,
        }));
      }, signal);
    } catch (error) {
      throwIfAborted(signal);
      throw new WebFetchError(
        'UPSTREAM_ERROR',
        '网页域名暂时无法解析。',
        (error as NodeJS.ErrnoException)?.code === 'EAI_AGAIN',
      );
    }
    throwIfAborted(signal);
    this.assertPublic(addresses);
    return { url, hostname, address: addresses[0] };
  }

  private parse(input: string): URL {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new WebFetchError(
        'INVALID_ARGS',
        'url 必须是有效的 HTTP(S) 地址。',
      );
    }
    // URL canonicalization handles alternate IP spellings before validation.
    // Only each protocol's default port is accepted; URL normalizes it to ''.
    if (
      input.length > 8_192 ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    )
      throw new WebFetchError(
        'INVALID_ARGS',
        '只支持无凭据且使用标准端口的 HTTP(S) 地址。',
      );
    url.hash = '';
    return url;
  }

  private assertPublic(addresses: ResolvedAddress[]): void {
    if (
      !addresses.length ||
      addresses.some(
        ({ address, family }) =>
          isIP(address) !== family || !isPublicWebAddress(address),
      )
    )
      throw this.blocked();
  }

  private blocked(): WebFetchError {
    return new WebFetchError('INVALID_ARGS', '只允许读取公开互联网地址。');
  }
}
