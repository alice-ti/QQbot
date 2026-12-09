import { Injectable } from '@nestjs/common';

export interface RequestRateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
  notify: boolean;
}

interface RateLimitWindow {
  count: number;
  expiresAt: number;
  notified: boolean;
}

const MAX_WINDOWS = 10_000;

@Injectable()
export class RequestRateLimitService {
  private readonly windows = new Map<string, RateLimitWindow>();
  private nextExpiry = Infinity;

  consume(
    key: string,
    limit: number,
    windowMs: number,
  ): RequestRateLimitResult {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new Error('Rate limit must be a non-negative integer');
    }
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
      throw new Error('Rate limit window must be a positive integer');
    }
    if (limit === 0) {
      return { allowed: true, retryAfterMs: 0, notify: false };
    }

    const now = Date.now();
    if (now >= this.nextExpiry) this.removeExpired(now);

    let window = this.windows.get(key);
    if (!window) {
      // Keep active limits intact when capacity is reached. Evicting an active
      // window would let new identities reset another user's allowance.
      if (this.windows.size >= MAX_WINDOWS) {
        return {
          allowed: false,
          retryAfterMs: Math.max(1, this.nextExpiry - now),
          notify: false,
        };
      }
      window = { count: 0, expiresAt: now + windowMs, notified: false };
      this.windows.set(key, window);
      this.nextExpiry = Math.min(this.nextExpiry, window.expiresAt);
    }

    if (window.count >= limit) {
      const notify = !window.notified;
      window.notified = true;
      return {
        allowed: false,
        retryAfterMs: Math.max(1, window.expiresAt - now),
        notify,
      };
    }

    window.count += 1;
    return { allowed: true, retryAfterMs: 0, notify: false };
  }

  private removeExpired(now: number): void {
    this.nextExpiry = Infinity;
    for (const [key, window] of this.windows) {
      if (window.expiresAt <= now) {
        this.windows.delete(key);
      } else {
        this.nextExpiry = Math.min(this.nextExpiry, window.expiresAt);
      }
    }
  }
}
