import type { BotMessage } from '../interfaces/bot-message.interface.js';

export function getBotConversationKey(message: BotMessage): string {
  return JSON.stringify([message.scope, message.peerId, message.userOpenid]);
}
