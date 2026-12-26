import * as os from 'node:os';
import {
  getTestDb,
  truncateAll,
  closeTestDb,
} from '../../test/integration/db.js';
import { RunsService } from './runs.service.js';
import { RunRepository } from './run.repository.js';
import { RunEventRepository } from './run-event.repository.js';
import { ExternalSessionRepository } from './external-session.repository.js';
import { RunLifecycleService } from './run-lifecycle.service.js';
import { RunProcessorService } from './run-processor.service.js';
import { ActiveSessionTrackerService } from './active-session-tracker.service.js';
import type { PiSessionFactory } from './pi-session.factory.js';
import type { RunHandlerBuilder } from './run-handler-builder.service.js';
import type { RunSourceNotifier } from './run-source-notifier.service.js';
import type { RunCompletionNotifier } from './run-completion.notifier.js';
import type { AppConfigService } from '../config/app-config.service.js';
import type { Boss } from '../queue/queue.tokens.js';
import type { ExternalSessionProvider } from './external-session.repository.js';
import type { TriggerConfigService } from '../config/trigger-config.service.js';
import { TelegramIngestService } from '../telegram/telegram-ingest.service.js';
import type { TelegramService } from '../telegram/telegram.service.js';
import type { TelegramChatSettingsRepository } from '../telegram/telegram-chat-settings.repository.js';
import type { OpenaiTtsService } from '../speech/openai-tts.service.js';
import { SlackIngestService } from '../slack/slack-ingest.service.js';
import type { SlackService } from '../slack/slack.service.js';

/**
 * A stop against the real runs table: the session's queued runs are aborted
 * so the worker never starts them, and its running run is stopped without
 * reporting an error to its source. Linear and Taproot stops and Telegram and
 * Slack resets all end a session's runs this way.
 */
describe('RunsService.stopSessionRuns (integration)', () => {
  const sessionKey = 'linear-session-1';
  let runRepository: RunRepository;
  let runsService: RunsService;
  let processor: RunProcessorService;
  let boss: { send: jest.Mock; cancel: jest.Mock };
  let piSessionFactory: { create: jest.Mock; close: jest.Mock };
  let sourceNotifier: {
    notifySuccess: jest.Mock;
    notifyError: jest.Mock;
    notifyStopped: jest.Mock;
  };

  /** A pi session whose prompt works until it is aborted. */
  function workingSession() {
    let finish = (): void => undefined;
    return {
      sessionId: 'pi-session-1',
      model: undefined,
      getActiveToolNames: () => [],
      subscribe: () => () => undefined,
      prompt: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      waitForIdle: () => Promise.resolve(),
      steer: () => Promise.resolve('queued'),
      clearQueue: () => ({ steering: [], followUp: [] }),
      abort: () => {
        finish();
        return Promise.resolve();
      },
    };
  }

  async function queuedRun(
    jobId: string,
    source: ExternalSessionProvider = 'linear',
    externalSessionId = sessionKey,
  ): Promise<string> {
    const run = await runRepository.create({
      source,
      triggerName: 'coding-agent',
      // eslint-disable-next-line sonarjs/publicly-writable-directories -- test-only placeholder path
      cwd: '/tmp/repo',
      prompt: 'fix the bug',
      externalSessionId,
    });
    await runRepository.markWaitingQueueJob(run.id, jobId);
    return run.id;
  }

  async function statusOf(runId: string): Promise<string | undefined> {
    return (await runRepository.findById(runId))?.status;
  }

  beforeAll(() => {
    runRepository = new RunRepository(getTestDb());
  });

  beforeEach(async () => {
    await truncateAll();
    boss = {
      send: jest.fn(),
      cancel: jest.fn().mockResolvedValue(undefined),
    };
    piSessionFactory = {
      create: jest.fn(() => Promise.resolve(workingSession())),
      close: jest.fn().mockResolvedValue(undefined),
    };
    sourceNotifier = {
      notifySuccess: jest.fn().mockResolvedValue(undefined),
      notifyError: jest.fn().mockResolvedValue(undefined),
      notifyStopped: jest.fn(),
    };
    const appConfig = { runTimeoutMs: 60_000 } as AppConfigService;
    const handlerBuilder = {
      buildForRun: () => ({ additionalHandlers: [], traceContext: undefined }),
      buildEnvForRun: () => Promise.resolve({}),
    };
    processor = new RunProcessorService(
      piSessionFactory as unknown as PiSessionFactory,
      new ActiveSessionTrackerService(),
      new RunLifecycleService(
        runRepository,
        new ExternalSessionRepository(getTestDb()),
        {
          notify: jest.fn().mockResolvedValue(undefined),
        } as unknown as RunCompletionNotifier,
        appConfig,
      ),
      handlerBuilder as unknown as RunHandlerBuilder,
      sourceNotifier as unknown as RunSourceNotifier,
      [],
    );
    runsService = new RunsService(
      processor,
      runRepository,
      new RunEventRepository(getTestDb()),
      boss as unknown as Boss,
      appConfig,
      new ExternalSessionRepository(getTestDb()),
    );
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('aborts queued runs so the worker never starts them', async () => {
    const first = await queuedRun('job-1');
    const second = await queuedRun('job-2');

    await expect(runsService.stopSessionRuns(sessionKey)).resolves.toEqual({
      cancelled: 2,
      stopped: false,
    });

    expect(boss.cancel).toHaveBeenCalledWith(
      'runs',
      expect.arrayContaining(['job-1', 'job-2']),
    );
    expect(await statusOf(first)).toBe('aborted');
    expect(await statusOf(second)).toBe('aborted');

    // A job the cancel missed still reaches the worker: it skips the run.
    await processor.processRun(first);
    await processor.processRun(second);
    expect(piSessionFactory.create).not.toHaveBeenCalled();
    expect(sourceNotifier.notifySuccess).not.toHaveBeenCalled();
    expect(sourceNotifier.notifyError).not.toHaveBeenCalled();
  });

  it('stops the running run and aborts the queued one, reporting no error', async () => {
    const running = await queuedRun('job-1');
    const processing = processor.processRun(running);
    // Wait until the run is working (tracked, its pi session being created).
    while (piSessionFactory.create.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await statusOf(running)).toBe('running');
    const queued = await queuedRun('job-2');

    await expect(runsService.stopSessionRuns(sessionKey)).resolves.toEqual({
      cancelled: 1,
      stopped: true,
    });
    await expect(processing).rejects.toThrow('Agent run aborted');

    expect(await statusOf(running)).toBe('aborted');
    expect(await statusOf(queued)).toBe('aborted');
    expect(boss.cancel).toHaveBeenCalledWith('runs', ['job-2']);
    expect(sourceNotifier.notifyError).not.toHaveBeenCalled();
    expect(sourceNotifier.notifySuccess).not.toHaveBeenCalled();

    await processor.processRun(queued);
    expect(piSessionFactory.create).toHaveBeenCalledTimes(1);
  });
  describe('resets', () => {
    const resetReply = 'Session reset. Send a new message to start fresh.';
    const triggerBase = { name: 'assistant', cwd: os.tmpdir() };

    /** Assert the reset cancelled `runId`, and the worker then skips it. */
    async function expectNeverStarts(runId: string): Promise<void> {
      expect(await statusOf(runId)).toBe('aborted');
      expect(boss.cancel).toHaveBeenCalledWith('runs', ['job-1']);
      await processor.processRun(runId);
      expect(piSessionFactory.create).not.toHaveBeenCalled();
      expect(sourceNotifier.notifySuccess).not.toHaveBeenCalled();
      expect(sourceNotifier.notifyError).not.toHaveBeenCalled();
    }

    it('a Telegram reset cancels the queued run, so only the reset reply is sent', async () => {
      const telegramKey = 'telegram:main-bot:123:main';
      const queued = await queuedRun('job-1', 'telegram', telegramKey);
      const telegramService = {
        sendDirectMessage: jest.fn().mockResolvedValue(undefined),
        stopTypingIndicator: jest.fn(),
      };
      const ingest = new TelegramIngestService(
        {
          getTelegramTriggersForBot: () => [
            { ...triggerBase, type: 'telegram', bot_token: 't', user_id: '1' },
          ],
        } as unknown as TriggerConfigService,
        runsService,
        new ExternalSessionRepository(getTestDb()),
        telegramService as unknown as TelegramService,
        {} as TelegramChatSettingsRepository,
        {} as OpenaiTtsService,
      );

      await ingest.ingestMessage({
        botName: 'main-bot',
        chatId: '123',
        userId: '1',
        text: '/reset',
      });

      await expectNeverStarts(queued);
      expect(telegramService.sendDirectMessage).toHaveBeenCalledTimes(1);
      expect(telegramService.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: resetReply }),
      );
    });

    it('a Slack reset cancels the queued run, so only the reset reply is posted', async () => {
      const slackKey = 'slack:assistant:D1:1.2';
      const queued = await queuedRun('job-1', 'slack', slackKey);
      const slackService = {
        sendDirectMessage: jest.fn().mockResolvedValue(undefined),
      };
      const ingest = new SlackIngestService(
        {
          getSlackTriggersForBot: () => [{ ...triggerBase, type: 'slack' }],
        } as unknown as TriggerConfigService,
        runsService,
        new ExternalSessionRepository(getTestDb()),
        slackService as unknown as SlackService,
      );

      await ingest.ingestMessage({
        botName: 'assistant',
        channelId: 'D1',
        userId: 'U1',
        threadTs: '1.2',
        text: '/reset',
      });

      await expectNeverStarts(queued);
      expect(slackService.sendDirectMessage).toHaveBeenCalledTimes(1);
      expect(slackService.sendDirectMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: resetReply }),
      );
    });
  });
});
