export interface WebFetchResult {
  finalUrl: string;
  title?: string;
  text: string;
  contentType: string;
  truncated: boolean;
  status: number;
}

export interface WebFetchRequest {
  url: string;
  signal?: AbortSignal;
}

export type ResolvedAddress = { address: string; family: 4 | 6 };

export interface WebFetchHostResolver {
  resolve(hostname: string): Promise<ResolvedAddress[]>;
}

export class WebFetchError extends Error {
  constructor(
    readonly code:
      'INVALID_ARGS' | 'NOT_AVAILABLE' | 'UPSTREAM_ERROR' | 'TOOL_TIMEOUT',
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'WebFetchError';
  }
}
