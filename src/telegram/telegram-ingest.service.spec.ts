import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TelegramIngestService } from './telegram-ingest.service.js';
import type { TelegramTrigger } from '../config/trigger-config.interface.js';
import type { TriggerConfigService } from '../config/trigger-config.service.js';
import type { RunsService } from '../runs/runs.service.js';
import type { ExternalSessionRepository } from '../runs/external-session.repository.js';
import type { TelegramService } from './telegram.service.js';
import type { TelegramChatSettingsRepository } from './telegram-chat-settings.repository.js';
import type { OpenaiTtsService } from '../speech/openai-tts.service.js';

/** Flush pending microtasks so fire-and-forget chains complete. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe('TelegramIngestService', () => {
  const sessionKey = 'telegram:main-bot:123:main';
  let service: TelegramIngestService;
  let tmpDir: string;
  let runsService: jest.Mocked<
    Pick<RunsService, 'stopSessionRuns' | 'steerSession' | 'enqueue'>
  >;
  let externalSessionRepository: jest.Mocked<
    Pick<ExternalSessionRepository, 'deleteBySessionKey' | 'upsertSession'>
  >;
  let telegramService: jest.Mocked<
    Pick<
      TelegramService,
      | 'sendDirectMessage'
      | 'emitRunError'
      | 'stopTypingIndicator'
      | 'startTypingIndicator'
    >
  >;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-ingest-'));
    const trigger: TelegramTrigger = {
      name: 'daniel-assistant',
      type: 'telegram',
      bot_name: 'main-bot',
      bot_token: 'bot-token',
      user_id: '456',
      cwd: tmpDir,
    };
    const triggerConfigService = {
      getTelegramTriggersForBot: jest.fn().mockReturnValue([trigger]),
    };
    runsService = {
      stopSessionRuns: jest
        .fn()
        .mockResolvedValue({ cancelled: 0, stopped: true }),
      steerSession: jest.fn().mockResolvedValue(false),
      enqueue: jest
        .fn()
        .mockResolvedValue({ runId: 'run-1', status: 'waiting' }),
    };
    externalSessionRepository = {
      deleteBySessionKey: jest.fn().mockResolvedValue(undefined),
      upsertSession: jest.fn().mockResolvedValue(undefined),
    };
    telegramService = {
      sendDirectMessage: jest.fn().mockResolvedValue(undefined),
      emitRunError: jest.fn().mockResolvedValue(undefined),
      stopTypingIndicator: jest.fn(),
      startTypingIndicator: jest.fn(),
    };

    service = new TelegramIngestService(
      triggerConfigService as unknown as TriggerConfigService,
      runsService as unknown as RunsService,
      externalSessionRepository as unknown as ExternalSessionRepository,
      telegramService as unknown as TelegramService,
      {
        isVoiceEnabled: jest.fn().mockResolvedValue(false),
      } as unknown as TelegramChatSettingsRepository,
      { isAvailable: jest.fn() } as unknown as OpenaiTtsService,
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('reset', () => {
    function reset(text = '/reset') {
      return service.ingestMessage({
        botName: 'main-bot',
        chatId: '123',
        userId: '456',
        replyToMessageId: 7,
        text,
      });
    }

    it('stops the running run, so the reset reply is the last word', async () => {
      await expect(reset()).resolves.toEqual({
        accepted: true,
        handled: true,
      });
      await flush();

      expect(externalSessionRepository.deleteBySessionKey).toHaveBeenCalledWith(
        sessionKey,
      );
      // A stopped run reports no error; an aborted one would send "Run aborted".
      expect(runsService.stopSessionRuns).toHaveBeenCalledWith(sessionKey);
      expect(telegramService.stopTypingIndicator).toHaveBeenCalledWith(
        sessionKey,
      );
      expect(telegramService.sendDirectMessage).toHaveBeenCalledTimes(1);
      expect(telegramService.sendDirectMessage).toHaveBeenCalledWith({
        botToken: 'bot-token',
        chatId: '123',
        text: 'Session reset. Send a new message to start fresh.',
        messageThreadId: undefined,
        replyToMessageId: 7,
      });
      expect(telegramService.emitRunError).not.toHaveBeenCalled();
      expect(runsService.enqueue).not.toHaveBeenCalled();
    });

    it('cancels the queued runs before replying, so none starts and replies after it', async () => {
      const order: string[] = [];
      runsService.stopSessionRuns.mockImplementation(() => {
        order.push('stop');
        return Promise.resolve({ cancelled: 2, stopped: false });
      });
      telegramService.sendDirectMessage.mockImplementation(() => {
        order.push('reply');
        return Promise.resolve();
      });

      await reset();
      await flush();

      expect(runsService.stopSessionRuns).toHaveBeenCalledWith(sessionKey);
      expect(order).toEqual(['stop', 'reply']);
      expect(telegramService.emitRunError).not.toHaveBeenCalled();
    });

    it('replies the same when no run was in progress', async () => {
      runsService.stopSessionRuns.mockResolvedValue({
        cancelled: 0,
        stopped: false,
      });

      await reset('🆕 New Session');
      await flush();

      expect(telegramService.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'Session reset. Send a new message to start fresh.',
        }),
      );
      expect(telegramService.emitRunError).not.toHaveBeenCalled();
    });

    it('still replies when stopping the run throws', async () => {
      runsService.stopSessionRuns.mockRejectedValue(new Error('tracker broke'));

      await reset();
      await flush();

      expect(telegramService.sendDirectMessage).toHaveBeenCalledTimes(1);
    });
  });
});
