import { Injectable, Logger } from '@nestjs/common';
import type { SteerableSession } from './steerable-session.js';

/**
 * Tracks in-flight AbortControllers by external key (e.g. Linear
 * `agentSessionId` or `runId`) so running sessions can be cancelled on demand.
 *
 * Supports dual-indexing: a single controller can be tracked under both a
 * `runId` and an `externalSessionId`. Both keys point at the same reference.
 *
 * This is intentionally an in-memory service (not a repository): an
 * AbortController is bound to the running process and cannot be persisted.
 */
@Injectable()
export class ActiveSessionTrackerService {
  private readonly logger = new Logger(ActiveSessionTrackerService.name);
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly steerableSessions = new Map<string, SteerableSession>();

  /** Make a running session reachable for steering by its external session ID. */
  trackSteerable(externalSessionId: string, session: SteerableSession): void {
    this.steerableSessions.set(externalSessionId, session);
  }

  /** Forget a steerable session, unless a newer one took its key meanwhile. */
  untrackSteerable(externalSessionId: string, session: SteerableSession): void {
    if (this.steerableSessions.get(externalSessionId) === session) {
      this.steerableSessions.delete(externalSessionId);
    }
  }

  /**
   * Deliver `text` to the session running under `externalSessionId`.
   * Returns false when no session is running there or it no longer accepts
   * input; the caller should then start a new run.
   */
  async steer(externalSessionId: string, text: string): Promise<boolean> {
    const session = this.steerableSessions.get(externalSessionId);
    if (!session) return false;
    const steered = await session.steer(text);
    if (steered) this.logger.log(`Steered session: ${externalSessionId}`);
    return steered;
  }

  /**
   * Track an AbortController under one or more keys.
   * Pass `runId` to enable abort-by-runId from the dashboard.
   * Pass `externalSessionId` to enable abort-by-externalSessionId from webhook stop signals.
   */
  track(
    externalSessionId: string,
    controller: AbortController,
    runId?: string,
  ): void {
    this.activeControllers.set(externalSessionId, controller);
    if (runId) {
      this.activeControllers.set(runId, controller);
    }
  }

  /**
   * Remove a controller from all tracked keys.
   * Pass `runId` to also remove the runId-indexed entry.
   */
  untrack(externalSessionId: string, runId?: string): void {
    this.activeControllers.delete(externalSessionId);
    if (runId) {
      this.activeControllers.delete(runId);
    }
  }

  /**
   * Abort an in-flight session by any tracked key (runId or externalSessionId).
   * Returns true if a controller was found and aborted, false otherwise.
   * `reason` becomes the signal's `reason`, so the run can tell why it ended.
   */
  abort(key: string, reason?: unknown): boolean {
    const controller = this.activeControllers.get(key);
    if (!controller) {
      this.logger.warn(`No active session found for key: ${key}`);
      return false;
    }
    this.logger.log(`Aborting session: ${key}`);
    controller.abort(reason);
    return true;
  }

  /**
   * Abort all currently tracked sessions. Used during graceful shutdown.
   * Deduplicates controllers that are tracked under multiple keys.
   */
  abortAll(): number {
    const uniqueControllers = new Set(this.activeControllers.values());
    this.logger.log(`Aborting all ${uniqueControllers.size} active session(s)`);
    for (const controller of uniqueControllers) {
      try {
        controller.abort();
      } catch (error) {
        this.logger.error('Failed to abort session during shutdown', {
          error: error as Error,
        });
      }
    }
    this.activeControllers.clear();
    return uniqueControllers.size;
  }
}
