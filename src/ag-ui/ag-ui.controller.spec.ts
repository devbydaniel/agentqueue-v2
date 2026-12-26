import { EventType, type AGUIEvent, type Message } from '@ag-ui/core';
import { EventSchema } from '@ag-ui/core/schemas';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent' with {
  'resolution-mode': 'import',
};
import {
  assistantText,
  assistantToolCall,
  userText,
} from '../callbacks/handlers/__tests__/pi-event.fixtures.js';
import { TriggerConfigService } from '../config/trigger-config.service.js';
import type { AgUiTrigger } from '../config/trigger-config.interface.js';
import { RunsService, type EnqueueRunCommand } from '../runs/runs.service.js';
import { AgUiController } from './ag-ui.controller.js';
import { AgUiService } from './ag-ui.service.js';
import { AgUiStreamsService } from './ag-ui-streams.service.js';
import {
  AgUiCallbackHandlerFactory,
  type AgUiCallbackHandler,
} from './ag-ui.callback-handler.js';

const TRIGGER: AgUiTrigger = {
  name: 'assistant',
  type: 'ag-ui',
  token: 'secret-token',
  cwd: '/srv/assistant',
  append_system_prompt: 'You are {{agentName}} in {{threadId}}.',
};
const SESSION = 'ag-ui:assistant:t1';

const delta = (text: string) =>
  ({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
  }) as unknown as AgentSessionEvent;
const toolStart = {
  type: 'tool_execution_start',
  toolCallId: 'tc-1',
  toolName: 'bash',
  args: { command: 'ls' },
} as AgentSessionEvent;
const toolEnd = {
  type: 'tool_execution_end',
  toolCallId: 'tc-1',
  toolName: 'bash',
  result: { content: [{ type: 'text', text: 'a.md' }] },
  isError: false,
} as AgentSessionEvent;

/** Reads one AG-UI response; checks every event against the protocol. */
class Client {
  readonly events: AGUIEvent[] = [];
  done: Promise<void> = Promise.resolve();

  constructor(private readonly abort: AbortController) {}

  /** `done` settles when the stream ends, however it does. */
  follow(response: Response): this {
    this.done = this.read(response).catch(() => undefined);
    return this;
  }

  disconnect(): void {
    this.abort.abort();
  }

  get types(): string[] {
    return this.events.map((event) => event.type);
  }

  get text(): string {
    return this.events
      .map((event) =>
        event.type === EventType.TEXT_MESSAGE_CONTENT ? event.delta : '',
      )
      .join('');
  }

  private async read(response: Response): Promise<void> {
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        if (!frame.startsWith('data: ')) continue;
        const event = EventSchema.parse(JSON.parse(frame.slice(6)));
        this.events.push(event as AGUIEvent);
      }
    }
  }
}

describe('AG-UI endpoint', () => {
  let app: NestExpressApplication;
  let url: string;
  let factory: AgUiCallbackHandlerFactory;
  let runs: {
    enqueue: jest.Mock;
    steerSession: jest.Mock;
    stopSessionRuns: jest.Mock;
    hasSession: jest.Mock;
  };
  let clients: Client[];

  beforeEach(async () => {
    let count = 0;
    runs = {
      enqueue: jest.fn((command: EnqueueRunCommand) => {
        const runId = `aq-${++count}`;
        command.onCreated?.(runId);
        return Promise.resolve({ runId, status: 'waiting' });
      }),
      steerSession: jest.fn().mockResolvedValue(true),
      stopSessionRuns: jest
        .fn()
        .mockResolvedValue({ cancelled: 0, stopped: true }),
      hasSession: jest.fn().mockResolvedValue(false),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [AgUiController],
      providers: [
        AgUiService,
        AgUiStreamsService,
        AgUiCallbackHandlerFactory,
        { provide: RunsService, useValue: runs },
        {
          provide: TriggerConfigService,
          useValue: {
            getAgUiTrigger: (name: string) =>
              name === TRIGGER.name ? TRIGGER : undefined,
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.useLogger(false);
    app.useBodyParser('json', { limit: '10mb' });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    url = `http://127.0.0.1:${port}/ag-ui/assistant`;
    factory = moduleRef.get(AgUiCallbackHandlerFactory);
    clients = [];
  });

  afterEach(async () => {
    for (const client of clients) client.disconnect();
    await app.close();
  });

  const request = (path = '', init: RequestInit = {}, token = TRIGGER.token) =>
    fetch(`${url}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
    });

  async function open(path: string, init: RequestInit = {}): Promise<Client> {
    const abort = new AbortController();
    const response = await request(path, { ...init, signal: abort.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const client = new Client(abort).follow(response);
    clients.push(client);
    return client;
  }

  const userMessage = (id: string, content: string): Message => ({
    id,
    role: 'user',
    content,
  });

  const run = (runId: string, messages: Message[], extra: object = {}) =>
    open('', {
      method: 'POST',
      body: JSON.stringify({ threadId: 't1', runId, messages, ...extra }),
    });

  /** The worker starts agentqueue run `id`: its prompt is read first. */
  function begin(id: string): AgUiCallbackHandler {
    const handler = factory.createForRun(id, SESSION)!;
    handler.onStart();
    handler.onEvent(userText('the prompt'));
    return handler;
  }

  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(condition()).toBe(true);
  };

  it('streams text as it is written, tool calls with results, and the end', async () => {
    const client = await run('r1', [userMessage('m1', 'list files')]);
    const agent = begin('aq-1');
    agent.onEvent(delta('Look'));
    agent.onEvent(delta('ing'));
    await until(() => client.text === 'Looking');
    agent.onEvent(assistantText('Looking'));
    agent.onEvent(toolStart);
    agent.onEvent(toolEnd);
    agent.onEvent(delta('Done.'));
    agent.onEvent(assistantText('Done.'));
    agent.emitDone();
    await client.done;

    expect(client.types).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);
    expect(client.events[0]).toMatchObject({ threadId: 't1', runId: 'r1' });
    expect(client.events.at(-1)).toMatchObject({
      runId: 'r1',
      outcome: { type: 'success' },
    });
  });

  it('sends the text of a provider that does not stream', async () => {
    const client = await run('r1', [userMessage('m1', 'hi')]);
    const agent = begin('aq-1');
    agent.onEvent(assistantToolCall('bash', {}));
    agent.onEvent(assistantText('Hello.'));
    agent.emitDone();
    await client.done;
    expect(client.text).toBe('Hello.');
  });

  it('starts the run with the trigger settings, the context and the prompt', async () => {
    await run('r1', [userMessage('m1', 'hi')], {
      context: [{ description: 'The page', value: 'Kitchen' }],
    });
    expect(runs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ag-ui',
        triggerName: 'assistant',
        cwd: '/srv/assistant',
        prompt: 'hi',
        externalSessionId: SESSION,
        appendSystemPrompt: expect.stringMatching(
          /^You are assistant in t1\.[\s\S]*The page:\nKitchen$/,
        ) as string,
      }),
    );
  });

  it('sends the history only when the thread has no pi session', async () => {
    const messages: Message[] = [
      userMessage('m1', 'one'),
      { id: 'a1', role: 'assistant', content: 'first answer' },
      userMessage('m2', 'two'),
    ];
    const promptOf = (call: number) =>
      (runs.enqueue.mock.calls[call] as [EnqueueRunCommand])[0].prompt;
    await run('r1', messages);
    expect(promptOf(0)).toContain('first answer');
    runs.hasSession.mockResolvedValue(true);
    await run('r2', [...messages, userMessage('m3', 'three')]);
    expect(promptOf(1)).toBe('three');
  });

  it('continues in the new run once the agent reads a steered message', async () => {
    const first = await run('r1', [userMessage('m1', 'one')]);
    const agent = begin('aq-1');
    agent.onEvent(delta('A'));
    const second = await run('r2', [
      userMessage('m1', 'one'),
      userMessage('m2', 'two'),
    ]);
    expect(runs.steerSession).toHaveBeenCalledWith(SESSION, 'two');
    expect(runs.enqueue).toHaveBeenCalledTimes(1);
    agent.onEvent(delta('B'));
    agent.onEvent(assistantText('AB'));
    agent.onEvent(userText('two'));
    await first.done;
    agent.onEvent(delta('C'));
    agent.onEvent(assistantText('C'));
    agent.emitDone();
    await second.done;

    expect(first.text).toBe('AB');
    expect(first.events.at(-1)).toMatchObject({
      type: 'RUN_FINISHED',
      runId: 'r1',
      outcome: { type: 'cancelled' },
    });
    expect(second.text).toBe('C');
    expect(second.events.at(-1)).toMatchObject({
      runId: 'r2',
      outcome: { type: 'success' },
    });
  });

  it('ends every waiting run when steered messages are read together', async () => {
    await run('r1', [userMessage('m1', 'one')]);
    const agent = begin('aq-1');
    const second = await run('r2', [userMessage('m2', 'two')]);
    const third = await run('r3', [userMessage('m3', 'three')]);
    agent.onEvent(userText('two\n\nthree'));
    agent.onEvent(assistantText('Both.'));
    agent.emitDone();
    await Promise.all([second.done, third.done]);
    expect(second.text).toBe('');
    expect(third.text).toBe('Both.');
  });

  it('starts a new run when the working one takes no more messages', async () => {
    await run('r1', [userMessage('m1', 'one')]);
    const agent = begin('aq-1');
    runs.steerSession.mockResolvedValue(false);
    const second = await run('r2', [userMessage('m2', 'two')]);
    agent.emitDone();
    const next = begin('aq-2');
    next.onEvent(assistantText('Second.'));
    next.emitDone();
    await second.done;
    expect(second.text).toBe('Second.');
  });

  it('keeps the agent working when the client disconnects, and replays', async () => {
    const lost = await run('r1', [userMessage('m1', 'one')]);
    const agent = begin('aq-1');
    agent.onEvent(delta('Hel'));
    await until(() => lost.text === 'Hel');
    lost.disconnect();
    await lost.done;
    agent.onEvent(delta('lo'));
    expect(runs.stopSessionRuns).not.toHaveBeenCalled();

    const again = await open('/threads/t1/runs/r1');
    await until(() => again.text === 'Hello');
    agent.onEvent(delta(' there'));
    agent.onEvent(assistantText('Hello there'));
    agent.emitDone();
    await again.done;
    expect(again.text).toBe('Hello there');

    // also after it ended
    const late = await open('/threads/t1/runs/r1');
    await late.done;
    expect(late.text).toBe('Hello there');
    expect(late.types.at(-1)).toBe('RUN_FINISHED');
  });

  it('does not start a second agent when a request is sent again', async () => {
    await run('r1', [userMessage('m1', 'one')]);
    await run('r1', [userMessage('m1', 'one')]);
    expect(runs.enqueue).toHaveBeenCalledTimes(1);
  });

  it('stops the thread: the runs end cancelled and stay quiet', async () => {
    const client = await run('r1', [userMessage('m1', 'one')]);
    const agent = begin('aq-1');
    agent.onEvent(delta('Half'));
    const response = await request('/threads/t1/stop', { method: 'POST' });
    expect(await response.json()).toEqual({ cancelled: 0, stopped: true });
    expect(runs.stopSessionRuns).toHaveBeenCalledWith(SESSION);
    agent.onEvent(assistantText('Half'));
    agent.emitStopped();
    await client.done;
    expect(client.types.slice(-2)).toEqual([
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);
    expect(client.events.at(-1)).toMatchObject({
      outcome: { type: 'cancelled' },
    });
  });

  it('reports a failed run as RUN_ERROR', async () => {
    const client = await run('r1', [userMessage('m1', 'one')]);
    begin('aq-1').emitError('Agent run failed: overloaded');
    await client.done;
    expect(client.events.at(-1)).toEqual({
      type: 'RUN_ERROR',
      message: 'Agent run failed: overloaded',
    });
  });

  it('answers with an HTTP error when the run cannot be queued', async () => {
    runs.enqueue.mockRejectedValueOnce(new Error('db down'));
    const body = JSON.stringify({
      threadId: 't1',
      runId: 'r1',
      messages: [userMessage('m1', 'one')],
    });
    expect((await request('', { method: 'POST', body })).status).toBe(500);
    // nothing is left behind: the same request works once the DB is back
    const client = await run('r1', [userMessage('m1', 'one')]);
    begin('aq-1').emitDone();
    await client.done;
  });

  it('needs the token of the trigger', async () => {
    const body = JSON.stringify({ threadId: 't1', runId: 'r1', messages: [] });
    for (const [path, method] of [
      ['', 'POST'],
      ['/capabilities', 'GET'],
      ['/threads/t1/runs/r1', 'GET'],
      ['/threads/t1/stop', 'POST'],
    ] as const) {
      const init = { method, ...(method === 'POST' ? { body } : {}) };
      expect((await request(path, init, 'wrong')).status).toBe(401);
    }
    const unknown = url.replace('/assistant', '/other');
    expect((await fetch(unknown, { method: 'POST' })).status).toBe(404);
  });

  it('refuses malformed input and input without a new message', async () => {
    const post = (body: object) =>
      request('', { method: 'POST', body: JSON.stringify(body) });
    expect((await post({ threadId: 't1' })).status).toBe(400);
    expect(
      (await post({ threadId: 't1', runId: 'r1', messages: [] })).status,
    ).toBe(400);
    expect(runs.enqueue).not.toHaveBeenCalled();
  });

  it('404s when attaching to an unknown run', async () => {
    expect((await request('/threads/t1/runs/nope')).status).toBe(404);
  });

  it('takes a conversation larger than the default body limit', async () => {
    const client = await run('r1', [userMessage('m1', 'x'.repeat(500_000))]);
    expect(client).toBeDefined();
  });

  it('declares what it can do beyond the protocol', async () => {
    expect(await (await request('/capabilities')).json()).toMatchObject({
      custom: { threadControl: { steer: true, stop: true, reattach: true } },
    });
  });

  it('cuts open streams on shutdown instead of waiting for them', async () => {
    const client = await run('r1', [userMessage('m1', 'one')]);
    await until(() => client.types.length === 1);
    await app.close();
    await client.done;
    expect(client.types).toEqual(['RUN_STARTED']);
  });
});
