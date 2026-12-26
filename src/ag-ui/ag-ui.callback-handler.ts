import { Injectable } from '@nestjs/common';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent' with {
  'resolution-mode': 'import',
};
import type { RunEventHandler } from '../callbacks/run-event-handler.interface.js';
import {
  extractAssistantText,
  type AgentMessage,
} from '../callbacks/pi-messages.js';
import type { AgUiRunOutput } from './ag-ui-run-output.js';
import { AgUiStreamsService } from './ag-ui-streams.service.js';

/**
 * Per-run handler that translates a run's pi events into AG-UI events: one
 * text message per assistant message, streamed as it is written, and each
 * tool call with its arguments and result.
 */
export class AgUiCallbackHandler implements RunEventHandler {
  readonly name = 'ag-ui';
  /** The run's own prompt is its first user message; later ones are steered. */
  private promptRead = false;
  /** Text of the current assistant message that was already streamed. */
  private streamed = '';

  constructor(
    private readonly output: AgUiRunOutput,
    private readonly disconnect: () => void,
  ) {}

  onStart(): void {
    this.output.started = true;
  }

  onEvent(event: AgentSessionEvent): void {
    const stream = this.output.current;
    if (event.type === 'message_update') {
      this.onUpdate(event.assistantMessageEvent);
    } else if (event.type === 'message_end') {
      this.onMessageEnd(event.message);
    } else if (event.type === 'tool_execution_start') {
      stream.toolCall(event.toolCallId, event.toolName, event.args);
    } else if (event.type === 'tool_execution_end') {
      stream.toolResult(event.toolCallId, toolResultText(event.result));
    }
  }

  emitDone(): void {
    this.output.succeed();
    this.disconnect();
  }

  emitError(message: string): void {
    this.output.fail(message);
    this.disconnect();
  }

  /** The run was stopped; the stop already ended its streams. */
  emitStopped(): void {
    this.output.cancel();
    this.disconnect();
  }

  private onUpdate(
    update: Extract<
      AgentSessionEvent,
      { type: 'message_update' }
    >['assistantMessageEvent'],
  ): void {
    // text blocks of one message are joined as in extractAssistantText()
    if (update.type === 'text_start' && this.streamed !== '') this.stream('\n');
    if (update.type === 'text_delta') this.stream(update.delta);
  }

  private stream(delta: string): void {
    this.streamed += delta;
    this.output.current.text(delta);
  }

  private onMessageEnd(message: AgentMessage): void {
    if (message.role === 'user') {
      if (this.promptRead) this.output.messageRead(userText(message));
      this.promptRead = true;
      return;
    }
    if (message.role !== 'assistant') return;
    // a provider that doesn't stream only has the finished message
    if (this.streamed === '') {
      this.output.current.text(extractAssistantText(message) ?? '');
    }
    this.output.current.endText();
    this.streamed = '';
  }
}

function userText(message: Extract<AgentMessage, { role: 'user' }>): string {
  const { content } = message;
  return typeof content === 'string' ? content : textOf(content);
}

function toolResultText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  return Array.isArray(content) ? textOf(content) : '';
}

function textOf(parts: unknown[]): string {
  return parts
    .map((part) => (part as { text?: unknown }).text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n');
}

@Injectable()
export class AgUiCallbackHandlerFactory {
  constructor(private readonly streams: AgUiStreamsService) {}

  /** Undefined for a run queued before a restart: its client is gone. */
  createForRun(
    agentRunId: string,
    sessionKey: string,
  ): AgUiCallbackHandler | undefined {
    const output = this.streams.outputOf(agentRunId);
    return (
      output &&
      new AgUiCallbackHandler(output, () =>
        this.streams.disconnect(sessionKey, agentRunId),
      )
    );
  }
}
