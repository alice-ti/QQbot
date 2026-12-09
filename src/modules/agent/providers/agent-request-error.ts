export class AgentEmptyCompletionError extends Error {
  readonly code = 'EMPTY_CHOICES';

  constructor() {
    super('DeepSeek returned an empty response');
    this.name = AgentEmptyCompletionError.name;
  }
}

export class AgentIncompleteStreamError extends Error {
  readonly code = 'INCOMPLETE_STREAM';

  constructor() {
    super('DeepSeek stream ended before a complete response');
    this.name = AgentIncompleteStreamError.name;
  }
}

const nonRetryableErrors = new WeakSet<object>();

export function markAgentRequestNonRetryable(error: unknown): unknown {
  if (
    error !== null &&
    (typeof error === 'object' || typeof error === 'function')
  ) {
    nonRetryableErrors.add(error);
    return error;
  }
  const wrapped = new Error('Model response content delivery failed', {
    cause: error,
  });
  nonRetryableErrors.add(wrapped);
  return wrapped;
}

export interface AgentRequestErrorDetails {
  readonly retryable: boolean;
  readonly code?: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

const TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
]);

export function normalizeAgentRequestError(
  error: unknown,
  now = Date.now(),
): AgentRequestErrorDetails {
  const record = objectRecord(error);
  const cause = objectRecord(record?.cause);
  const response = objectRecord(record?.response);
  const code = stringValue(record?.code) ?? stringValue(cause?.code);
  const status =
    typeof response?.status === 'number' ? response.status : undefined;
  const cancelled =
    record?.name === 'AbortError' ||
    record?.name === 'TimeoutError' ||
    code === 'ERR_CANCELED';
  const explicitlyNonRetryable =
    error !== null &&
    (typeof error === 'object' || typeof error === 'function') &&
    nonRetryableErrors.has(error);
  const retryableStatus =
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599 && status !== 501 && status !== 505);
  return {
    code,
    status,
    retryable:
      !cancelled &&
      !explicitlyNonRetryable &&
      (error instanceof AgentEmptyCompletionError ||
        error instanceof AgentIncompleteStreamError ||
        (status === undefined ? TRANSPORT_CODES.has(code) : retryableStatus)),
    retryAfterMs: readRetryAfter(response?.headers, now),
  };
}

function readRetryAfter(headers: unknown, now: number): number | undefined {
  const record = objectRecord(headers);
  if (!record) return undefined;
  let value: unknown;
  if (typeof record.get === 'function') {
    value = Reflect.apply(record.get, headers, ['retry-after']);
  } else {
    value = Object.entries(record).find(
      ([name]) => name.toLowerCase() === 'retry-after',
    )?.[1];
  }
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.ceil(seconds * 1000);
  if (typeof value !== 'string') return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
