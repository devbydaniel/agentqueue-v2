import {
  TaprootCallbackHandler,
  TaprootCallbackHandlerFactory,
} from './taproot.callback-handler.js';
import type {
  TaprootChatClient,
  TaprootService,
} from '../../taproot/taproot.service.js';
import type { TriggerConfigService } from '../../config/trigger-config.service.js';
import {
  agentSettled,
  assistantMixed,
  assistantText,
  assistantToolCall,
  messageUpdate,
  toolExecutionStart,
  toolResult,
  userText,
} from './__tests__/pi-event.fixtures.js';

describe('TaprootCallbackHandler', () => {
  let client: { post: jest.Mock; consumeStop: jest.Mock };
  let handler: TaprootCallbackHandler;

  beforeEach(() => {
    client = {
      post: jest.fn().mockResolvedValue(undefined),
      consumeStop: jest.fn().mockReturnValue(false),
    };
    handler = new TaprootCallbackHandler(
      client as unknown as TaprootChatClient,
    );
  });

  it('is named "taproot"', () => {
    expect(handler.name).toBe('taproot');
  });

  it('posts one message per finished assistant message with text', async () => {
    await handler.onEvent(assistantText('Here is a draft.'));
    await handler.onEvent(
      assistantMixed('Let me check the page.', 'bash', { command: 'ls' }),
    );

    expect(client.post.mock.calls).toEqual([
      [{ type: 'message', text: 'Here is a draft.' }],
      [{ type: 'message', text: 'Let me check the page.' }],
    ]);
  });

  it('posts one action per tool start, as one line', async () => {
    await handler.onEvent(toolExecutionStart('bash', { command: 'ls src/' }));
    await handler.onEvent(toolExecutionStart('read', {}));

    expect(client.post.mock.calls).toEqual([
      [{ type: 'action', text: 'bash `ls src/`' }],
      [{ type: 'action', text: 'read' }],
    ]);
  });

  it('ignores tool-only messages, partials, tool results, user messages and other events', async () => {
    await handler.onEvent(assistantToolCall('bash', { command: 'ls' }));
    await handler.onEvent(messageUpdate());
    await handler.onEvent(toolResult('tc-1', 'output'));
    await handler.onEvent(userText('steered'));
    await handler.onEvent(agentSettled());

    expect(client.post).not.toHaveBeenCalled();
  });

  it('posts done on success and error on failure', async () => {
    await handler.emitDone();
    await handler.emitError('Agent run failed: overloaded');

    expect(client.post.mock.calls).toEqual([
      [{ type: 'done' }],
      [{ type: 'error', text: 'Agent run failed: overloaded' }],
    ]);
  });

  it('posts neither done nor error for a run that was stopped', async () => {
    client.consumeStop.mockReturnValue(true);

    await handler.emitError('Agent run aborted');
    await handler.emitDone();

    expect(client.post).not.toHaveBeenCalled();
  });
});

describe('TaprootCallbackHandlerFactory', () => {
  const trigger = { name: 'taproot' };
  const chatClient = jest.fn().mockReturnValue({
    post: jest.fn(),
    consumeStop: jest.fn(),
  });
  const factory = new TaprootCallbackHandlerFactory(
    {
      getTaprootTrigger: (name: string) =>
        name === 'taproot' ? trigger : undefined,
    } as unknown as TriggerConfigService,
    { chatClient } as unknown as TaprootService,
  );

  it("builds a handler bound to the trigger and the run's chat", () => {
    expect(factory.createForRun('taproot', 'chat-1')).toBeInstanceOf(
      TaprootCallbackHandler,
    );
    expect(chatClient).toHaveBeenCalledWith(trigger, 'chat-1');
  });

  it('builds nothing when the trigger is no longer configured', () => {
    expect(factory.createForRun('gone', 'chat-1')).toBeUndefined();
  });
});
