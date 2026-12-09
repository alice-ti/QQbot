export interface HistoryEntry {
  messageId: string;
  createdAt: string;
  truncated?: boolean;
}
export interface ArchiveQuery {
  query?: string;
  since?: string;
  until?: string;
  limit?: number;
  excludeMessageId?: string;
}
export interface ArchiveOptions<T extends HistoryEntry> {
  namespace: 'history' | 'groupHistory';
  collection: 'turns' | 'messages';
  recordLimitKey: string;
  archiveLimitKey: string;
  byteLimitKey: string;
  defaultRecordLimit: number;
  defaultByteLimit: number;
  textFields: Array<keyof T & string>;
  searchFields?: Array<keyof T & string>;
  validate: (value: unknown) => value is T;
}
export interface ArchiveLimits {
  maxTurns: number;
  maxBytes: number;
  maxCharacters: number;
}

export function isHistoryEntry(value: unknown): value is HistoryEntry {
  return (
    !!value &&
    typeof value === 'object' &&
    'messageId' in value &&
    typeof value.messageId === 'string' &&
    value.messageId.length > 0 &&
    value.messageId.length <= 1024 &&
    'createdAt' in value &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (!('truncated' in value) || typeof value.truncated === 'boolean')
  );
}

export function fitHistoryRecords<T extends HistoryEntry>(
  turns: T[],
  options: ArchiveOptions<T>,
  limits: ArchiveLimits,
): T[] {
  const next = [...turns]
    .sort(
      (left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt),
    )
    .slice(-limits.maxTurns)
    .map((turn) => {
      const result = { ...turn };
      for (const field of options.textFields) {
        const characters = Array.from(String(turn[field]));
        if (characters.length > limits.maxCharacters)
          Object.assign(result, {
            [field]: characters.slice(0, limits.maxCharacters).join(''),
            truncated: true,
          });
      }
      return result;
    });
  while (
    next.length > 1 &&
    Buffer.byteLength(serializeHistoryRecords(next, options.collection)) >
      limits.maxBytes
  ) {
    next.shift();
  }
  while (
    Buffer.byteLength(serializeHistoryRecords(next, options.collection)) >
    limits.maxBytes
  ) {
    const turn = next[0];
    if (!turn || options.textFields.every((field) => !turn[field]))
      throw new Error('History record metadata exceeds its storage limit');
    for (const field of options.textFields) {
      const characters = Array.from(String(turn[field]));
      Object.assign(turn, {
        [field]: characters
          .slice(0, Math.floor(characters.length / 2))
          .join(''),
      });
    }
    turn.truncated = true;
  }
  return next;
}

export function serializeHistoryRecords<T extends HistoryEntry>(
  turns: T[],
  collection: ArchiveOptions<T>['collection'],
): string {
  return JSON.stringify({ version: 1, [collection]: turns });
}
