import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { AgentToolRegistryService } from '../../agent-tool-registry.service.js';
import { SearchHistoryTool } from '../search-history.tool.js';
import type { GroupHistoryMessage } from '../../../../history/group-history.service.js';

export interface Match {
  messageId: string;
  createdAt: string;
  userContent: string;
  assistantContent: string;
  truncated?: boolean;
}

export const context = {
  sessionKey: 'current-session',
  messageId: 'current-message',
};

export const groupContext = { ...context, groupOpenid: 'current-group' };

export const match = (
  messageId: string,
  createdAt = '2026-12-01T12:00:00Z',
): Match => ({
  messageId,
  createdAt,
  userContent: '我们选择蓝色主题',
  assistantContent: '已决定使用蓝色。',
});

export const createTool = (
  matches: Match[] = [],
  tokenLimit = 4_000,
  groupMatches: GroupHistoryMessage[] = [],
) => {
  const search = jest.fn(async () => ({ matches, truncated: false }));
  const groupSearch = jest.fn(async () => ({
    matches: groupMatches,
    truncated: false,
  }));
  const registry = new AgentToolRegistryService();
  const tool = new SearchHistoryTool(
    registry,
    { search } as never,
    new ConfigService({ history: { searchTokenLimit: tokenLimit } }),
    { search: groupSearch } as never,
  );
  tool.onModuleInit();
  return { tool, search, groupSearch, registry };
};
