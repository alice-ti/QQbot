import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../common/cancellation.js';
import type { HistorySearchRequest } from './conversation-history.service.js';
import { FileHistoryArchive, isHistoryEntry } from './file-history-archive.js';

export interface GroupHistoryMessageInput {
  messageId: string;
  content: string;
  createdAt?: string;
  authorId?: string;
  authorName?: string;
  bot?: boolean;
  truncated?: boolean;
}
export interface GroupHistoryMessage extends GroupHistoryMessageInput {
  createdAt: string;
}
export interface GroupHistorySearchResult {
  matches: GroupHistoryMessage[];
  truncated: boolean;
}

@Injectable()
export class GroupHistoryService extends FileHistoryArchive<GroupHistoryMessage> {
  private readonly appId: string;
  private readonly maxPendingMessages: number;
  private pendingMessages = 0;
  constructor(config: ConfigService) {
    super(config, {
      namespace: 'groupHistory',
      collection: 'messages',
      recordLimitKey: 'maxMessagesPerGroup',
      archiveLimitKey: 'maxGroups',
      byteLimitKey: 'maxGroupBytes',
      defaultRecordLimit: 2000,
      defaultByteLimit: 8 * 1024 * 1024,
      textFields: ['content'],
      searchFields: ['content', 'authorId', 'authorName'],
      validate: (value): value is GroupHistoryMessage =>
        isHistoryEntry(value) &&
        'content' in value &&
        typeof value.content === 'string' &&
        (!('authorId' in value) ||
          (typeof value.authorId === 'string' &&
            Array.from(value.authorId).length <= 256)) &&
        (!('authorName' in value) ||
          (typeof value.authorName === 'string' &&
            Array.from(value.authorName).length <= 256)) &&
        (!('bot' in value) || typeof value.bot === 'boolean'),
    });
    this.appId = config.get<string>('qq.appId') ?? 'default';
    this.maxPendingMessages =
      config.get<number>('groupHistory.maxPendingMessages') ?? 1000;
    if (
      !Number.isSafeInteger(this.maxPendingMessages) ||
      this.maxPendingMessages <= 0
    )
      throw new Error(
        'groupHistory.maxPendingMessages must be a positive integer',
      );
  }
  async recordMessage(
    groupOpenid: string,
    message: GroupHistoryMessageInput,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfAborted(signal);
    if (this.pendingMessages >= this.maxPendingMessages)
      return Promise.reject(new Error('Group history write queue is full'));
    const createdAt =
      message.createdAt === undefined
        ? new Date(Date.now()).toISOString()
        : message.createdAt;
    if (
      typeof createdAt !== 'string' ||
      !Number.isFinite(Date.parse(createdAt))
    )
      return Promise.reject(new Error('Invalid group history timestamp'));
    const metadataTruncated = [message.authorId, message.authorName].some(
      (value) => typeof value === 'string' && Array.from(value).length > 256,
    );
    const record = {
      messageId: message.messageId,
      content: message.content,
      createdAt: new Date(createdAt).toISOString(),
      ...(message.bot === undefined ? {} : { bot: message.bot }),
      ...(metadataTruncated
        ? { truncated: true }
        : message.truncated === undefined
          ? {}
          : { truncated: message.truncated }),
      ...(typeof message.authorId === 'string'
        ? { authorId: Array.from(message.authorId).slice(0, 256).join('') }
        : {}),
      ...(typeof message.authorName === 'string'
        ? { authorName: Array.from(message.authorName).slice(0, 256).join('') }
        : {}),
    };
    const key = this.groupKey(groupOpenid);
    this.pendingMessages += 1;
    return this.appendRecord(key, record, signal).finally(() => {
      this.pendingMessages -= 1;
    });
  }
  search(
    groupOpenid: string,
    request: HistorySearchRequest & { excludeMessageId?: string },
    signal?: AbortSignal,
  ): Promise<GroupHistorySearchResult> {
    return this.searchRecords(this.groupKey(groupOpenid), request, signal);
  }
  getMessage(
    groupOpenid: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<GroupHistoryMessage | undefined> {
    return this.getRecord(this.groupKey(groupOpenid), messageId, signal);
  }
  private groupKey(groupOpenid: string): string {
    if (typeof groupOpenid !== 'string' || !groupOpenid.trim())
      throw new Error(
        'Group history is unavailable without a group identifier',
      );
    return JSON.stringify([this.appId, groupOpenid]);
  }
}
