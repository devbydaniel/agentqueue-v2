import { Injectable, Logger } from '@nestjs/common';
import type { TaprootTrigger } from '../config/trigger-config.interface.js';

/** What a run reports to a Taproot chat (`POST /api/agent/chats/:chatId/activities`). */
export type TaprootActivity =
  /** A finished assistant message; Taproot stores it. */
  | { type: 'message'; text: string }
  /** A tool call started; Taproot shows it as the chat's status, never stores it. */
  | { type: 'action'; text: string }
  /** The run succeeded. */
  | { type: 'done' }
  /** The run failed, other than by a stop. */
  | { type: 'error'; text: string }
  /** The user stopped the chat, whether or not a run was active. */
  | { type: 'stopped' };

/** Taproot answers quickly; a hung request must not stall the run's event stream. */
const POST_TIMEOUT_MS = 10_000;
const MAX_LOGGED_BODY_CHARS = 500;

/** One chat's view of Taproot, handed to the run's callback handler. */
export interface TaprootChatClient {
  post(activity: TaprootActivity): Promise<void>;
  /**
   * Whether a stop aborted this chat's run, so its own outcome must not be
   * reported. True at most once per stop.
   */
  consumeStop(): boolean;
}

/**
 * Talks back to Taproot. Activities are fire-and-forget: a non-2xx answer or
 * a network error is logged and the activity dropped, never retried, and
 * never fails the run.
 */
@Injectable()
export class TaprootService {
  private readonly logger = new Logger(TaprootService.name);
  /** Chats whose running run was aborted by a stop and has not finished yet. */
  private readonly stoppedChats = new Set<string>();

  chatClient(trigger: TaprootTrigger, chatId: string): TaprootChatClient {
    return {
      post: (activity) => this.postActivity(trigger, chatId, activity),
      consumeStop: () => this.stoppedChats.delete(chatId),
    };
  }

  /**
   * Record that a stop aborted the chat's running run. The stop itself posts
   * `stopped`, so the run's own `error` (or `done`) is suppressed.
   */
  markStopped(chatId: string): void {
    this.stoppedChats.add(chatId);
  }

  async postActivity(
    trigger: TaprootTrigger,
    chatId: string,
    activity: TaprootActivity,
  ): Promise<void> {
    const url = `${trigger.base_url}/api/agent/chats/${encodeURIComponent(chatId)}/activities`;
    const context = { trigger: trigger.name, chatId, type: activity.type };
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(activity),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      const body = await response.text();
      if (!response.ok) {
        this.logger.warn('Taproot rejected an activity; dropping it', {
          ...context,
          status: response.status,
          body: body.slice(0, MAX_LOGGED_BODY_CHARS),
        });
      }
    } catch (error) {
      this.logger.error('Failed to post activity to Taproot; dropping it', {
        ...context,
        error: error as Error,
      });
    }
  }
}
