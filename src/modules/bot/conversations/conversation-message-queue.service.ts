import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import { getBotConversationKey } from '../events/bot-message-key.js';
import { ConversationTaskService } from './conversation-task.service.js';
import type {
  ConversationTaskContext,
  ConversationTaskResult,
} from './conversation-task.service.js';
import type { AgentFollowUp } from '../../agent/runtime/agent-follow-up.js';
import { isBotControlCommand } from '../constants/commands.js';

export interface ConversationMessageContext extends ConversationTaskContext {
  readonly takeFollowUp?: () => AgentFollowUp[];
}

interface MessageBatch {
  key: string;
  messages: BotMessage[];
  mergeable: boolean;
  started: boolean;
  redirectedTo?: MessageBatch;
  result?: Promise<ConversationTaskResult>;
}

@Injectable()
export class ConversationMessageQueueService {
  private readonly batches = new Map<string, MessageBatch[]>();
  private readonly mergeTargets = new Map<string, MessageBatch>();
  private readonly pending = new Set<Promise<ConversationTaskResult>>();
  private readonly mode: 'queue' | 'steer';

  constructor(
    private readonly tasks: ConversationTaskService,
    config: ConfigService,
  ) {
    const mode = config.get<unknown>('qq.messageHandlingMode') ?? 'queue';
    if (mode !== 'queue' && mode !== 'steer') {
      throw new Error('qq.messageHandlingMode must be queue or steer');
    }
    this.mode = mode;
  }

  enqueue(
    message: BotMessage,
    work: (
      message: BotMessage,
      context: ConversationMessageContext,
    ) => Promise<void>,
  ): Promise<ConversationTaskResult> {
    const key = getBotConversationKey(message);
    const mergeable = this.canMerge(message);
    const target = this.mergeTargets.get(key);
    if (mergeable && target && !target.started && !target.redirectedTo) {
      target.messages.push(message);
      return target.result!;
    }
    this.mergeTargets.delete(key);
    const batch: MessageBatch = {
      key,
      messages: [message],
      mergeable,
      started: false,
    };
    const queue = this.batches.get(key) ?? [];
    queue.push(batch);
    this.batches.set(key, queue);
    if (mergeable) this.mergeTargets.set(key, batch);
    const taskKey =
      message.content.trim().toUpperCase() === '/STATUS'
        ? `status:${key}:${message.id}`
        : key;
    batch.result = this.tasks
      .enqueue(
        taskKey,
        async (context) => {
          batch.started = true;
          if (this.mergeTargets.get(key) === batch)
            this.mergeTargets.delete(key);
          if (batch.redirectedTo) return;
          const latest = batch.messages.at(-1)!;
          const combined = {
            ...latest,
            content: batch.messages.map((entry) => entry.content).join('\n\n'),
          };
          await work(combined, {
            ...context,
            ...(this.mode === 'steer' && mergeable
              ? { takeFollowUp: () => this.takeFollowUp(batch) }
              : {}),
          });
        },
        { control: isBotControlCommand(message.content, message.scope) },
      )
      .then(async (result) =>
        batch.redirectedTo ? batch.redirectedTo.result! : result,
      )
      .finally(() => {
        this.pending.delete(batch.result!);
        this.remove(batch);
      });
    this.pending.add(batch.result);
    return batch.result;
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
  }

  stop(key: string): void {
    this.mergeTargets.delete(key);
    this.batches.delete(key);
  }

  private takeFollowUp(active: MessageBatch): AgentFollowUp[] {
    const queue = this.batches.get(active.key);
    if (!queue) return [];
    const followUps: AgentFollowUp[] = [];
    const start = queue.indexOf(active);
    if (start < 0) return [];
    for (const candidate of queue.slice(start + 1)) {
      if (candidate.redirectedTo === active) continue;
      if (candidate.started || !candidate.mergeable || candidate.redirectedTo)
        break;
      candidate.redirectedTo = active;
      if (this.mergeTargets.get(active.key) === candidate) {
        this.mergeTargets.delete(active.key);
      }
      followUps.push(
        ...candidate.messages.map(({ content, id }) => ({
          content,
          messageId: id,
        })),
      );
    }
    return followUps;
  }

  private canMerge(message: BotMessage): boolean {
    return (
      !!message.content.trim() &&
      !message.content.trim().startsWith('/') &&
      !message.hasAttachments &&
      message.images.length === 0 &&
      !message.referenceMessageId &&
      !message.embeddedContent
    );
  }

  private remove(batch: MessageBatch): void {
    if (this.mergeTargets.get(batch.key) === batch)
      this.mergeTargets.delete(batch.key);
    const queue = this.batches.get(batch.key);
    if (!queue) return;
    const index = queue.indexOf(batch);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.batches.delete(batch.key);
  }
}
