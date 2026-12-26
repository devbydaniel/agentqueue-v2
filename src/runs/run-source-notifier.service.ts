import { Injectable, Logger } from '@nestjs/common';
import type { Run } from '../database/runs.schema.js';
import type { AssistantMessageCallbackHandler } from '../callbacks/handlers/assistant-message.callback-handler.js';
import type { LinearCallbackHandler } from '../callbacks/handlers/linear.callback-handler.js';
import type { SlackStreamingCallbackHandler } from '../slack/slack-streaming.callback-handler.js';
import type { MatrixStreamingCallbackHandler } from '../matrix/matrix-streaming.callback-handler.js';
import type { TaprootCallbackHandler } from '../callbacks/handlers/taproot.callback-handler.js';
import type { AgUiCallbackHandler } from '../ag-ui/ag-ui.callback-handler.js';
import { TelegramService } from '../telegram/telegram.service.js';

export interface SuccessNotificationContext {
  linearHandler: LinearCallbackHandler | undefined;
  assistantMessageHandler: AssistantMessageCallbackHandler | undefined;
  slackStreamingHandler: SlackStreamingCallbackHandler | undefined;
  matrixStreamingHandler: MatrixStreamingCallbackHandler | undefined;
  taprootHandler: TaprootCallbackHandler | undefined;
  agUiHandler: AgUiCallbackHandler | undefined;
}

export interface ErrorNotificationContext {
  linearHandler: LinearCallbackHandler | undefined;
  slackStreamingHandler: SlackStreamingCallbackHandler | undefined;
  matrixStreamingHandler: MatrixStreamingCallbackHandler | undefined;
  taprootHandler: TaprootCallbackHandler | undefined;
  agUiHandler: AgUiCallbackHandler | undefined;
}

@Injectable()
export class RunSourceNotifier {
  private readonly logger = new Logger(RunSourceNotifier.name);

  constructor(private readonly telegramService: TelegramService) {}

  async notifySuccess(
    run: Run,
    ctx: SuccessNotificationContext,
  ): Promise<void> {
    const {
      linearHandler,
      assistantMessageHandler,
      slackStreamingHandler,
      matrixStreamingHandler,
      taprootHandler,
    } = ctx;

    if (linearHandler) {
      await this.emitSafe('Failed to emit success response to Linear', () =>
        linearHandler.emitResponse(
          linearHandler.getLastAssistantMessage() ?? 'Completed.',
        ),
      );
    }

    if (run.source === 'telegram' && run.externalSessionId && run.triggerName) {
      await this.emitSafe('Failed to emit Telegram reply', () =>
        this.telegramService.emitRunResponse(
          run.triggerName!,
          run.externalSessionId!,
          assistantMessageHandler?.getLastAssistantMessage() ?? 'Completed.',
        ),
      );
    }

    if (slackStreamingHandler) {
      await this.emitSafe('Failed to emit Slack reply', () =>
        slackStreamingHandler.finalize(),
      );
    }

    if (matrixStreamingHandler) {
      await this.emitSafe('Failed to emit Matrix reply', () =>
        matrixStreamingHandler.finalize(),
      );
    }

    if (taprootHandler) {
      await this.emitSafe('Failed to emit completion to Taproot', () =>
        taprootHandler.emitDone(),
      );
    }

    ctx.agUiHandler?.emitDone();
  }

  async notifyError(run: Run, ctx: ErrorNotificationContext): Promise<void> {
    const {
      linearHandler,
      slackStreamingHandler,
      matrixStreamingHandler,
      taprootHandler,
    } = ctx;

    if (linearHandler) {
      await this.emitSafe('Failed to emit error to Linear', () =>
        linearHandler.emitError(run.errorMessage!),
      );
    }

    if (run.source === 'telegram' && run.externalSessionId && run.triggerName) {
      await this.emitSafe('Failed to emit Telegram reply', () =>
        this.telegramService.emitRunError(
          run.triggerName!,
          run.externalSessionId!,
          run.errorMessage!,
        ),
      );
    }

    if (slackStreamingHandler) {
      await this.emitSafe('Failed to emit Slack reply', () =>
        slackStreamingHandler.emitError(run.errorMessage!),
      );
    }

    if (matrixStreamingHandler) {
      await this.emitSafe('Failed to emit Matrix reply', () =>
        matrixStreamingHandler.emitError(run.errorMessage!),
      );
    }

    if (taprootHandler) {
      await this.emitSafe('Failed to emit error to Taproot', () =>
        taprootHandler.emitError(run.errorMessage ?? 'The run failed.'),
      );
    }

    ctx.agUiHandler?.emitError(run.errorMessage ?? 'The run failed.');
  }

  /**
   * The run was stopped by the user of its source, which answered the stop
   * itself. Only AG-UI hears about it: its client waits for the run to end.
   */
  notifyStopped(ctx: Pick<ErrorNotificationContext, 'agUiHandler'>): void {
    ctx.agUiHandler?.emitStopped();
  }

  private async emitSafe(
    label: string,
    action: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.logger.error(label, { error: error as Error });
    }
  }
}
