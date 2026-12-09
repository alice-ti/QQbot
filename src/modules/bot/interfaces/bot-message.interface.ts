import type { ImageInput } from '../../vision/interfaces/image-understanding.interface.js';

export interface BotMessage {
  scope: 'group' | 'user';
  peerId: string;
  userOpenid?: string;
  id: string;
  content: string;
  images: ImageInput[];
  hasAttachments?: boolean;
  mentioned: boolean;
  referenceMessageId?: string;
  embeddedContent?: string;
}
