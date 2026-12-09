import { ConfigService } from '@nestjs/config';
import { ConversationMessageQueueService } from '../conversation-message-queue.service.js';
import { ConversationTaskService } from '../conversation-task.service.js';
import type { BotMessage } from '../../interfaces/bot-message.interface.js';

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

export function message(
  id: string,
  content = id,
  overrides: Partial<BotMessage> = {},
): BotMessage {
  return {
    scope: 'group',
    peerId: 'group-1',
    userOpenid: 'user-1',
    id,
    content,
    images: [],
    mentioned: true,
    ...overrides,
  };
}

export function createQueue(mode = 'queue') {
  const config = new ConfigService({ qq: { messageHandlingMode: mode } });
  const tasks = new ConversationTaskService(config);
  const queue = new ConversationMessageQueueService(tasks, config);
  return { queue, tasks };
}

export const flushTasks = () =>
  new Promise<void>((resolve) => setImmediate(resolve));
