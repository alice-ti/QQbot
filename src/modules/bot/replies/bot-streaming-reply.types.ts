export interface BotStreamingReplySequence {
  getSequence: () => number;
  reserveSequence: () => number;
}

export interface BotStreamingReplySink {
  onContentDelta(delta: string): Promise<void>;
  reset(): Promise<void>;
  finish(fullText: string): Promise<void>;
  dispose(): void;
}
