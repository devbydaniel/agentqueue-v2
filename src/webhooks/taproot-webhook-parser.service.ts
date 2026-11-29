import { BadRequestException, Injectable } from '@nestjs/common';
import { isValidHexHmacSha256 } from './hmac-signature.js';

/**
 * How far `webhookTimestamp` may be from now, either way. Taproot signs each
 * delivery attempt when it sends it, so this only has to cover clock skew.
 */
export const TAPROOT_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;

export interface TaprootPage {
  id: string;
  title: string;
}

export interface TaprootMessagePayload {
  action: 'message';
  /** The chat block's id; also the run's external session id. */
  chatId: string;
  messageId: string;
  text: string;
  page: TaprootPage;
  /**
   * Ancestor block texts, outermost first, on the chat's first message only;
   * null on follow-ups.
   */
  ancestors: string[] | null;
}

export interface TaprootStopPayload {
  action: 'stop';
  chatId: string;
}

export type TaprootWebhookPayload = TaprootMessagePayload | TaprootStopPayload;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value !== '';

/** Signature, timestamp and shape checks for Taproot chat webhooks. */
@Injectable()
export class TaprootWebhookParserService {
  verifySignature(rawBody: Buffer, signature: string, secret: string): boolean {
    return isValidHexHmacSha256(rawBody, signature, secret);
  }

  /** Whether the body carries a `webhookTimestamp` (ms) inside the window. */
  hasFreshTimestamp(body: unknown, now = Date.now()): boolean {
    const timestamp = isObject(body) ? body['webhookTimestamp'] : undefined;
    return (
      typeof timestamp === 'number' &&
      Number.isFinite(timestamp) &&
      Math.abs(now - timestamp) <= TAPROOT_TIMESTAMP_WINDOW_MS
    );
  }

  parsePayload(body: unknown): TaprootWebhookPayload {
    if (!isObject(body)) {
      throw this.invalid('body must be an object');
    }
    const chatId = body['chatId'];
    if (!isNonEmptyString(chatId)) {
      throw this.invalid('chatId must be a non-empty string');
    }
    const action = body['action'];
    if (action === 'stop') return { action, chatId };
    if (action === 'message') return this.parseMessage(body, chatId);
    throw this.invalid(`unsupported action: ${String(action)}`);
  }

  private parseMessage(
    body: JsonObject,
    chatId: string,
  ): TaprootMessagePayload {
    const { messageId, text } = body;
    if (!isNonEmptyString(messageId)) {
      throw this.invalid('messageId must be a non-empty string');
    }
    if (!isNonEmptyString(text) || text.trim() === '') {
      throw this.invalid('text must be a non-empty string');
    }
    return {
      action: 'message',
      chatId,
      messageId,
      text,
      page: this.parsePage(body['page']),
      ancestors: this.parseAncestors(body['ancestors']),
    };
  }

  private parsePage(page: unknown): TaprootPage {
    if (
      !isObject(page) ||
      !isNonEmptyString(page['id']) ||
      typeof page['title'] !== 'string'
    ) {
      throw this.invalid('page must be an object with string id and title');
    }
    return { id: page['id'], title: page['title'] };
  }

  private parseAncestors(ancestors: unknown): string[] | null {
    if (ancestors === null || ancestors === undefined) return null;
    if (
      !Array.isArray(ancestors) ||
      !ancestors.every((a) => typeof a === 'string')
    ) {
      throw this.invalid('ancestors must be an array of strings or null');
    }
    return ancestors;
  }

  private invalid(reason: string): BadRequestException {
    return new BadRequestException(
      `Invalid Taproot webhook payload: ${reason}`,
    );
  }
}
