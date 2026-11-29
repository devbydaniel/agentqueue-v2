import {
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { TriggerConfigService } from '../config/trigger-config.service.js';
import {
  interpolateTemplate,
  type TaprootTrigger,
} from '../config/trigger-config.interface.js';
import { RunsService } from '../runs/runs.service.js';
import { TaprootService } from '../taproot/taproot.service.js';
import { ensureDirectoryExists } from '../common/utils/cwd-path.js';
import {
  TaprootWebhookParserService,
  type TaprootMessagePayload,
} from './taproot-webhook-parser.service.js';

export interface HandleTaprootWebhookParams {
  triggerName: string;
  rawBody: Buffer | undefined;
  signatureHeader: string | undefined;
  body: unknown;
}

/**
 * Handles signed webhooks from Taproot chats. One chat is one pi session: the
 * chat block id is the run's external session id, so a follow-up resumes the
 * session, and a message arriving while the chat's run works is steered into
 * it. A stop aborts the running run and always answers with `stopped`.
 *
 * Returns right after dispatch; the controller answers 200 without waiting
 * for the run.
 */
@Injectable()
export class TaprootWebhooksService {
  private readonly logger = new Logger(TaprootWebhooksService.name);

  constructor(
    private readonly triggerConfigService: TriggerConfigService,
    private readonly parserService: TaprootWebhookParserService,
    private readonly runsService: RunsService,
    private readonly taprootService: TaprootService,
  ) {}

  handleWebhook(params: HandleTaprootWebhookParams): void {
    const trigger = this.triggerConfigService.getTaprootTrigger(
      params.triggerName,
    );
    if (!trigger) {
      throw new NotFoundException(
        `Taproot trigger '${params.triggerName}' not found`,
      );
    }
    this.verifySignature(trigger, params);
    const payload = this.parserService.parsePayload(params.body);
    if (!this.parserService.hasFreshTimestamp(params.body)) {
      throw new UnauthorizedException('Missing or stale webhook timestamp');
    }
    this.logger.log('Taproot webhook received', {
      trigger: trigger.name,
      action: payload.action,
      chatId: payload.chatId,
      ...(payload.action === 'message' ? { messageId: payload.messageId } : {}),
    });

    if (payload.action === 'stop') {
      void this.stop(trigger, payload.chatId);
      return;
    }
    void this.deliverMessage(trigger, payload);
  }

  private verifySignature(
    trigger: TaprootTrigger,
    params: HandleTaprootWebhookParams,
  ): void {
    if (!params.rawBody || !params.signatureHeader) {
      throw new UnauthorizedException('Missing signature or raw body');
    }
    if (
      !this.parserService.verifySignature(
        params.rawBody,
        params.signatureHeader,
        trigger.signing_secret,
      )
    ) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }

  /**
   * Abort the chat's queued runs so they never start, then its running run,
   * and post one `stopped`. The running run is marked, so it reports neither
   * `error` nor `done` when it unwinds; queued runs never report anything.
   *
   * Queued runs go first: a run the worker claims meanwhile is tracked before
   * its pi session is created, so the abort below still reaches it.
   */
  private async stop(trigger: TaprootTrigger, chatId: string): Promise<void> {
    let cancelled = 0;
    try {
      cancelled = await this.runsService.abortWaitingSessionRuns(chatId);
    } catch (error) {
      this.logger.error('Failed to abort queued runs of a Taproot chat', {
        error: error as Error,
        chatId,
      });
    }
    const aborted = this.runsService.abortSession(chatId);
    if (aborted) this.taprootService.markStopped(chatId);
    this.logger.log('Stopped Taproot chat', { chatId, aborted, cancelled });
    await this.taprootService.postActivity(trigger, chatId, {
      type: 'stopped',
    });
  }

  /** Steer the message into the chat's running run, or start a new run. */
  private async deliverMessage(
    trigger: TaprootTrigger,
    payload: TaprootMessagePayload,
  ): Promise<void> {
    const { chatId } = payload;
    try {
      const prompt = composePrompt(payload);
      if (await this.runsService.steerSession(chatId, prompt)) {
        this.logger.log('Steered Taproot message into the running run', {
          chatId,
          messageId: payload.messageId,
        });
        return;
      }
      const cwd = ensureDirectoryExists(trigger.cwd, 'taproot trigger cwd');
      await this.runsService.enqueue({
        source: 'taproot',
        triggerName: trigger.name,
        cwd,
        prompt,
        externalSessionId: chatId,
        appendSystemPrompt: this.buildSystemPrompt(trigger, payload, cwd),
        timeoutMs: trigger.timeout_ms,
      });
    } catch (error) {
      // Taproot already got its 200 and shows the chat as working.
      this.logger.error('Failed to start a run for a Taproot message', {
        error: error as Error,
        chatId,
        messageId: payload.messageId,
      });
      await this.taprootService.postActivity(trigger, chatId, {
        type: 'error',
        text: `Could not start the assistant: ${errorMessageOf(error)}`,
      });
    }
  }

  private buildSystemPrompt(
    trigger: TaprootTrigger,
    payload: TaprootMessagePayload,
    cwd: string,
  ): string | undefined {
    if (!trigger.append_system_prompt) return undefined;
    return interpolateTemplate(trigger.append_system_prompt, {
      chatId: payload.chatId,
      pageTitle: payload.page.title,
      agentName: trigger.name,
      cwd,
    });
  }
}

/**
 * The run's prompt: on the chat's first message (the only one carrying
 * ancestors), the chat's place in the outline, then the message.
 */
export function composePrompt(payload: TaprootMessagePayload): string {
  const context = describeContext(payload);
  return context ? `${context}\n\n${payload.text}` : payload.text;
}

function describeContext(payload: TaprootMessagePayload): string | undefined {
  if (payload.ancestors === null) return undefined;
  const page = `the Taproot page "${payload.page.title}" (page id ${payload.page.id})`;
  if (payload.ancestors.length === 0) {
    return `[This chat sits at the top level of ${page}.]`;
  }
  const bullets = payload.ancestors.map(
    (text, depth) => `${'  '.repeat(depth)}- ${oneLine(text)}`,
  );
  return [
    `[This chat sits on ${page}, under these bullets, outermost first:]`,
    ...bullets,
  ].join('\n');
}

function oneLine(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' ');
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
