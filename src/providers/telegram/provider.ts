import { timingSafeEqual } from 'node:crypto';
import { parseTelegramUpdate } from './parse.js';
import type { TelegramInbound } from './types.js';

export type TelegramConfig = { botToken: string; webhookSecret: string; apiBaseUrl?: string };

export class TelegramProvider {
  private readonly base: string;
  constructor(private readonly cfg: TelegramConfig) {
    this.base = (cfg.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  }

  verifySecret(header: string | undefined): boolean {
    const secret = this.cfg.webhookSecret;
    if (typeof header !== 'string' || !secret) return false;
    const a = Buffer.from(header, 'utf8');
    const b = Buffer.from(secret, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  parseUpdate(body: unknown): TelegramInbound | null {
    return parseTelegramUpdate(body);
  }

  private async call(method: string, payload: Record<string, unknown>): Promise<{ result?: { message_id?: number } }> {
    const res = await fetch(`${this.base}/bot${this.cfg.botToken}/${method}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000), // a hung Telegram call must not block the worker; throw -> outbox retries
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const raw = await res.text();
    let json: { ok?: boolean; result?: { message_id?: number } } | undefined;
    try { json = JSON.parse(raw); } catch { /* handled below */ }
    if (!res.ok || !json || json.ok !== true) {
      throw new Error(`Telegram ${method} failed: ${res.status} ${raw}`);
    }
    return json;
  }

  private async sendMessage(
    chatId: number | string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<{ messageId: number }> {
    const payload: Record<string, unknown> = { chat_id: chatId, text };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    const json = await this.call('sendMessage', payload);
    const id = json.result?.message_id;
    if (typeof id !== 'number') throw new Error(`Telegram sendMessage: missing message_id in response`);
    return { messageId: id };
  }

  async send(chatId: number | string, text: string): Promise<{ messageId: number }> {
    return this.sendMessage(chatId, text);
  }

  /** Prompt the agent to share their own phone number (agent sign-up). One-time contact keyboard. */
  async sendContactRequest(chatId: number | string, text: string): Promise<{ messageId: number }> {
    return this.sendMessage(chatId, text, {
      keyboard: [[{ text: '📱 Share my number', request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });
  }

  /** Send a message and clear any custom keyboard (used to close the sign-up flow). */
  async sendRemovingKeyboard(chatId: number | string, text: string): Promise<{ messageId: number }> {
    return this.sendMessage(chatId, text, { remove_keyboard: true });
  }

  async editMessage(chatId: number | string, messageId: number, text: string): Promise<void> {
    await this.call('editMessageText', { chat_id: chatId, message_id: messageId, text });
  }
}
