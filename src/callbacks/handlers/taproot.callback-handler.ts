import { Injectable } from '@nestjs/common';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent' with {
  'resolution-mode': 'import',
};
import type { RunEventHandler } from '../run-event-handler.interface.js';
import { assistantMessageOf, extractAssistantText } from '../pi-messages.js';
import { TriggerConfigService } from '../../config/trigger-config.service.js';
import {
  TaprootService,
  type TaprootChatClient,
} from '../../taproot/taproot.service.js';
import { describeToolCall } from '../../matrix/matrix-tool-status.js';

/**
 * Per-run handler that posts a Taproot-triggered run's activities back to its
 * chat: every finished assistant message with text, a status line per tool
 * call, and the run's outcome.
 *
 * Posts are awaited one at a time (the run processor dispatches events in
 * order), so they reach Taproot in the order they happened, and the outcome
 * is posted only after every message.
 */
export class TaprootCallbackHandler implements RunEventHandler {
  readonly name = 'taproot';

  constructor(private readonly client: TaprootChatClient) {}

  async onEvent(event: AgentSessionEvent): Promise<void> {
    if (event.type === 'tool_execution_start') {
      await this.client.post({
        type: 'action',
        text: describeToolCall(event.toolName, event.args),
      });
      return;
    }
    const message = assistantMessageOf(event);
    const text = message && extractAssistantText(message);
    if (!text) return;
    await this.client.post({ type: 'message', text });
  }

  /** The run succeeded. Skipped after a stop, which already posted `stopped`. */
  async emitDone(): Promise<void> {
    if (this.client.consumeStop()) return;
    await this.client.post({ type: 'done' });
  }

  /** The run failed. Skipped after a stop, which already posted `stopped`. */
  async emitError(errorMessage: string): Promise<void> {
    if (this.client.consumeStop()) return;
    await this.client.post({ type: 'error', text: errorMessage });
  }
}

@Injectable()
export class TaprootCallbackHandlerFactory {
  constructor(
    private readonly triggerConfigService: TriggerConfigService,
    private readonly taprootService: TaprootService,
  ) {}

  createForRun(
    triggerName: string,
    chatId: string,
  ): TaprootCallbackHandler | undefined {
    const trigger = this.triggerConfigService.getTaprootTrigger(triggerName);
    if (!trigger) return undefined;
    return new TaprootCallbackHandler(
      this.taprootService.chatClient(trigger, chatId),
    );
  }
}
