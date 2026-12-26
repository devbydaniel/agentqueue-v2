import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { AgentCapabilities, RunAgentInput } from '@ag-ui/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import { TriggerConfigService } from '../config/trigger-config.service.js';
import {
  interpolateTemplate,
  type AgUiTrigger,
} from '../config/trigger-config.interface.js';
import {
  RunsService,
  type StopSessionRunsResult,
} from '../runs/runs.service.js';
import { AgUiRunStream } from './ag-ui-run-stream.js';
import { AgUiStreamsService } from './ag-ui-streams.service.js';
import {
  describeContext,
  promptWithHistory,
  splitMessages,
} from './ag-ui-input.js';

/**
 * Runs agents for AG-UI clients. One thread is one pi session. A message for
 * a thread whose run is working is steered into it, and the answer continues
 * in the new AG-UI run (see AgUiRunOutput).
 */
@Injectable()
export class AgUiService {
  constructor(
    private readonly triggerConfigService: TriggerConfigService,
    private readonly runsService: RunsService,
    private readonly streams: AgUiStreamsService,
  ) {}

  /** The trigger behind the endpoint, once the request proved its token. */
  authorize(name: string, authorization: string | undefined): AgUiTrigger {
    const trigger = this.triggerConfigService.getAgUiTrigger(name);
    if (!trigger) {
      throw new NotFoundException(`AG-UI trigger '${name}' not found`);
    }
    const token = /^Bearer (.+)$/i.exec(authorization ?? '')?.[1];
    if (!token || !isSameSecret(token, trigger.token)) {
      throw new UnauthorizedException('Missing or invalid token');
    }
    return trigger;
  }

  capabilities(trigger: AgUiTrigger): AgentCapabilities {
    return {
      identity: { name: trigger.name, provider: 'agentqueue' },
      transport: { streaming: true },
      tools: { supported: true, clientProvided: false },
      // what AG-UI itself has no words for; see the README
      custom: { threadControl: { steer: true, stop: true, reattach: true } },
    };
  }

  /**
   * Start the run, or return it if it exists: a client whose request got no
   * answer can send it again without starting the agent twice.
   */
  async start(
    trigger: AgUiTrigger,
    input: RunAgentInput,
  ): Promise<AgUiRunStream> {
    const sessionKey = sessionKeyOf(trigger, input.threadId);
    const existing = this.streams.find(sessionKey, input.runId);
    if (existing) return existing;

    const { history, fresh } = splitMessages(input.messages, (id) =>
      this.streams.hasSeenMessage(sessionKey, id),
    );
    if (fresh.length === 0) {
      throw new BadRequestException('messages contain no new user message');
    }
    const prompt = fresh.join('\n\n');
    const stream = new AgUiRunStream(
      input.threadId,
      input.runId,
      new Set(input.messages.map(({ id }) => id)),
    );
    this.streams.add(sessionKey, stream);
    try {
      if (!(await this.steer(sessionKey, stream, prompt))) {
        const isKnown = await this.runsService.hasSession(sessionKey);
        await this.enqueue(
          trigger,
          input,
          stream,
          isKnown ? prompt : promptWithHistory(history, prompt),
        );
      }
    } catch (error) {
      // a request with the same run id may have attached meanwhile
      stream.fail('The run could not be started');
      this.streams.remove(sessionKey, stream);
      throw error;
    }
    return stream;
  }

  find(trigger: AgUiTrigger, threadId: string, runId: string): AgUiRunStream {
    const stream = this.streams.find(sessionKeyOf(trigger, threadId), runId);
    if (!stream) {
      throw new NotFoundException(`Run '${runId}' not found`);
    }
    return stream;
  }

  /** Stop the thread's running and queued runs; their streams end cancelled. */
  async stop(
    trigger: AgUiTrigger,
    threadId: string,
  ): Promise<StopSessionRunsResult> {
    const sessionKey = sessionKeyOf(trigger, threadId);
    const result = await this.runsService.stopSessionRuns(sessionKey);
    this.streams.cancelThread(sessionKey);
    return result;
  }

  private async steer(
    sessionKey: string,
    stream: AgUiRunStream,
    prompt: string,
  ): Promise<boolean> {
    const output = this.streams.workingOutput(sessionKey);
    if (!output) return false;
    // before steering: the agent may read the message right away
    output.expect(stream, prompt);
    if (await this.runsService.steerSession(sessionKey, prompt)) return true;
    output.unexpect(stream);
    return false;
  }

  private async enqueue(
    trigger: AgUiTrigger,
    input: RunAgentInput,
    stream: AgUiRunStream,
    prompt: string,
  ): Promise<void> {
    const sessionKey = sessionKeyOf(trigger, input.threadId);
    await this.runsService.enqueue({
      source: 'ag-ui',
      triggerName: trigger.name,
      cwd: trigger.cwd,
      prompt,
      externalSessionId: sessionKey,
      appendSystemPrompt: buildSystemPrompt(trigger, input),
      timeoutMs: trigger.timeout_ms,
      // before the run is queued, so its first event finds the stream
      onCreated: (agentRunId) =>
        this.streams.connect(sessionKey, agentRunId, stream),
    });
  }
}

/**
 * Prefixed, so a client can't name a thread that resumes another trigger's or
 * another channel's session.
 */
function sessionKeyOf(trigger: AgUiTrigger, threadId: string): string {
  return `ag-ui:${trigger.name}:${threadId}`;
}

function buildSystemPrompt(
  trigger: AgUiTrigger,
  input: RunAgentInput,
): string | undefined {
  const own =
    trigger.append_system_prompt &&
    interpolateTemplate(trigger.append_system_prompt, {
      threadId: input.threadId,
      agentName: trigger.name,
      cwd: trigger.cwd,
    });
  const parts = [own, describeContext(input)].filter(Boolean);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function isSameSecret(a: string, b: string): boolean {
  // hashing first gives timingSafeEqual inputs of equal length
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}
