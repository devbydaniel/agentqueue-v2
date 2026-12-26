import { Injectable } from '@nestjs/common';
import { AgUiRunOutput } from './ag-ui-run-output.js';
import type { AgUiRunStream } from './ag-ui-run-stream.js';

/** How long a finished run can still be fetched by a client that lost it. */
export const FINISHED_STREAM_TTL_MS = 24 * 60 * 60 * 1000;

interface ThreadStreams {
  streams: AgUiRunStream[];
  /** Unfinished runs, oldest first. */
  outputs: AgUiRunOutput[];
}

/**
 * The AG-UI runs of this process, by session key (one per trigger and
 * thread). In memory on purpose: a restart ends the agentqueue runs too, and
 * a client asking for one then learns that it is gone.
 */
@Injectable()
export class AgUiStreamsService {
  private readonly threads = new Map<string, ThreadStreams>();
  /** by agentqueue run id */
  private readonly outputs = new Map<string, AgUiRunOutput>();

  find(sessionKey: string, runId: string): AgUiRunStream | undefined {
    return this.threads
      .get(sessionKey)
      ?.streams.find((stream) => stream.runId === runId);
  }

  add(sessionKey: string, stream: AgUiRunStream): void {
    this.dropExpired();
    const thread = this.threads.get(sessionKey);
    if (thread) thread.streams.push(stream);
    else this.threads.set(sessionKey, { streams: [stream], outputs: [] });
  }

  remove(sessionKey: string, stream: AgUiRunStream): void {
    const thread = this.threads.get(sessionKey);
    if (!thread) return;
    thread.streams = thread.streams.filter((other) => other !== stream);
    if (thread.streams.length === 0) this.threads.delete(sessionKey);
  }

  /** Whether an earlier run on the thread already got this message. */
  hasSeenMessage(sessionKey: string, messageId: string): boolean {
    return (
      this.threads
        .get(sessionKey)
        ?.streams.some((stream) => stream.inputMessageIds.has(messageId)) ??
      false
    );
  }

  /** Connect an agentqueue run to the stream it answers in. */
  connect(sessionKey: string, agentRunId: string, stream: AgUiRunStream): void {
    const output = new AgUiRunOutput(stream);
    this.outputs.set(agentRunId, output);
    this.threads.get(sessionKey)?.outputs.push(output);
  }

  outputOf(agentRunId: string): AgUiRunOutput | undefined {
    return this.outputs.get(agentRunId);
  }

  /** The output of the run working on the thread right now. */
  workingOutput(sessionKey: string): AgUiRunOutput | undefined {
    return this.threads
      .get(sessionKey)
      ?.outputs.find((output) => output.started && !output.finished);
  }

  /** The agentqueue run ended and reported its outcome to the output. */
  disconnect(sessionKey: string, agentRunId: string): void {
    const output = this.outputs.get(agentRunId);
    this.outputs.delete(agentRunId);
    const thread = this.threads.get(sessionKey);
    if (thread) {
      thread.outputs = thread.outputs.filter((other) => other !== output);
    }
  }

  /**
   * End everything on the thread as cancelled. Forgets the runs too: one that
   * was still queued never starts, so nothing else would.
   */
  cancelThread(sessionKey: string): void {
    const thread = this.threads.get(sessionKey);
    if (!thread) return;
    for (const output of thread.outputs) output.cancel();
    for (const [agentRunId, output] of this.outputs) {
      if (output.finished) this.outputs.delete(agentRunId);
    }
    thread.outputs = [];
  }

  private dropExpired(now = Date.now()): void {
    for (const [key, thread] of this.threads) {
      thread.streams = thread.streams.filter(
        ({ finishedAt }) =>
          finishedAt === null || now - finishedAt < FINISHED_STREAM_TTL_MS,
      );
      if (thread.streams.length === 0) this.threads.delete(key);
    }
  }
}
