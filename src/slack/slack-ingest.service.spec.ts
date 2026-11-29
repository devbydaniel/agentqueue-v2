import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SlackIngestService } from './slack-ingest.service.js';
import type { SlackTrigger } from '../config/trigger-config.interface.js';
import type { TriggerConfigService } from '../config/trigger-config.service.js';
import type { RunsService } from '../runs/runs.service.js';
import type { ExternalSessionRepository } from '../runs/external-session.repository.js';
import type { ExternalSessionRow } from '../database/external-sessions.schema.js';
import type { SlackService } from './slack.service.js';

/** Flush pending microtasks so fire-and-forget chains complete. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

const HOUR_MS = 60 * 60 * 1000;

describe('SlackIngestService', () => {
  const sessionKey = 'slack:assistant:D123:1700000000.000100';
  let service: SlackIngestService;
  let tmpDir: string;
  let runsService: jest.Mocked<
    Pick<
      RunsService,
      'abortSession' | 'stopSession' | 'hasUnfinishedSessionRuns' | 'enqueue'
    >
  >;
  let externalSessionRepository: jest.Mocked<
    Pick<
      ExternalSessionRepository,
      'findBySessionKey' | 'deleteBySessionKey' | 'upsertSession'
    >
  >;
  let slackService: jest.Mocked<Pick<SlackService, 'sendDirectMessage'>>;

  function message(text: string) {
    return service.ingestMessage({
      botName: 'assistant',
      channelId: 'D123',
      userId: 'U1',
      threadTs: '1700000000.000100',
      text,
    });
  }

  function givenSessionLastActive(msAgo: number): void {
    externalSessionRepository.findBySessionKey.mockResolvedValue({
      provider: 'slack',
      sessionKey,
      lastActivityAt: new Date(Date.now() - msAgo),
    } as ExternalSessionRow);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-ingest-'));
    const trigger: SlackTrigger = {
      name: 'slack-assistant',
      type: 'slack',
      bot_name: 'assistant',
      bot_token: 'xoxb-token',
      signing_secret: 'secret',
      cwd: tmpDir,
    };
    const triggerConfigService = {
      getSlackTriggersForBot: jest.fn().mockReturnValue([trigger]),
    };
    runsService = {
      abortSession: jest.fn().mockReturnValue(true),
      stopSession: jest.fn().mockReturnValue(true),
      hasUnfinishedSessionRuns: jest.fn().mockResolvedValue(false),
      enqueue: jest
        .fn()
        .mockResolvedValue({ runId: 'run-1', status: 'waiting' }),
    };
    externalSessionRepository = {
      findBySessionKey: jest.fn().mockResolvedValue(null),
      deleteBySessionKey: jest.fn().mockResolvedValue(undefined),
      upsertSession: jest.fn().mockResolvedValue(undefined),
    };
    slackService = {
      sendDirectMessage: jest.fn().mockResolvedValue(undefined),
    };

    service = new SlackIngestService(
      triggerConfigService as unknown as TriggerConfigService,
      runsService as unknown as RunsService,
      externalSessionRepository as unknown as ExternalSessionRepository,
      slackService as unknown as SlackService,
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('reset', () => {
    it('stops the running run, so the reset reply is the last word', async () => {
      await message('/reset');
      await flush();

      expect(externalSessionRepository.deleteBySessionKey).toHaveBeenCalledWith(
        sessionKey,
      );
      // A stopped run posts no error; an aborted one would post "Run aborted".
      expect(runsService.stopSession).toHaveBeenCalledWith(sessionKey);
      expect(runsService.abortSession).not.toHaveBeenCalled();
      expect(slackService.sendDirectMessage).toHaveBeenCalledTimes(1);
      expect(slackService.sendDirectMessage).toHaveBeenCalledWith({
        botName: 'assistant',
        channelId: 'D123',
        text: 'Session reset. Send a new message to start fresh.',
        threadTs: '1700000000.000100',
      });
      expect(runsService.enqueue).not.toHaveBeenCalled();
    });

    it('still replies when stopping the run throws', async () => {
      runsService.stopSession.mockImplementation(() => {
        throw new Error('tracker broke');
      });

      await message('/reset');
      await flush();

      expect(slackService.sendDirectMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe('idle expiry', () => {
    it('starts a fresh session after an hour without activity', async () => {
      givenSessionLastActive(HOUR_MS + 1);

      await message('hello again');
      await flush();

      expect(runsService.hasUnfinishedSessionRuns).toHaveBeenCalledWith(
        sessionKey,
      );
      expect(externalSessionRepository.deleteBySessionKey).toHaveBeenCalledWith(
        sessionKey,
      );
      expect(runsService.abortSession).not.toHaveBeenCalled();
      expect(runsService.stopSession).not.toHaveBeenCalled();
      expect(runsService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ externalSessionId: sessionKey }),
      );
    });

    it('keeps a session whose run is still working, and aborts nothing', async () => {
      givenSessionLastActive(2 * HOUR_MS);
      runsService.hasUnfinishedSessionRuns.mockResolvedValue(true);

      await message('are you still on it?');
      await flush();

      expect(
        externalSessionRepository.deleteBySessionKey,
      ).not.toHaveBeenCalled();
      expect(runsService.abortSession).not.toHaveBeenCalled();
      expect(runsService.stopSession).not.toHaveBeenCalled();
      // The message continues the conversation, queued behind the run.
      expect(runsService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          externalSessionId: sessionKey,
          prompt: 'are you still on it?',
        }),
      );
      expect(slackService.sendDirectMessage).not.toHaveBeenCalled();
    });

    it('keeps a session active within the hour', async () => {
      givenSessionLastActive(HOUR_MS - 1000);

      await message('follow-up');
      await flush();

      expect(runsService.hasUnfinishedSessionRuns).not.toHaveBeenCalled();
      expect(
        externalSessionRepository.deleteBySessionKey,
      ).not.toHaveBeenCalled();
    });
  });
});
