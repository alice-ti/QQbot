export interface CommandHandler {
  handle(params: {
    content: string;
    groupOpenid: string;
    messageId: string;
    signal?: AbortSignal;
  }): Promise<void>;
}
