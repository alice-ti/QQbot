import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FileHistoryArchive,
  isHistoryEntry,
} from './storage/file-history-archive.js';

export interface HistoryTurnInput {
  messageId: string;
  userContent: string;
  assistantContent: string;
}
export interface HistoryMatch extends HistoryTurnInput {
  createdAt: string;
  truncated?: boolean;
}
export interface HistorySearchRequest {
  query?: string;
  since?: string;
  until?: string;
  limit?: number;
}
export interface HistorySearchResult {
  matches: HistoryMatch[];
  truncated: boolean;
}

@Injectable()
export class ConversationHistoryService extends FileHistoryArchive<HistoryMatch> {
  constructor(config: ConfigService) {
    super(config, {
      namespace: 'history',
      collection: 'turns',
      recordLimitKey: 'maxTurnsPerSession',
      archiveLimitKey: 'maxSessions',
      byteLimitKey: 'maxSessionBytes',
      defaultRecordLimit: 500,
      defaultByteLimit: 4 * 1024 * 1024,
      textFields: ['userContent', 'assistantContent'],
      validate: (value): value is HistoryMatch =>
        isHistoryEntry(value) &&
        'userContent' in value &&
        typeof value.userContent === 'string' &&
        'assistantContent' in value &&
        typeof value.assistantContent === 'string',
    });
  }
  appendTurn(
    sessionKey: string,
    turn: HistoryTurnInput,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.appendRecord(
      sessionKey,
      { ...turn, createdAt: new Date(Date.now()).toISOString() },
      signal,
    );
  }
  search(
    sessionKey: string,
    request: HistorySearchRequest,
    signal?: AbortSignal,
  ): Promise<HistorySearchResult> {
    return this.searchRecords(sessionKey, request, signal);
  }
  clear(sessionKey: string, signal?: AbortSignal): Promise<void> {
    return this.clearRecords(sessionKey, signal);
  }
}
