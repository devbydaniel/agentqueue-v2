import { Logger } from '@nestjs/common';
import { TaprootService } from './taproot.service.js';
import type { TaprootTrigger } from '../config/trigger-config.interface.js';

describe('TaprootService', () => {
  const trigger: TaprootTrigger = {
    name: 'taproot',
    type: 'taproot',
    base_url: 'https://taproot.example',
    signing_secret: 'secret',
    cwd: '/tmp',
  };
  let service: TaprootService;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    service = new TaprootService();
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('posts the activity as JSON to the chat activities endpoint', async () => {
    await service.postActivity(trigger, 'chat/1', {
      type: 'message',
      text: 'hi',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://taproot.example/api/agent/chats/chat%2F1/activities',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"type":"message","text":"hi"}',
      }),
    );
  });

  it('logs and drops a non-2xx answer without throwing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    fetchMock.mockResolvedValue(new Response('no such chat', { status: 404 }));

    await expect(
      service.postActivity(trigger, 'chat-1', { type: 'done' }),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Taproot rejected an activity; dropping it',
      expect.objectContaining({ chatId: 'chat-1', status: 404 }),
    );
  });

  it('logs and drops a network error without throwing', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(
      service.postActivity(trigger, 'chat-1', { type: 'stopped' }),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
  });

  it('reports a stop to the chat client once', () => {
    const client = service.chatClient(trigger, 'chat-1');
    const other = service.chatClient(trigger, 'chat-2');

    service.markStopped('chat-1');

    expect(other.consumeStop()).toBe(false);
    expect(client.consumeStop()).toBe(true);
    expect(client.consumeStop()).toBe(false);
  });
});
