import { Injectable, Logger } from '@nestjs/common';
import { telegramConfig } from '../config/telegram.config';
import type { BillingRequestType } from '../enum';
import { errorMessage } from '../utils/error.util';

/** A renewal / plan-change payment, as the admins see it on Telegram. */
export interface PaymentNotice {
  billingId: string;
  billingState?: BillingRequestType;
  subscriptionId?: string;
  userId?: string;
  paymentId?: string;
  amount?: number;
  currency?: string;
  planName?: string;
  tokens?: number;
  transactionHash?: string;
  receipt?: { buffer: Buffer; mimetype: string; filename: string };
}

const TITLES: Record<string, string> = {
  RENEWAL: '💰 New renewal payment submitted',
  PLAN_CHANGE: '💰 New plan-change payment submitted',
};

/** Telegram must not hold a request open: give up after this long. */
const TELEGRAM_TIMEOUT_MS = 10_000;

/**
 * Tells the admins on Telegram that a user sent a receipt for a renewal or a
 * plan change - the same message subscription sends for a first payment. It
 * never throws: a Telegram failure is logged and the user's payment stands.
 */
@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);
  private readonly token?: string;
  private readonly chatId?: string;
  private readonly threadId?: number;

  constructor() {
    const { botToken, chatId, threadId } = telegramConfig();
    this.token = botToken;
    this.chatId = chatId;
    this.threadId = threadId;

    if (!this.token || !this.chatId) {
      this.logger.warn(
        'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: notifications disabled',
      );
    }
  }

  async notifyPayment(n: PaymentNotice): Promise<void> {
    if (!this.token || !this.chatId) return;

    const text = paymentText(n);

    try {
      if (n.receipt) {
        // A photo shows in the chat; a PDF goes as a document.
        const isImage = n.receipt.mimetype.startsWith('image/');
        const form = new FormData();
        form.append('chat_id', this.chatId);
        if (this.threadId) {
          form.append('message_thread_id', String(this.threadId));
        }
        form.append('caption', text);
        form.append(
          isImage ? 'photo' : 'document',
          new Blob([new Uint8Array(n.receipt.buffer)], {
            type: n.receipt.mimetype,
          }),
          n.receipt.filename,
        );
        await this.call(isImage ? 'sendPhoto' : 'sendDocument', form);
      } else {
        await this.call(
          'sendMessage',
          JSON.stringify({
            chat_id: this.chatId,
            ...(this.threadId ? { message_thread_id: this.threadId } : {}),
            text,
          }),
          { 'Content-Type': 'application/json' },
        );
      }
    } catch (error) {
      this.logger.warn(
        `Telegram notify failed billingId=${n.billingId}: ${errorMessage(error)}`,
      );
    }
  }

  private async call(
    method: string,
    body: BodyInit,
    headers?: Record<string, string>,
  ): Promise<void> {
    const res = await fetch(
      `https://api.telegram.org/bot${this.token}/${method}`,
      {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      // Telegram's description only: the URL carries the bot token.
      throw new Error(`Telegram ${res.status}: ${await res.text()}`);
    }
  }
}

/** The message text; a line whose value is missing is left out. */
export function paymentText(n: PaymentNotice): string {
  return [
    TITLES[n.billingState ?? ''] ?? '💰 New payment submitted',
    n.planName ? `Plan: ${n.planName}` : null,
    n.amount !== undefined
      ? `Amount: ${n.amount}${n.currency ? ` ${n.currency}` : ''}`
      : null,
    n.tokens !== undefined ? `Tokens: ${n.tokens}` : null,
    n.transactionHash ? `Hash: ${n.transactionHash}` : null,
    `User_ID: ${n.userId ?? '-'}`,
    n.subscriptionId ? `Subscription_ID: ${n.subscriptionId}` : null,
    `Billing_ID: ${n.billingId}`,
    n.paymentId ? `Payment_ID: ${n.paymentId}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}
