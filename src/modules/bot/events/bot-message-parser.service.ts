import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GroupHistoryService } from '../../history/group-history.service.js';
import type { ImageInput } from '../../vision/interfaces/image-understanding.interface.js';
import { C2cMessageDto, GroupMessageDto } from '../dto/bot-event.dto.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import { extractGroupMessageContent } from './group-message-content.js';

@Injectable()
export class BotMessageParserService {
  private readonly logger = new Logger(BotMessageParserService.name);

  constructor(private readonly groupHistory: GroupHistoryService) {}

  parse(
    eventType: string,
    data: Record<string, unknown>,
  ): BotMessage | undefined {
    if (eventType === 'C2C_MESSAGE_CREATE') {
      const message = plainToInstance(C2cMessageDto, data);
      if (validateSync(message).length > 0) {
        throw new BadRequestException('Invalid QQ private message');
      }
      const images = this.extractImages(message.attachments);
      if (message.author.bot) return;
      if (!message.content.trim() && images.length === 0) return;
      return {
        scope: 'user',
        peerId: message.author.user_openid,
        userOpenid: message.author.user_openid,
        id: message.id,
        content: message.content.trim(),
        images,
        ...(message.attachments?.length ? { hasAttachments: true } : {}),
        mentioned: false,
        ...(message.message_reference?.message_id
          ? { referenceMessageId: message.message_reference.message_id }
          : {}),
      };
    }

    if (
      eventType !== 'GROUP_AT_MESSAGE_CREATE' &&
      eventType !== 'GROUP_MESSAGE_CREATE'
    ) {
      return;
    }
    // Normalize nested message elements ourselves after shallow validation;
    // class-transformer would otherwise recursively traverse their raw tree.
    const { msg_elements: elements, ...messageData } = data;
    const message = plainToInstance(GroupMessageDto, messageData);
    if (elements !== undefined) message.msg_elements = elements as unknown[];
    if (validateSync(message).length > 0) {
      throw new BadRequestException('Invalid QQ group message');
    }
    const normalized = extractGroupMessageContent(message);
    if (normalized.archiveContent) {
      this.archiveGroupMessage(
        message,
        normalized.archiveContent,
        normalized.truncated,
      );
    }
    if (message.author?.bot) return;

    const selfMentions = message.mentions?.filter((mention) => mention.is_you);
    const mentioned =
      eventType === 'GROUP_AT_MESSAGE_CREATE' || !!selfMentions?.length;
    // 续聊期间 @ 其他成员或 @ 全体成员的消息不交给机器人。
    if (
      !mentioned &&
      (message.mentions?.length || /<@!?[^>]+>/.test(message.content))
    ) {
      return;
    }
    let content = message.content;
    for (const mention of selfMentions ?? []) {
      const openid = mention.member_openid ?? mention.id;
      if (openid) {
        content = content
          .replaceAll(`<@${openid}>`, '')
          .replaceAll(`<@!${openid}>`, '');
      }
    }
    content = content.trim();
    const images = this.extractImages(message.attachments);
    // 引用消息本身也是用户输入；即使当前文本只有 @ 机器人，也要继续读取引用内容。
    if (
      !content &&
      images.length === 0 &&
      !normalized.embeddedContent &&
      !message.message_reference?.message_id
    )
      return;

    return {
      scope: 'group',
      peerId: message.group_openid,
      userOpenid:
        message.author?.member_openid ??
        message.author?.user_openid ??
        message.author?.id,
      id: message.id,
      content,
      images,
      ...(message.attachments?.length ? { hasAttachments: true } : {}),
      mentioned,
      ...(normalized.embeddedContent
        ? { embeddedContent: normalized.embeddedContent }
        : {}),
      ...(message.message_reference?.message_id
        ? { referenceMessageId: message.message_reference.message_id }
        : {}),
    };
  }

  private archiveGroupMessage(
    message: GroupMessageDto,
    content: string,
    truncated: boolean,
  ): void {
    const authorId = Array.from(
      (
        message.author?.member_openid ??
        message.author?.user_openid ??
        message.author?.id ??
        ''
      ).trim(),
    )
      .slice(0, 256)
      .join('');
    const authorName = Array.from(
      (
        message.author?.member_nickname ??
        message.author?.username ??
        ''
      ).trim(),
    )
      .slice(0, 128)
      .join('');
    try {
      void this.groupHistory
        .recordMessage(message.group_openid, {
          messageId: message.id,
          content,
          ...(truncated ? { truncated: true } : {}),
          ...(message.timestamp &&
          Number.isFinite(Date.parse(message.timestamp))
            ? { createdAt: new Date(message.timestamp).toISOString() }
            : {}),
          ...(authorId ? { authorId } : {}),
          ...(authorName ? { authorName } : {}),
          bot: message.author?.bot ?? false,
        })
        .catch(() => {
          this.logger.warn('QQ group message archive write failed');
        });
    } catch {
      this.logger.warn('QQ group message archive write failed');
    }
  }

  private extractImages(
    attachments: Array<{ content_type?: string; url?: string }> | undefined,
  ): ImageInput[] {
    return (attachments ?? [])
      .filter((attachment) => {
        const contentType = attachment.content_type?.toLowerCase();
        return (
          (contentType === 'image' || contentType?.startsWith('image/')) &&
          Boolean(attachment.url)
        );
      })
      .slice(0, 4)
      .map((attachment) => ({
        url: attachment.url!,
        contentType: attachment.content_type,
      }));
  }
}
