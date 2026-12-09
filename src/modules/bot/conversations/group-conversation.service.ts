import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class GroupConversationService {
  private readonly idleTimeoutMs: number;
  private readonly activeMembers = new Map<string, number>();
  private readonly maxActiveMembers: number;

  constructor(configService: ConfigService) {
    this.idleTimeoutMs = configService.get<number>('qq.groupFollowUpMs') ?? 0;
    this.maxActiveMembers =
      configService.get<number>('qq.maxActiveMembers') ?? 1_000;
    if (!Number.isSafeInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new Error('qq.groupFollowUpMs must be a non-negative integer');
    }
  }

  accept(
    groupOpenid: string,
    userOpenid: string | undefined,
    mentioned: boolean,
  ): boolean {
    const now = Date.now();
    for (const [key, expiresAt] of this.activeMembers) {
      if (expiresAt <= now) this.activeMembers.delete(key);
    }

    // 缺少成员标识时仍兼容原有 @ 消息，但不能开启免 @ 续聊。
    if (!userOpenid || this.idleTimeoutMs === 0) return mentioned;

    const key = JSON.stringify([groupOpenid, userOpenid]);
    if (!mentioned && !this.activeMembers.has(key)) return false;

    this.activeMembers.delete(key);
    this.activeMembers.set(key, now + this.idleTimeoutMs);
    if (this.activeMembers.size > this.maxActiveMembers) {
      this.activeMembers.delete(this.activeMembers.keys().next().value);
    }
    return true;
  }

  stop(groupOpenid: string, userOpenid: string | undefined): void {
    this.activeMembers.delete(JSON.stringify([groupOpenid, userOpenid]));
  }
}
