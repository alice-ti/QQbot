export interface MemoryCheckpointMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface MemoryCheckpoint {
  version: 1;
  lastAccess: number;
  summary?: string;
  messages: MemoryCheckpointMessage[];
}

function isMessage(value: unknown): value is MemoryCheckpointMessage {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    (record.role === 'user' || record.role === 'assistant') &&
    typeof record.content === 'string' &&
    Object.keys(record).every((key) => key === 'role' || key === 'content')
  );
}

export function parseMemoryCheckpoint(value: unknown): MemoryCheckpoint {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid memory checkpoint');
  }
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !Number.isSafeInteger(record.lastAccess) ||
    (record.lastAccess as number) < 0 ||
    (record.summary !== undefined && typeof record.summary !== 'string') ||
    !Array.isArray(record.messages) ||
    !record.messages.every(isMessage)
  ) {
    throw new Error('Invalid memory checkpoint');
  }
  return {
    version: 1,
    lastAccess: record.lastAccess as number,
    ...(record.summary === undefined
      ? {}
      : { summary: record.summary as string }),
    messages: record.messages.map((message) => ({ ...message })),
  };
}

export function serializeMemoryCheckpoint(
  checkpoint: MemoryCheckpoint,
  maxMessages: number,
  maxBytes: number,
): string {
  const next = parseMemoryCheckpoint(checkpoint);
  next.messages = next.messages.slice(-maxMessages);
  const content = JSON.stringify(next);
  if (Buffer.byteLength(content) <= maxBytes) return content;
  // Keep the largest intact suffix without repeatedly serializing every
  // oversized intermediate state. Complete answers stay in the archive.
  const messages = next.messages;
  let low = 0;
  let high = messages.length;
  let best: string | undefined;
  while (low <= high) {
    const removed = Math.floor((low + high) / 2);
    next.messages = messages.slice(removed);
    const candidate = JSON.stringify(next);
    if (Buffer.byteLength(candidate) <= maxBytes) {
      best = candidate;
      high = removed - 1;
    } else {
      low = removed + 1;
    }
  }
  if (best !== undefined) return best;
  throw new Error('Memory checkpoint exceeds its byte budget');
}
