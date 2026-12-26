import {
  EventType,
  PROTOCOL_VERSION,
  type AGUIEvent,
  type RunFinishedOutcome,
} from '@ag-ui/core';
import { randomUUID } from 'node:crypto';

/** Tool results can be megabytes; clients only show them. */
const MAX_TOOL_RESULT_CHARS = 10_000;

export interface AgUiStreamListener {
  onEvent(event: AGUIEvent): void;
  /** The stream is complete; its last event was a RUN_FINISHED or RUN_ERROR. */
  onEnd(): void;
}

/**
 * One AG-UI run as its client sees it: an event stream that opens with
 * RUN_STARTED and ends with exactly one terminal event.
 *
 * The events are kept, so a client that lost its connection can attach again
 * and gets the run from its start. Adjacent text deltas are merged in the
 * kept log, which keeps it about as small as the text itself.
 *
 * Once finished, a stream ignores everything: a stop ends it while the
 * agent's last events are still arriving.
 */
export class AgUiRunStream {
  private readonly log: AGUIEvent[] = [];
  private readonly listeners = new Set<AgUiStreamListener>();
  private openMessageId: string | null = null;
  finishedAt: number | null = null;

  constructor(
    readonly threadId: string,
    readonly runId: string,
    /** Ids of the messages in the run's input: the agent has seen these. */
    readonly inputMessageIds: ReadonlySet<string>,
  ) {
    this.write({
      type: EventType.RUN_STARTED,
      threadId,
      runId,
      protocolVersion: PROTOCOL_VERSION,
    });
  }

  /**
   * Send every event so far to the listener, then each new one as it comes.
   * Returns the unsubscribe function.
   */
  subscribe(listener: AgUiStreamListener): () => void {
    for (const event of this.log) listener.onEvent(event);
    if (this.finishedAt !== null) {
      listener.onEnd();
      return () => {};
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Append to the open assistant message, opening one if there is none. */
  text(delta: string): void {
    if (this.finishedAt !== null || delta === '') return;
    if (this.openMessageId === null) {
      this.openMessageId = randomUUID();
      this.write({
        type: EventType.TEXT_MESSAGE_START,
        messageId: this.openMessageId,
        role: 'assistant',
      });
    }
    this.write({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: this.openMessageId,
      delta,
    });
  }

  endText(): void {
    if (this.openMessageId === null) return;
    const messageId = this.openMessageId;
    this.openMessageId = null;
    this.write({ type: EventType.TEXT_MESSAGE_END, messageId });
  }

  toolCall(toolCallId: string, toolCallName: string, args: unknown): void {
    this.write({ type: EventType.TOOL_CALL_START, toolCallId, toolCallName });
    this.write({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId,
      delta: JSON.stringify(args ?? {}),
    });
    this.write({ type: EventType.TOOL_CALL_END, toolCallId });
  }

  /** Marks the call as executed here, not one left for the client to run. */
  toolResult(toolCallId: string, content: string): void {
    this.write({
      type: EventType.TOOL_CALL_RESULT,
      messageId: randomUUID(),
      toolCallId,
      role: 'tool',
      content:
        content.length > MAX_TOOL_RESULT_CHARS
          ? `${content.slice(0, MAX_TOOL_RESULT_CHARS - 1)}…`
          : content,
    });
  }

  finish(outcome: RunFinishedOutcome): void {
    this.endText();
    this.end({
      type: EventType.RUN_FINISHED,
      threadId: this.threadId,
      runId: this.runId,
      outcome,
    });
  }

  fail(message: string): void {
    this.endText();
    this.end({ type: EventType.RUN_ERROR, message });
  }

  private end(event: AGUIEvent): void {
    if (this.finishedAt !== null) return;
    this.write(event);
    this.finishedAt = Date.now();
    for (const listener of this.listeners) listener.onEnd();
    this.listeners.clear();
  }

  private write(event: AGUIEvent): void {
    if (this.finishedAt !== null) return;
    const last = this.log.at(-1);
    if (
      event.type === EventType.TEXT_MESSAGE_CONTENT &&
      last?.type === EventType.TEXT_MESSAGE_CONTENT
    ) {
      // a new object: listeners may still hold the previous one
      this.log[this.log.length - 1] = {
        ...last,
        delta: last.delta + event.delta,
      };
    } else {
      this.log.push(event);
    }
    for (const listener of this.listeners) listener.onEvent(event);
  }
}
