import type { AgentToolResult } from '../interfaces/agent-tool.interface.js';

export interface ToolResultRecord {
  version: 1;
  id: string;
  sessionHash: string;
  toolName: string;
  createdAt: number;
  expiresAt: number;
  result: AgentToolResult;
}

export interface ToolResultReadOptions {
  offset?: number;
  limit?: number;
  query?: string;
}

export interface ToolResultPage {
  resultId: string;
  toolName: string;
  content: string;
  offset: number;
  nextOffset?: number;
  totalCharacters: number;
  expiresAt: string;
  queryMatched?: boolean;
}

export function toolResultPage(
  record: ToolResultRecord,
  options: ToolResultReadOptions,
  maxRead: number,
): ToolResultPage {
  const characters = Array.from(record.result.content);
  let offset = Math.min(options.offset ?? 0, characters.length);
  let queryMatched: boolean | undefined;
  if (options.query) {
    const source = characters.slice(offset).join('');
    const match = source.indexOf(options.query);
    queryMatched = match >= 0;
    if (match >= 0) offset += Array.from(source.slice(0, match)).length;
  }
  const end = Math.min(
    offset + Math.min(options.limit ?? maxRead, maxRead),
    characters.length,
  );
  return {
    resultId: record.id,
    toolName: record.toolName,
    content: characters.slice(offset, end).join(''),
    offset,
    ...(end < characters.length ? { nextOffset: end } : {}),
    totalCharacters: characters.length,
    expiresAt: new Date(record.expiresAt).toISOString(),
    ...(queryMatched === undefined ? {} : { queryMatched }),
  };
}
