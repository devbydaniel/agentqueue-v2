import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BOSS } from '../queue/queue.tokens.js';
import type { Boss } from '../queue/queue.tokens.js';
import type { SendOptions } from 'pg-boss';
import { RunProcessorService } from './run-processor.service.js';
import { RunRepository } from './run.repository.js';
import type { CreateRunCommand, ListRunsFilters } from './run.repository.js';
import { RunEventRepository } from './run-event.repository.js';
import { ExternalSessionRepository } from './external-session.repository.js';
import type { RunEventPagination } from './run-event.repository.js';
import type { Run } from '../database/runs.schema.js';
import type { RunEvent } from '../database/run-events.schema.js';
import { RUNS_QUEUE_NAME } from './runs.constants.js';
import { jobExpireInSeconds } from './run-timeout.js';
import { AppConfigService } from '../config/app-config.service.js';
import { ensureDirectoryExists } from '../common/utils/cwd-path.js';

export interface EnqueueRunCommand {
  source:
    | 'manual'
    | 'cron'
    | 'linear'
    | 'github'
    | 'flow'
    | 'telegram'
    | 'slack'
    | 'matrix'
    | 'taproot'
    | 'ag-ui'
    | 'spawned';
  triggerName?: string;
  parentRunId?: string;
  cwd: string;
  prompt: string;
  externalSessionId?: string;
  appendSystemPrompt?: string;
  timeoutMs?: number;
  /** Called with the new run's id before it is queued, so before it can start. */
  onCreated?: (runId: string) => void;
}

export interface StopSessionRunsResult {
  /** Queued runs aborted before they started. */
  cancelled: number;
  /** Whether a running run was stopped. */
  stopped: boolean;
}

export interface EnqueueRunResult {
  runId: string;
  status: 'waiting';
}

const TERMINAL_STATUSES = new Set([
  'succeeded',
  'errored',
  'aborted',
  'timed_out',
  'interrupted',
]);

@Injectable()
export class RunsService {
  private readonly logger = new Logger(RunsService.name);

  constructor(
    private readonly runProcessorService: RunProcessorService,
    private readonly runRepository: RunRepository,
    private readonly runEventRepository: RunEventRepository,
    @Inject(BOSS) private readonly boss: Boss,
    private readonly appConfigService: AppConfigService,
    private readonly externalSessionRepository: ExternalSessionRepository,
  ) {}

  /**
   * Stop the session's running run on its user's request. Unlike other
   * aborts (`abortRun`, a timeout, shutdown), the run reports no `error` to
   * its source: the caller answers the stop. Returns true if a running run
   * was stopped.
   */
  stopSession(externalSessionId: string): boolean {
    return this.runProcessorService.stopSession(externalSessionId);
  }

  /**
   * Stop all of the session's work on its user's request: abort its queued
   * runs so they never start, then stop its running run (see `stopSession`).
   * None of them reports to the source; the caller answers the stop.
   *
   * Queued runs go first: a run the worker claims meanwhile is tracked before
   * its pi session is created, so the stop below still reaches it. A failure
   * to abort the queued runs is logged and the running run is still stopped.
   */
  async stopSessionRuns(
    externalSessionId: string,
  ): Promise<StopSessionRunsResult> {
    let cancelled = 0;
    try {
      cancelled = await this.abortWaitingSessionRuns(externalSessionId);
    } catch (error) {
      this.logger.error('Failed to abort queued runs of a stopped session', {
        error: error as Error,
        externalSessionId,
      });
    }
    const stopped = this.stopSession(externalSessionId);
    this.logger.log('Stopped session runs', {
      externalSessionId,
      cancelled,
      stopped,
    });
    return { cancelled, stopped };
  }

  /**
   * Deliver a message into the run currently working on `externalSessionId`,
   * after its current tool calls. Returns false if no run is accepting input
   * there — enqueue a new run instead.
   */
  steerSession(externalSessionId: string, text: string): Promise<boolean> {
    return this.runProcessorService.steerSession(externalSessionId, text);
  }

  /**
   * Abort the session's runs that are still queued, so they never start: the
   * rows are marked aborted (a worker skips non-waiting runs) and their
   * queue jobs cancelled. Returns how many runs were aborted.
   */
  async abortWaitingSessionRuns(externalSessionId: string): Promise<number> {
    const runs =
      await this.runRepository.abortWaitingByExternalSessionId(
        externalSessionId,
      );
    const jobIds = runs
      .map((run) => run.queueJobId)
      .filter((id): id is string => id !== null);
    if (jobIds.length > 0) {
      try {
        await this.boss.cancel(RUNS_QUEUE_NAME, jobIds);
      } catch (error) {
        // The runs are already aborted, so their jobs no-op if they still run.
        this.logger.warn('Failed to cancel queue jobs of aborted runs', {
          error: error as Error,
          externalSessionId,
          jobIds,
        });
      }
    }
    if (runs.length > 0) {
      this.logger.log('Aborted queued runs of session', {
        externalSessionId,
        runIds: runs.map((run) => run.id),
      });
    }
    return runs.length;
  }

  /** Whether the session has a run that is still queued or working. */
  hasUnfinishedSessionRuns(externalSessionId: string): Promise<boolean> {
    return this.runRepository.hasUnfinishedByExternalSessionId(
      externalSessionId,
    );
  }

  /**
   * Whether the next run of the session continues a pi session, or will once
   * the one queued or working now has ended.
   */
  async hasSession(externalSessionId: string): Promise<boolean> {
    return (
      (await this.externalSessionRepository.findSessionId(
        externalSessionId,
      )) !== null || this.hasUnfinishedSessionRuns(externalSessionId)
    );
  }

  async findTriggerNameByExternalSessionId(
    externalSessionId: string,
  ): Promise<string | null> {
    return this.runRepository.findTriggerNameByExternalSessionId(
      externalSessionId,
    );
  }

  async enqueue(command: EnqueueRunCommand): Promise<EnqueueRunResult> {
    this.logger.log('Enqueueing run', {
      cwd: command.cwd,
      source: command.source,
    });

    const cwd = ensureDirectoryExists(command.cwd);

    const createCommand: CreateRunCommand = {
      source: command.source,
      triggerName: command.triggerName,
      parentRunId: command.parentRunId,
      cwd,
      prompt: command.prompt,
      externalSessionId: command.externalSessionId,
      appendSystemPrompt: command.appendSystemPrompt,
      timeoutMs: command.timeoutMs,
    };

    const run = await this.runRepository.create(createCommand);
    command.onCreated?.(run.id);

    let jobId: string | null;
    try {
      jobId = await this.boss.send(
        RUNS_QUEUE_NAME,
        { runId: run.id },
        this.buildJobOptions(command),
      );
    } catch (error) {
      run.status = 'errored';
      run.errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      run.completedAt = new Date();
      await this.runRepository.save(run);
      throw error;
    }

    if (jobId) {
      await this.runRepository.markWaitingQueueJob(run.id, jobId);
    }

    this.logger.log('Run enqueued', {
      runId: run.id,
      queueJobId: jobId,
    });

    return { runId: run.id, status: 'waiting' };
  }

  /**
   * The job expires only after the run's own timeout (see run-timeout.ts), so
   * pg-boss never fails a long run while it is still working.
   *
   * Runs sharing an external session resume the same SDK session, so they are
   * grouped and the worker runs at most one per group at a time — otherwise a
   * follow-up message sent mid-run forks the conversation.
   */
  private buildJobOptions(command: EnqueueRunCommand): SendOptions {
    const expireInSeconds = jobExpireInSeconds(
      command.timeoutMs ?? this.appConfigService.runTimeoutMs,
    );
    return command.externalSessionId
      ? { expireInSeconds, group: { id: command.externalSessionId } }
      : { expireInSeconds };
  }

  async getRun(id: string): Promise<Run> {
    const run = await this.runRepository.findById(id);
    if (!run) {
      throw new NotFoundException(`Run "${id}" not found`);
    }
    return run;
  }

  async listRuns(filters: ListRunsFilters): Promise<Run[]> {
    return this.runRepository.findMany(filters);
  }

  async listRunEvents(
    runId: string,
    pagination?: RunEventPagination,
  ): Promise<RunEvent[]> {
    // Verify the run exists first
    const run = await this.runRepository.findById(runId);
    if (!run) {
      throw new NotFoundException(`Run "${runId}" not found`);
    }
    return this.runEventRepository.findByRunId(runId, pagination);
  }

  async abortRun(runId: string): Promise<{ aborted: boolean }> {
    const run = await this.runRepository.findById(runId);
    if (!run) {
      throw new NotFoundException(`Run "${runId}" not found`);
    }

    if (TERMINAL_STATUSES.has(run.status)) {
      throw new ConflictException(
        `Run "${runId}" is already in terminal status "${run.status}"`,
      );
    }

    if (run.status === 'running') {
      const aborted = this.runProcessorService.abortByRunId(runId);
      if (aborted) {
        run.status = 'aborted';
        run.completedAt = new Date();
        await this.runRepository.save(run);
      }
      return { aborted };
    }

    if (run.status === 'waiting') {
      // Cancel the pg-boss job if it exists
      if (run.queueJobId) {
        await this.boss.cancel(RUNS_QUEUE_NAME, run.queueJobId);
      }
      run.status = 'aborted';
      run.completedAt = new Date();
      await this.runRepository.save(run);
      return { aborted: true };
    }

    return { aborted: false };
  }
}
