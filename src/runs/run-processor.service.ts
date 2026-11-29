import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  AgentSession,
  AgentSessionEvent,
} from '@earendil-works/pi-coding-agent' with { 'resolution-mode': 'import' };
import { RUN_EVENT_HANDLERS } from '../callbacks/constants.js';
import type {
  RunEventHandler,
  SessionStartInfo,
} from '../callbacks/run-event-handler.interface.js';
import {
  assistantMessageOf,
  type AssistantMessage,
} from '../callbacks/pi-messages.js';
import type { TraceContext } from '../callbacks/build-trace-context.js';
import { ActiveSessionTrackerService } from './active-session-tracker.service.js';
import { PiSessionFactory } from './pi-session.factory.js';
import { RunLifecycleService } from './run-lifecycle.service.js';
import { RunHandlerBuilder } from './run-handler-builder.service.js';
import { RunSourceNotifier } from './run-source-notifier.service.js';
import { SteerableSession } from './steerable-session.js';

export interface RunSessionParams {
  cwd: string;
  prompt: string;
  additionalHandlers?: RunEventHandler[];
  /** pi session ID to resume */
  resumeSessionId?: string;
  /** Optional external ID to track the session for later cancellation (e.g. Linear agentSessionId) */
  externalSessionId?: string;
  /** Run ID for dual-indexed tracker (enables abort-by-runId from dashboard) */
  runId?: string;
  /** System prompt snippet to append after the base system prompt */
  appendSystemPrompt?: string;
  /** Extra env vars for the session's shell commands */
  env?: Record<string, string>;
  /** AbortController for per-run timeout + cancellation */
  abortController?: AbortController;
  /** Trace-level attributes applied for the duration of the run */
  traceContext?: TraceContext;
}

export interface RunSessionResult {
  sessionId: string;
}

/** Abort reason of a run stopped on request by the user of its source. */
const STOPPED_ON_REQUEST = Symbol('stopped on request');

@Injectable()
export class RunProcessorService {
  private readonly logger = new Logger(RunProcessorService.name);

  constructor(
    private readonly piSessionFactory: PiSessionFactory,
    private readonly activeSessionTracker: ActiveSessionTrackerService,
    private readonly lifecycle: RunLifecycleService,
    private readonly handlerBuilder: RunHandlerBuilder,
    private readonly sourceNotifier: RunSourceNotifier,
    @Inject(RUN_EVENT_HANDLERS)
    private readonly globalHandlers: RunEventHandler[],
  ) {}

  /**
   * Abort a tracked session by its external session ID (e.g. Linear agentSessionId).
   * Returns true if the session was found and aborted.
   */
  abortSession(externalSessionId: string): boolean {
    return this.activeSessionTracker.abort(externalSessionId);
  }

  /**
   * Abort the session's running run because its user stopped it. The run
   * then fails without reporting an `error` to its source: the caller
   * answers the stop itself. Returns true if a running run was found.
   */
  stopSession(externalSessionId: string): boolean {
    return this.activeSessionTracker.abort(
      externalSessionId,
      STOPPED_ON_REQUEST,
    );
  }

  /**
   * Deliver a message into the run currently working on `externalSessionId`.
   * Returns false if no run is accepting input there.
   */
  steerSession(externalSessionId: string, text: string): Promise<boolean> {
    return this.activeSessionTracker.steer(externalSessionId, text);
  }

  /**
   * Abort a tracked session by its run ID.
   * Returns true if a session was found and aborted.
   */
  abortByRunId(runId: string): boolean {
    return this.activeSessionTracker.abort(runId);
  }

  /**
   * DB-aware processing: load run from DB, mark running, execute session,
   * write terminal status. Called by the queue worker.
   */
  async processRun(runId: string): Promise<void> {
    const run = await this.lifecycle.loadForProcessing(runId);
    if (!run) return;

    await this.lifecycle.markRunning(run);

    const bundle = this.handlerBuilder.buildForRun(run);
    const timeoutMs = this.lifecycle.resolveTimeoutMs(run);
    const abortController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, timeoutMs);
    const resumeSessionId = await this.lifecycle.resolveResumeSessionId(
      run.externalSessionId,
    );

    try {
      const env = await this.handlerBuilder.buildEnvForRun(run);
      const result = await this.runSession({
        cwd: run.cwd,
        prompt: run.prompt,
        resumeSessionId,
        externalSessionId: run.externalSessionId ?? undefined,
        runId,
        appendSystemPrompt: run.appendSystemPrompt ?? undefined,
        env,
        additionalHandlers: bundle.additionalHandlers,
        abortController,
        traceContext: bundle.traceContext,
      });

      await this.lifecycle.finalizeSuccess(run, result.sessionId);
      await this.sourceNotifier.notifySuccess(run, bundle);
    } catch (error) {
      await this.lifecycle.persistTerminalError(run, error, {
        isTimeout: timedOut,
        isAborted: abortController.signal.aborted && !timedOut,
        timeoutMs,
      });
      // A stopped run's source already answered the stop; an `error` on top
      // would report a deliberate stop as a failure.
      if (!isStopped(abortController.signal)) {
        await this.sourceNotifier.notifyError(run, bundle);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async runSession(
    params: RunSessionParams,
  ): Promise<RunSessionResult> {
    this.logger.log('Running session', { cwd: params.cwd });

    const abortController = params.abortController ?? new AbortController();
    // Track before the (slow) session creation, so a stop arriving meanwhile
    // reaches this run; the prompt is then skipped below.
    const trackKey = this.trackSession(params, abortController);
    let session: AgentSession;
    try {
      session = await this.createPiSession(params);
    } catch (error) {
      this.untrackSession(trackKey, params.runId);
      throw error;
    }
    const steerable = new SteerableSession(session);
    if (params.externalSessionId) {
      this.activeSessionTracker.trackSteerable(
        params.externalSessionId,
        steerable,
      );
    }
    const abortSession = () => {
      // An aborted run takes no more input: a message sent now (e.g. right
      // after a stop) must start a new run instead of vanishing with this one.
      steerable.close();
      session.abort().catch((error: unknown) => {
        this.logger.error('Failed to abort pi session', {
          error: error as Error,
        });
      });
    };
    abortController.signal.addEventListener('abort', abortSession, {
      once: true,
    });

    const handlers = [
      ...this.globalHandlers,
      ...(params.additionalHandlers ?? []),
    ];

    try {
      // pi's abort() only cancels an active turn, so an abort that landed
      // while the session was being created must stop the prompt here.
      this.throwIfAborted(abortController.signal);
      const lastAssistant = await this.consumeSession(
        session,
        steerable,
        params.prompt,
        handlers,
        params.traceContext,
        abortController.signal,
      );

      this.throwIfAborted(abortController.signal);
      // Provider failures (overload, auth, context overflow) don't throw:
      // pi ends the run with an assistant message whose stopReason is error.
      if (lastAssistant?.stopReason === 'error') {
        throw new Error(
          `Agent run failed: ${lastAssistant.errorMessage ?? 'unknown error'}`,
        );
      }

      return { sessionId: session.sessionId };
    } finally {
      steerable.close();
      if (params.externalSessionId) {
        this.activeSessionTracker.untrackSteerable(
          params.externalSessionId,
          steerable,
        );
      }
      abortController.signal.removeEventListener('abort', abortSession);
      this.untrackSession(trackKey, params.runId);
      await this.piSessionFactory.close(session);
    }
  }

  private untrackSession(
    trackKey: string | undefined,
    runId: string | undefined,
  ): void {
    if (trackKey !== undefined) {
      this.activeSessionTracker.untrack(trackKey, runId);
    }
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw new Error('Agent run aborted');
  }

  private createPiSession(params: RunSessionParams): Promise<AgentSession> {
    return this.piSessionFactory.create({
      cwd: params.cwd,
      runId: params.runId,
      additionalSystemPrompts: params.appendSystemPrompt
        ? [params.appendSystemPrompt]
        : undefined,
      resumeSessionId: params.resumeSessionId,
      env: params.env,
    });
  }

  private trackSession(
    params: RunSessionParams,
    abortController: AbortController,
  ): string | undefined {
    if (!params.externalSessionId && !params.runId) return undefined;
    const trackKey = params.externalSessionId ?? params.runId!;
    this.activeSessionTracker.track(trackKey, abortController, params.runId);
    return trackKey;
  }

  /**
   * Prompt the session and fan its events out to the handlers. Returns the
   * last completed assistant message, which carries the run's stop reason.
   */
  private async consumeSession(
    session: AgentSession,
    steerable: SteerableSession,
    prompt: string,
    handlers: RunEventHandler[],
    traceContext: TraceContext | undefined,
    signal: AbortSignal,
  ): Promise<AssistantMessage | undefined> {
    let lastAssistant: AssistantMessage | undefined;
    // pi listeners are synchronous; chain dispatches so async handlers see
    // events one at a time and in emission order.
    let dispatchChain = Promise.resolve();

    const executeSession = async (): Promise<void> => {
      const unsubscribe = session.subscribe((event) => {
        lastAssistant = assistantMessageOf(event) ?? lastAssistant;
        dispatchChain = dispatchChain.then(() =>
          this.dispatchToHandlers(handlers, event),
        );
      });
      try {
        await this.startHandlers(handlers, this.sessionStartInfo(session));
        await session.prompt(prompt);
        // Extensions can start follow-up turns after prompt() settles (e.g. a
        // subagent reporting back), and steers can land after pi's last queue
        // check; wait until pi is idle with nothing left to deliver.
        await steerable.settle(signal);
      } finally {
        unsubscribe();
        await dispatchChain;
        // Always call onComplete — handlers use this for cleanup (e.g.
        // flushing Linear activities).
        await this.completeHandlers(handlers);
      }
    };

    if (traceContext) {
      await this.handlerBuilder.wrapWithTraceContext(
        traceContext,
        executeSession,
      );
    } else {
      await executeSession();
    }
    return lastAssistant;
  }

  private sessionStartInfo(session: AgentSession): SessionStartInfo {
    const model = session.model;
    return {
      sessionId: session.sessionId,
      model: model ? `${model.provider}/${model.id}` : undefined,
      tools: session.getActiveToolNames(),
    };
  }

  private async startHandlers(
    handlers: RunEventHandler[],
    info: SessionStartInfo,
  ): Promise<void> {
    for (const handler of handlers) {
      if (!handler.onStart) continue;
      try {
        await handler.onStart(info);
      } catch (error) {
        this.logger.error(`Handler "${handler.name}" onStart failed`, {
          error: error as Error,
        });
      }
    }
  }

  /**
   * Dispatch a single pi event to all handlers sequentially.
   * Errors in one handler don't prevent others from being called.
   */
  private async dispatchToHandlers(
    handlers: RunEventHandler[],
    event: AgentSessionEvent,
  ): Promise<void> {
    for (const handler of handlers) {
      try {
        await handler.onEvent(event);
      } catch (error) {
        this.logger.error(`Handler "${handler.name}" threw`, {
          error: error as Error,
          eventType: event.type,
        });
      }
    }
  }

  /**
   * Call onComplete on all handlers that implement it.
   * Called in a finally block so it runs on both success and error paths.
   */
  private async completeHandlers(handlers: RunEventHandler[]): Promise<void> {
    for (const handler of handlers) {
      if (handler.onComplete) {
        try {
          await handler.onComplete();
        } catch (error) {
          this.logger.error(`Handler "${handler.name}" onComplete failed`, {
            error: error as Error,
          });
        }
      }
    }
  }
}

/** Whether the run was ended by `stopSession`, so the stop answered for it. */
function isStopped(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === STOPPED_ON_REQUEST;
}
