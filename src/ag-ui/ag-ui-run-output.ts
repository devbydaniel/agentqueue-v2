import type { AgUiRunStream } from './ag-ui-run-stream.js';

interface PendingStream {
  stream: AgUiRunStream;
  prompt: string;
}

/**
 * Where one agentqueue run writes to. Usually that is a single AG-UI run, but
 * a message steered into the working run arrives as a new AG-UI run: from the
 * moment the agent reads it, the answer continues there.
 */
export class AgUiRunOutput {
  private pending: PendingStream[] = [];
  /** The agentqueue run has begun; before that it can't be steered. */
  started = false;
  finished = false;

  constructor(private stream: AgUiRunStream) {}

  get current(): AgUiRunStream {
    return this.stream;
  }

  /** Continue in `stream` once the agent reads `prompt`. */
  expect(stream: AgUiRunStream, prompt: string): void {
    this.pending.push({ stream, prompt });
  }

  /** The prompt couldn't be steered in after all. */
  unexpect(stream: AgUiRunStream): void {
    this.pending = this.pending.filter((entry) => entry.stream !== stream);
  }

  /**
   * The agent read a message in mid-run. Prompts that were queued together
   * can arrive as one message, so every one it contains is taken over; at
   * least one is, in case the text was changed on the way.
   */
  messageRead(text: string): void {
    this.takeOver();
    while (this.pending[0] && text.includes(this.pending[0].prompt)) {
      this.takeOver();
    }
  }

  succeed(): void {
    this.close((stream) => stream.finish({ type: 'success' }));
  }

  fail(message: string): void {
    this.close((stream) => stream.fail(message));
  }

  cancel(): void {
    this.close((stream) => stream.finish({ type: 'cancelled' }));
  }

  private takeOver(): void {
    const next = this.pending.shift();
    if (!next) return;
    // AG-UI has no outcome for "continues in another run". It did stop before
    // it was complete, and must not be reported as a success.
    this.stream.finish({ type: 'cancelled' });
    this.stream = next.stream;
  }

  private close(end: (stream: AgUiRunStream) => void): void {
    if (this.finished) return;
    this.finished = true;
    while (this.pending.length > 0) this.takeOver();
    end(this.stream);
  }
}
