import { throwIfAborted } from '../../../common/cancellation.js';

export interface QqStreamFrame {
  input_mode: 'replace';
  input_state: 1 | 10;
  content_type: 'markdown';
  content_raw: string;
  msg_id: string;
  msg_seq: number;
  index: number;
  stream_msg_id?: string;
}

export interface QqNativeStreamSession {
  readonly published: boolean;
  readonly text: string;
  update(fullText: string): Promise<void>;
  complete(fullText?: string): Promise<void>;
  reset(): Promise<void>;
  cancel(): void;
}

type PostFrame = (frame: QqStreamFrame) => Promise<{ id?: string }>;

// The official Tencent SDK uses a 500ms throttle and a minimum of 300ms.
// Updates replace the same message and reuse msg_seq; only index advances.
const UPDATE_INTERVAL_MS = 500;

export class QqStreamSession implements QqNativeStreamSession {
  private streamId?: string;
  private index = 0;
  private lastSentText = '';
  private submittedText = '';
  private lastRoundSentText = '';
  private pendingText = '';
  private pendingRoundText = '';
  private roundPrefix = '';
  private lastFlushAt = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private completed = false;
  private cancelled = false;
  private wasPublished = false;
  private failure?: { error: unknown };
  private resetting?: Promise<void>;
  private readonly onAbort = () => this.cancel();

  constructor(
    private readonly messageId: string,
    private readonly sequence: number,
    private readonly post: PostFrame,
    private readonly reportFailure: () => void,
    private readonly signal?: AbortSignal,
  ) {
    this.signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  get published(): boolean {
    return this.wasPublished;
  }

  get text(): string {
    return this.lastRoundSentText;
  }

  async update(fullText: string): Promise<void> {
    throwIfAborted(this.signal);
    await this.resetting;
    throwIfAborted(this.signal);
    if (this.completed || this.cancelled) return;
    this.pendingRoundText = fullText;
    this.pendingText = this.withPublishedPrefix(fullText);
    if (this.failure) throw this.failure.error;
    if (
      !fullText.trim() ||
      this.pendingText === this.lastSentText ||
      this.inFlight
    )
      return;
    if (Date.now() - this.lastFlushAt >= UPDATE_INTERVAL_MS) {
      await this.flush(1);
    } else {
      this.schedule();
    }
  }

  async complete(fullText?: string): Promise<void> {
    throwIfAborted(this.signal);
    if (this.completed || this.cancelled) return;
    this.completed = true;
    this.clearTimer();
    try {
      await this.resetting;
      await this.inFlight?.catch(() => undefined);
      throwIfAborted(this.signal);
      if (this.cancelled) return;
      if (fullText !== undefined) {
        this.pendingRoundText = fullText;
        this.pendingText = this.withPublishedPrefix(fullText);
      }
      if (this.failure && !this.published) throw this.failure.error;
      if (!this.pendingText.trim() && !this.published) return;
      if (this.published && !this.streamId) {
        throw new Error(
          'QQ stream response did not include a message identifier',
        );
      }
      // DONE carries the latest full text, even when a generating update failed.
      await this.flush(10);
    } finally {
      this.signal?.removeEventListener('abort', this.onAbort);
    }
  }

  reset(): Promise<void> {
    if (this.completed || this.cancelled) return Promise.resolve();
    if (this.resetting) return this.resetting;
    const pending = this.resetRound();
    this.resetting = pending;
    void pending.then(
      () => {
        if (this.resetting === pending) this.resetting = undefined;
      },
      () => {
        if (this.resetting === pending) this.resetting = undefined;
      },
    );
    return pending;
  }

  private async resetRound(): Promise<void> {
    this.clearTimer();
    await this.inFlight?.catch(() => undefined);
    throwIfAborted(this.signal);
    if (this.cancelled) return;
    this.clearTimer();
    // The official API forbids changing SentContent (error 40007). A new
    // model round may append after that prefix, never replace it in place.
    const prefix = this.submittedText || this.lastSentText;
    this.roundPrefix = prefix ? `${prefix}\n\n` : '';
    this.pendingText = prefix;
    this.pendingRoundText = '';
    this.lastRoundSentText = '';
  }

  cancel(): void {
    this.cancelled = true;
    this.clearTimer();
    this.signal?.removeEventListener('abort', this.onAbort);
  }

  private schedule(): void {
    if (
      this.timer ||
      this.completed ||
      this.cancelled ||
      this.failure ||
      this.resetting
    )
      return;
    const delay = Math.max(
      0,
      UPDATE_INTERVAL_MS - (Date.now() - this.lastFlushAt),
    );
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.completed || this.cancelled || !this.pendingText.trim()) return;
      void this.flush(1).catch(() => this.reportFailure());
    }, delay);
    this.timer.unref();
  }

  private flush(state: 1 | 10): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (state === 1 && this.pendingText === this.lastSentText)
      return Promise.resolve();
    const pending = this.sendFrame(state);
    this.inFlight = pending;
    void pending.then(
      () => {
        if (this.inFlight === pending) this.inFlight = undefined;
        if (this.pendingText && this.pendingText !== this.lastSentText)
          this.schedule();
      },
      (error: unknown) => {
        if (this.inFlight === pending) this.inFlight = undefined;
        this.failure = { error };
      },
    );
    return pending;
  }

  private async sendFrame(state: 1 | 10): Promise<void> {
    throwIfAborted(this.signal);
    if (this.cancelled) return;
    const text = this.pendingText;
    const roundText = this.pendingRoundText;
    // A transport failure may arrive after QQ accepted the frame. Preserve
    // every submitted public prefix so the next request never removes it.
    this.submittedText = text;
    const response = await this.post({
      input_mode: 'replace',
      input_state: state,
      content_type: 'markdown',
      content_raw: text,
      msg_id: this.messageId,
      msg_seq: this.sequence,
      index: this.index++,
      ...(this.streamId ? { stream_msg_id: this.streamId } : {}),
    });
    throwIfAborted(this.signal);
    if (this.cancelled) return;
    this.wasPublished = true;
    this.lastSentText = text;
    this.lastRoundSentText = roundText;
    this.lastFlushAt = Date.now();
    if (!this.streamId && response.id) this.streamId = response.id;
    if (!this.streamId) {
      throw new Error(
        'QQ stream response did not include a message identifier',
      );
    }
    this.failure = undefined;
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private withPublishedPrefix(fullText: string): string {
    let candidate = this.roundPrefix + fullText;
    const prefix = this.submittedText || this.lastSentText;
    if (prefix && !candidate.startsWith(prefix)) {
      this.roundPrefix = `${prefix}\n\n最终答复已更新，以下为完整内容：\n`;
      candidate = this.roundPrefix + fullText;
    }
    return candidate;
  }
}
