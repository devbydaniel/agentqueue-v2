import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  TaprootWebhooksService,
  composePrompt,
  type HandleTaprootWebhookParams,
} from './taproot-webhooks.service.js';
import {
  TAPROOT_TIMESTAMP_WINDOW_MS,
  TaprootWebhookParserService,
  type TaprootMessagePayload,
} from './taproot-webhook-parser.service.js';
import type { TriggerConfigService } from '../config/trigger-config.service.js';
import type { TaprootTrigger } from '../config/trigger-config.interface.js';
import type { RunsService } from '../runs/runs.service.js';
import { TaprootService } from '../taproot/taproot.service.js';
import { TaprootCallbackHandler } from '../callbacks/handlers/taproot.callback-handler.js';

const SECRET = 'shared-secret';

/** Flush pending microtasks so fire-and-forget chains complete. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function sign(rawBody: Buffer, secret = SECRET): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

describe('TaprootWebhooksService', () => {
  let service: TaprootWebhooksService;
  let taprootService: TaprootService;
  let trigger: TaprootTrigger;
  let runsService: jest.Mocked<
    Pick<
      RunsService,
      'enqueue' | 'steerSession' | 'abortSession' | 'abortWaitingSessionRuns'
    >
  >;
  let fetchMock: jest.SpyInstance;
  let tmpDir: string;

  /** Activity bodies posted to Taproot, in order. */
  const posted = (): unknown[] =>
    fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );

  function messageBody(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      action: 'message',
      chatId: 'chat-1',
      messageId: 'msg-1',
      text: 'draft the job ad from the bullets above',
      page: { id: 'page-1', title: 'Q1 planning' },
      ancestors: ['Q1 hiring plan', 'Senior backend role'],
      webhookTimestamp: Date.now(),
      ...overrides,
    };
  }

  function signed(
    body: unknown,
    overrides: Partial<HandleTaprootWebhookParams> = {},
  ): HandleTaprootWebhookParams {
    const rawBody = Buffer.from(JSON.stringify(body));
    return {
      triggerName: 'taproot',
      rawBody,
      signatureHeader: sign(rawBody),
      body,
      ...overrides,
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'taproot-webhooks-'));
    trigger = {
      name: 'taproot',
      type: 'taproot',
      base_url: 'https://taproot.example',
      signing_secret: SECRET,
      cwd: tmpDir,
      append_system_prompt:
        'Answering in chat {{chatId}} on {{pageTitle}} as {{agentName}} in {{cwd}}.',
      timeout_ms: 120_000,
    };
    const triggerConfigService = {
      getTaprootTrigger: jest.fn((name: string) =>
        name === trigger.name ? trigger : undefined,
      ),
    };
    runsService = {
      enqueue: jest
        .fn()
        .mockResolvedValue({ runId: 'run-1', status: 'waiting' }),
      steerSession: jest.fn().mockResolvedValue(false),
      abortSession: jest.fn().mockReturnValue(false),
      abortWaitingSessionRuns: jest.fn().mockResolvedValue(0),
    };
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('{}')));
    taprootService = new TaprootService();

    service = new TaprootWebhooksService(
      triggerConfigService as unknown as TriggerConfigService,
      new TaprootWebhookParserService(),
      runsService as unknown as RunsService,
      taprootService,
    );
  });

  afterEach(() => {
    fetchMock.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('checks', () => {
    it('answers 404 for an unknown trigger', () => {
      expect(() =>
        service.handleWebhook(signed(messageBody(), { triggerName: 'nope' })),
      ).toThrow(NotFoundException);
    });

    it('answers 401 for a missing signature', () => {
      expect(() =>
        service.handleWebhook(
          signed(messageBody(), { signatureHeader: undefined }),
        ),
      ).toThrow(UnauthorizedException);
    });

    it('answers 401 for a missing raw body', () => {
      expect(() =>
        service.handleWebhook(signed(messageBody(), { rawBody: undefined })),
      ).toThrow(UnauthorizedException);
    });

    it('answers 401 for a signature made with another secret', () => {
      const body = messageBody();
      const rawBody = Buffer.from(JSON.stringify(body));
      expect(() =>
        service.handleWebhook(
          signed(body, { signatureHeader: sign(rawBody, 'other-secret') }),
        ),
      ).toThrow(UnauthorizedException);
    });

    it('answers 401 when the body differs from what was signed', () => {
      const params = signed(messageBody());
      params.rawBody = Buffer.from(JSON.stringify(messageBody({ text: 'x' })));
      expect(() => service.handleWebhook(params)).toThrow(
        UnauthorizedException,
      );
    });

    it.each([
      ['stale', Date.now() - TAPROOT_TIMESTAMP_WINDOW_MS - 1000],
      ['from the future', Date.now() + TAPROOT_TIMESTAMP_WINDOW_MS + 1000],
      ['missing', undefined],
      ['not a number', '1764400000000'],
    ])('answers 401 for a %s timestamp', (_label, webhookTimestamp) => {
      expect(() =>
        service.handleWebhook(signed(messageBody({ webhookTimestamp }))),
      ).toThrow(UnauthorizedException);
      expect(runsService.enqueue).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown action', { action: 'delete' }],
      ['a missing chatId', { chatId: undefined }],
      ['an empty text', { text: '  ' }],
      ['a missing messageId', { messageId: undefined }],
      ['a missing page', { page: undefined }],
      ['ancestors that are not strings', { ancestors: [1, 2] }],
    ])('answers 400 for %s', (_label, overrides) => {
      expect(() =>
        service.handleWebhook(signed(messageBody(overrides))),
      ).toThrow(BadRequestException);
      expect(runsService.enqueue).not.toHaveBeenCalled();
    });

    it('answers 400 for a body that is not an object', () => {
      const rawBody = Buffer.from('[]');
      expect(() =>
        service.handleWebhook({
          triggerName: 'taproot',
          rawBody,
          signatureHeader: sign(rawBody),
          body: [],
        }),
      ).toThrow(BadRequestException);
    });
  });

  describe('message', () => {
    it('enqueues a run for the first message with the context in its prompt', async () => {
      service.handleWebhook(signed(messageBody()));
      await flush();

      expect(runsService.steerSession).toHaveBeenCalledWith(
        'chat-1',
        expect.any(String),
      );
      expect(runsService.enqueue).toHaveBeenCalledTimes(1);
      expect(runsService.enqueue).toHaveBeenCalledWith({
        source: 'taproot',
        triggerName: 'taproot',
        cwd: tmpDir,
        prompt: [
          '[This chat sits on the Taproot page "Q1 planning" (page id page-1), under these bullets, outermost first:]',
          '- Q1 hiring plan',
          '  - Senior backend role',
          '',
          'draft the job ad from the bullets above',
        ].join('\n'),
        externalSessionId: 'chat-1',
        appendSystemPrompt: `Answering in chat chat-1 on Q1 planning as taproot in ${tmpDir}.`,
        timeoutMs: 120_000,
      });
    });

    it('sends a follow-up (no ancestors) as the bare message, in the same session', async () => {
      service.handleWebhook(
        signed(messageBody({ ancestors: null, text: 'shorter please' })),
      );
      await flush();

      expect(runsService.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: 'shorter please',
          externalSessionId: 'chat-1',
        }),
      );
    });

    it('steers a message into the running run instead of enqueueing', async () => {
      runsService.steerSession.mockResolvedValue(true);

      service.handleWebhook(
        signed(messageBody({ ancestors: null, text: 'also add salary' })),
      );
      await flush();

      expect(runsService.steerSession).toHaveBeenCalledWith(
        'chat-1',
        'also add salary',
      );
      expect(runsService.enqueue).not.toHaveBeenCalled();
    });

    it('posts an error to the chat when the run cannot be enqueued', async () => {
      runsService.enqueue.mockRejectedValue(new Error('db down'));

      service.handleWebhook(signed(messageBody()));
      await flush();
      await flush();

      expect(posted()).toEqual([
        { type: 'error', text: 'Could not start the assistant: db down' },
      ]);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://taproot.example/api/agent/chats/chat-1/activities',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  describe('stop', () => {
    const stopBody = () => ({
      action: 'stop',
      chatId: 'chat-1',
      webhookTimestamp: Date.now(),
    });

    /** The aborted run's handler, as the run processor would build it. */
    const runHandler = () =>
      new TaprootCallbackHandler(taprootService.chatClient(trigger, 'chat-1'));

    it('aborts the running run and posts one stopped, and the run posts no error', async () => {
      runsService.abortSession.mockReturnValue(true);
      const handler = runHandler();

      service.handleWebhook(signed(stopBody()));
      await flush();
      // The aborted run unwinds and reports its failure.
      await handler.emitError('Run timed out after 1800000ms');

      expect(runsService.abortSession).toHaveBeenCalledWith('chat-1');
      expect(posted()).toEqual([{ type: 'stopped' }]);
    });

    it('posts one stopped when no run was active, and a later run still reports errors', async () => {
      service.handleWebhook(signed(stopBody()));
      await flush();
      await runHandler().emitError('boom');

      expect(runsService.abortSession).toHaveBeenCalledWith('chat-1');
      expect(posted()).toEqual([
        { type: 'stopped' },
        { type: 'error', text: 'boom' },
      ]);
    });

    it('aborts queued runs before the running run, and posts one stopped', async () => {
      const order: string[] = [];
      runsService.abortWaitingSessionRuns.mockImplementation(() => {
        order.push('queued');
        return Promise.resolve(2);
      });
      runsService.abortSession.mockImplementation(() => {
        order.push('running');
        return false;
      });

      service.handleWebhook(signed(stopBody()));
      await flush();

      expect(runsService.abortWaitingSessionRuns).toHaveBeenCalledWith(
        'chat-1',
      );
      expect(order).toEqual(['queued', 'running']);
      expect(posted()).toEqual([{ type: 'stopped' }]);
    });

    it('still stops the running run and posts stopped when aborting queued runs fails', async () => {
      runsService.abortWaitingSessionRuns.mockRejectedValue(new Error('db'));
      runsService.abortSession.mockReturnValue(true);

      service.handleWebhook(signed(stopBody()));
      await flush();
      await runHandler().emitError('Run aborted');

      expect(runsService.abortSession).toHaveBeenCalledWith('chat-1');
      expect(posted()).toEqual([{ type: 'stopped' }]);
    });

    it('suppresses only the aborted run: the next run reports again', async () => {
      runsService.abortSession.mockReturnValue(true);
      service.handleWebhook(signed(stopBody()));
      await flush();
      await runHandler().emitDone();
      await runHandler().emitDone();

      expect(posted()).toEqual([{ type: 'stopped' }, { type: 'done' }]);
    });
  });
});

describe('composePrompt', () => {
  const payload = (
    overrides: Partial<TaprootMessagePayload> = {},
  ): TaprootMessagePayload => ({
    action: 'message',
    chatId: 'chat-1',
    messageId: 'msg-1',
    text: 'hello',
    page: { id: 'page-1', title: '2026-11-29' },
    ancestors: null,
    ...overrides,
  });

  it('names the page for a chat at the top level of a page', () => {
    expect(composePrompt(payload({ ancestors: [] }))).toBe(
      '[This chat sits at the top level of the Taproot page "2026-11-29" (page id page-1).]\n\nhello',
    );
  });

  it('flattens multi-line ancestor texts to one bullet each', () => {
    expect(
      composePrompt(payload({ ancestors: ['line one\n  line two'] })),
    ).toBe(
      '[This chat sits on the Taproot page "2026-11-29" (page id page-1), under these bullets, outermost first:]\n- line one line two\n\nhello',
    );
  });
});
