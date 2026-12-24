import type { Logger } from 'pino';

export interface TelegramSender {
  send(chatId: string, text: string): Promise<unknown>;
}

/**
 * Sends alerts DIRECTLY via the Telegram provider (never via the outbox: an alert may be ABOUT the
 * outbox). `onSent` lets the caller record the delivered alert in GB's relay log; it is best-effort
 * and never affects the alert.
 */
export class TelegramAlerter {
  constructor(
    private readonly provider: TelegramSender | undefined,
    private readonly chatId: string | undefined,
    private readonly logger?: Logger,
    private readonly onSent?: (chatId: string, messageId: number, text: string) => Promise<void>,
  ) {}

  async alert(text: string): Promise<void> {
    if (!this.provider || !this.chatId) {
      this.logger?.warn({ text }, 'alert not delivered: telegram not configured');
      return;
    }
    const res = await this.provider.send(this.chatId, text);
    const messageId = (res as { messageId?: unknown } | null)?.messageId;
    if (this.onSent && typeof messageId === 'number') {
      try {
        await this.onSent(this.chatId, messageId, text);
      } catch (err) {
        this.logger?.warn({ err }, 'alert relay log not queued (record only)');
      }
    }
  }
}
