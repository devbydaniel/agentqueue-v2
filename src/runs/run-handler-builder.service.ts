import { Injectable } from '@nestjs/common';
import type { RunEventHandler } from '../callbacks/run-event-handler.interface.js';
import type {
  TraceContext,
  TraceableRun,
} from '../callbacks/build-trace-context.js';
import { AssistantMessageCallbackHandler } from '../callbacks/handlers/assistant-message.callback-handler.js';
import {
  LinearCallbackHandler,
  LinearCallbackHandlerFactory,
} from '../callbacks/handlers/linear.callback-handler.js';
import {
  TaprootCallbackHandler,
  TaprootCallbackHandlerFactory,
} from '../callbacks/handlers/taproot.callback-handler.js';
import {
  SlackStreamingCallbackHandler,
  SlackStreamingCallbackHandlerFactory,
} from '../slack/slack-streaming.callback-handler.js';
import {
  MatrixStreamingCallbackHandler,
  MatrixStreamingCallbackHandlerFactory,
} from '../matrix/matrix-streaming.callback-handler.js';
import {
  MatrixCallCallbackHandler,
  MatrixCallCallbackHandlerFactory,
} from '../matrix/matrix-call.callback-handler.js';
import {
  AgUiCallbackHandler,
  AgUiCallbackHandlerFactory,
} from '../ag-ui/ag-ui.callback-handler.js';
import { TracingEnrichmentHandlerFactory } from '../callbacks/handlers/tracing-enrichment.callback-handler.js';
import { RunEventCallbackHandler } from '../callbacks/handlers/run-event.callback-handler.js';
import { RunEventRepository } from './run-event.repository.js';

interface SourceHandlers {
  linearHandler: LinearCallbackHandler | undefined;
  assistantMessageHandler: AssistantMessageCallbackHandler | undefined;
  slackStreamingHandler: SlackStreamingCallbackHandler | undefined;
  matrixStreamingHandler: MatrixStreamingCallbackHandler | undefined;
  /** Speaks the reply into the session's live call, if one is in progress. */
  matrixCallHandler: MatrixCallCallbackHandler | undefined;
  taprootHandler: TaprootCallbackHandler | undefined;
  agUiHandler: AgUiCallbackHandler | undefined;
}

export interface RunHandlerBundle extends SourceHandlers {
  additionalHandlers: RunEventHandler[];
  traceContext: TraceContext;
}

type BuildableRun = TraceableRun & {
  id: string;
  source: string;
  externalSessionId: string | null;
  triggerName: string | null;
};

@Injectable()
export class RunHandlerBuilder {
  // eslint-disable-next-line max-params -- injected by NestJS, one factory per channel
  constructor(
    private readonly linearFactory: LinearCallbackHandlerFactory,
    private readonly slackStreamingFactory: SlackStreamingCallbackHandlerFactory,
    private readonly matrixStreamingFactory: MatrixStreamingCallbackHandlerFactory,
    private readonly matrixCallFactory: MatrixCallCallbackHandlerFactory,
    private readonly taprootFactory: TaprootCallbackHandlerFactory,
    private readonly agUiFactory: AgUiCallbackHandlerFactory,
    private readonly tracingFactory: TracingEnrichmentHandlerFactory,
    private readonly runEventRepository: RunEventRepository,
  ) {}

  buildForRun(run: BuildableRun): RunHandlerBundle {
    const sourceHandlers = this.buildSourceHandlers(run);
    const { handler: tracingHandler, traceContext } =
      this.tracingFactory.createForRun(run);
    const additionalHandlers: RunEventHandler[] = [
      ...Object.values(sourceHandlers).filter(
        (h): h is RunEventHandler => h !== undefined,
      ),
      tracingHandler,
      new RunEventCallbackHandler(run.id, this.runEventRepository),
    ];

    return { additionalHandlers, ...sourceHandlers, traceContext };
  }

  /** Handlers that deliver a run's output back to the channel it came from. */
  private buildSourceHandlers(run: BuildableRun): SourceHandlers {
    const handlers: SourceHandlers = {
      linearHandler: undefined,
      assistantMessageHandler: undefined,
      slackStreamingHandler: undefined,
      matrixStreamingHandler: undefined,
      matrixCallHandler: undefined,
      taprootHandler: undefined,
      agUiHandler: undefined,
    };
    const { externalSessionId, triggerName } = run;
    if (!externalSessionId || !triggerName) return handlers;

    switch (run.source) {
      case 'linear':
        handlers.linearHandler = this.linearFactory.createForRun(
          triggerName,
          externalSessionId,
        );
        break;
      case 'telegram':
        handlers.assistantMessageHandler =
          new AssistantMessageCallbackHandler();
        break;
      case 'slack':
        handlers.slackStreamingHandler =
          this.slackStreamingFactory.createForRun(
            triggerName,
            externalSessionId,
          );
        break;
      case 'matrix':
        handlers.matrixStreamingHandler =
          this.matrixStreamingFactory.createForRun(
            triggerName,
            externalSessionId,
          );
        handlers.matrixCallHandler =
          this.matrixCallFactory.createForRun(externalSessionId);
        break;
      case 'taproot':
        handlers.taprootHandler = this.taprootFactory.createForRun(
          triggerName,
          externalSessionId,
        );
        break;
      case 'ag-ui':
        handlers.agUiHandler = this.agUiFactory.createForRun(
          run.id,
          externalSessionId,
        );
        break;
    }
    return handlers;
  }

  /** Extra env for the run's shell, specific to the channel it came from. */
  async buildEnvForRun(run: BuildableRun): Promise<Record<string, string>> {
    if (run.source !== 'linear' || !run.triggerName) return {};
    return this.linearFactory.envForRun(run.triggerName);
  }

  wrapWithTraceContext<T>(
    traceContext: TraceContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.tracingFactory.wrapWithContext(traceContext, fn);
  }
}
