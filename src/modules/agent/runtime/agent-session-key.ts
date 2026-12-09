import type { AgentSession } from './agent.service.js';

export function getAgentSessionKey(
  appId: string,
  request: AgentSession,
): string {
  if (request.scope === 'group-member') {
    return `qqbot:${appId}:group:${request.groupOpenid}:user:${request.userOpenid}`;
  }
  const scope = request.scope ?? 'group';
  const peerId =
    request.scope === 'user' ? request.userOpenid : request.groupOpenid;
  return `qqbot:${appId}:${scope}:${peerId}`;
}
