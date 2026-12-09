import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentSessionSettingsService } from '../../agent/models/agent-session-settings.service.js';
import { getAgentSessionKey } from '../../agent/runtime/agent-session-key.js';
import { AgentTurnTraceService } from '../../agent/runtime/agent-turn-trace.service.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';

const PHASE_LABELS: Record<string, string> = {
  queued: '排队中',
  preparing: '准备上下文',
  model: '模型生成中',
  tools: '执行工具中',
  archiving: '保存会话',
  sending: '发送回复中',
};
const STATUS_LABELS: Record<string, string> = {
  running: '处理中',
  completed: '已完成',
  cancelled: '已停止',
  'timed-out': '已超时',
  failed: '处理失败',
  incomplete: '未完整完成',
  filtered: '内容未能提供',
};

@Injectable()
export class AgentSettingsCommandHandler {
  private readonly appId: string;

  constructor(
    private readonly settings: AgentSessionSettingsService,
    config: ConfigService,
    @Optional() private readonly traces?: AgentTurnTraceService,
  ) {
    this.appId = config.get<string>('qq.appId') ?? 'default';
  }

  replyFor(message: BotMessage): string | undefined {
    const [command, ...args] = message.content.trim().split(/\s+/u);
    const normalized = command.toUpperCase();
    if (!['/MODEL', '/EFFORT', '/STATUS'].includes(normalized))
      return undefined;
    if (message.scope === 'group' && !message.userOpenid) {
      return '当前消息缺少成员标识，无法查询或修改个人会话设置。';
    }
    const sessionKey = getAgentSessionKey(
      this.appId,
      message.scope === 'user'
        ? { scope: 'user', userOpenid: message.userOpenid ?? message.peerId }
        : {
            scope: 'group-member',
            groupOpenid: message.peerId,
            userOpenid: message.userOpenid!,
          },
    );
    if (normalized === '/STATUS') {
      return args.length ? '用法：/STATUS' : this.status(sessionKey);
    }
    if (args.length > 1)
      return `用法：${normalized} [${normalized === '/MODEL' ? '模型名' : 'none|low|high|max'}|default]`;
    try {
      if (normalized === '/MODEL') return this.model(sessionKey, args[0]);
      return this.effort(sessionKey, args[0]?.toLowerCase());
    } catch {
      return normalized === '/MODEL'
        ? '未知或不可用的模型，请发送 /MODEL 查看可用列表。'
        : '思考强度无效，可选 none、low、high、max 或 default。';
    }
  }

  private model(sessionKey: string, value?: string): string {
    if (value) {
      const selection = this.settings.setModel(sessionKey, value);
      return `当前会话模型已设置为 ${selection.model}，后续请求生效，会话记录保留。`;
    }
    const current = this.settings.resolve(sessionKey);
    return [
      `当前模型：${current.model}`,
      `可用模型：${this.settings.listModels().join('、')}`,
      '用法：/MODEL 模型名；/MODEL default 恢复默认。',
    ].join('\n');
  }

  private effort(sessionKey: string, value?: string): string {
    const selection = value
      ? this.settings.setEffort(sessionKey, value)
      : this.settings.resolve(sessionKey);
    return [
      `当前会话思考强度：${selection.reasoningEffort ?? '服务商默认'}${value ? '（后续请求生效）' : ''}`,
      '可选：none（关闭思考）、low、high、max；default 恢复默认。',
    ].join('\n');
  }

  private status(sessionKey: string): string {
    const status = this.traces?.getStatus(sessionKey);
    if (!status) return '当前没有可查询的任务记录。';
    return [
      `任务：${status.traceId.slice(0, 8)}`,
      `状态：${STATUS_LABELS[status.status] ?? '处理中'}`,
      `阶段：${PHASE_LABELS[status.phase] ?? '准备上下文'}`,
      ...(status.model ? [`模型：${status.model}`] : []),
      `耗时：${(status.elapsedMs / 1000).toFixed(1)} 秒`,
    ].join('\n');
  }
}
