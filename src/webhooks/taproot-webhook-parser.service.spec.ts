import { BadRequestException } from '@nestjs/common';
import {
  TAPROOT_TIMESTAMP_WINDOW_MS,
  TaprootWebhookParserService,
} from './taproot-webhook-parser.service.js';

describe('TaprootWebhookParserService', () => {
  const parser = new TaprootWebhookParserService();
  const now = 1_764_400_000_000;

  describe('hasFreshTimestamp', () => {
    it('accepts timestamps within the window on either side', () => {
      for (const offset of [
        0,
        TAPROOT_TIMESTAMP_WINDOW_MS,
        -TAPROOT_TIMESTAMP_WINDOW_MS,
      ]) {
        expect(
          parser.hasFreshTimestamp({ webhookTimestamp: now + offset }, now),
        ).toBe(true);
      }
    });

    it('rejects timestamps outside the window, non-numbers and non-objects', () => {
      const outside = now - TAPROOT_TIMESTAMP_WINDOW_MS - 1;
      expect(parser.hasFreshTimestamp({ webhookTimestamp: outside }, now)).toBe(
        false,
      );
      expect(parser.hasFreshTimestamp({ webhookTimestamp: NaN }, now)).toBe(
        false,
      );
      expect(parser.hasFreshTimestamp({}, now)).toBe(false);
      expect(parser.hasFreshTimestamp(null, now)).toBe(false);
    });
  });

  describe('parsePayload', () => {
    it('parses a stop', () => {
      expect(
        parser.parsePayload({
          action: 'stop',
          chatId: 'chat-1',
          webhookTimestamp: now,
        }),
      ).toEqual({ action: 'stop', chatId: 'chat-1' });
    });

    it('parses a message, treating absent ancestors as a follow-up', () => {
      expect(
        parser.parsePayload({
          action: 'message',
          chatId: 'chat-1',
          messageId: 'msg-2',
          text: 'next',
          page: { id: 'page-1', title: '' },
          webhookTimestamp: now,
        }),
      ).toEqual({
        action: 'message',
        chatId: 'chat-1',
        messageId: 'msg-2',
        text: 'next',
        page: { id: 'page-1', title: '' },
        ancestors: null,
      });
    });

    it('rejects a stop without a chatId', () => {
      expect(() => parser.parsePayload({ action: 'stop' })).toThrow(
        BadRequestException,
      );
    });
  });
});
