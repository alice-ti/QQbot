import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { throwIfAborted } from '../../../common/cancellation.js';
import { QqStreamService } from '../api/qq-stream.service.js';
import type { BotMessage } from '../interfaces/bot-message.interface.js';
import { BotReplyService } from './bot-reply.service.js';
import { ReplyDeliveryService } from './reply-delivery.service.js';
import { DEFAULT_QQ_MESSAGE_CHUNK_SIZE } from './message-splitter.js';
import { BotStreamingReplySession } from './bot-streaming-reply.session.js';
import type {
  BotStreamingReplySequence,
  BotStreamingReplySink,
} from './bot-streaming-reply.types.js';

export type {
  BotStreamingReplySequence,
  BotStreamingReplySink,
} from './bot-streaming-reply.types.js';

@Injectable()
export class BotStreamingReplyService {
  private readonly owners = new Map<string, { dispose?: () => void }>();
  private readonly chunkSize: number;
  private readonly firstChunkSize: number;
  private readonly enabled: boolean;

  constructor(
    private readonly replies: BotReplyService,
    private readonly delivery: ReplyDeliveryService,
    config: ConfigService,
    @Optional() private readonly native?: QqStreamService,
  ) {
    const enabled = config.get<unknown>('agent.streamingEnabled');
    this.enabled = enabled === undefined ? true : (enabled as boolean);
    if (typeof this.enabled !== 'boolean') {
      throw new Error('agent.streamingEnabled must be a boolean');
    }
    this.chunkSize =
      config.get<number>('qq.messageChunkSize') ??
      DEFAULT_QQ_MESSAGE_CHUNK_SIZE;
    this.firstChunkSize =
      config.get<number>('qq.streamingFirstChunkCharacters') ??
      Math.min(160, this.chunkSize);
    if (!Number.isSafeInteger(this.chunkSize) || this.chunkSize < 64) {
      throw new Error('qq.messageChunkSize must be an integer of at least 64');
    }
    if (
      !Number.isSafeInteger(this.firstChunkSize) ||
      this.firstChunkSize < 32 ||
      this.firstChunkSize > this.chunkSize
    ) {
      throw new Error(
        'qq.streamingFirstChunkCharacters must be between 32 and qq.messageChunkSize',
      );
    }
  }

  create(
    message: BotMessage,
    conversationKey: string,
    signal?: AbortSignal,
    sequence?: BotStreamingReplySequence,
  ): BotStreamingReplySink | undefined {
    if (!this.enabled) return undefined;
    throwIfAborted(signal);
    this.owners.get(conversationKey)?.dispose?.();
    const owner: { dispose?: () => void } = {};
    this.owners.set(conversationKey, owner);
    this.delivery.clear(conversationKey);
    let localSequence = 0;
    const sink = new BotStreamingReplySession(
      message,
      conversationKey,
      sequence ?? {
        getSequence: () => localSequence,
        reserveSequence: () => ++localSequence,
      },
      {
        replies: this.replies,
        delivery: this.delivery,
        native: this.native,
        chunkSize: this.chunkSize,
        firstChunkSize: this.firstChunkSize,
        isCurrent: () => this.owners.get(conversationKey) === owner,
        release: () => {
          if (this.owners.get(conversationKey) === owner)
            this.owners.delete(conversationKey);
        },
      },
      signal,
    );
    owner.dispose = () => sink.dispose();
    return sink;
  }
}
