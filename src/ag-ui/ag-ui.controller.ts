import {
  type BeforeApplicationShutdown,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AgentCapabilities } from '@ag-ui/core';
import type { Response } from 'express';
import { Public } from '../auth/public.decorator.js';
import type { StopSessionRunsResult } from '../runs/runs.service.js';
import { parseRunInput } from './ag-ui-input.js';
import type { AgUiRunStream } from './ag-ui-run-stream.js';
import { AgUiService } from './ag-ui.service.js';

/** Keeps proxies and clients from closing a stream while the agent thinks. */
const KEEP_ALIVE_MS = 15_000;

/** Public to the global guard: each trigger has a token of its own. */
@Public()
@ApiTags('AG-UI')
@ApiBearerAuth()
@Controller('ag-ui/:name')
export class AgUiController implements BeforeApplicationShutdown {
  private readonly responses = new Set<Response>();

  constructor(private readonly agUiService: AgUiService) {}

  @Post()
  @ApiOperation({
    summary: 'Run the agent (AG-UI 1.0 over HTTP + SSE)',
    description:
      'Takes a RunAgentInput and answers with the event stream of the run. Closing the connection does not stop the agent.',
  })
  async run(
    @Param('name') name: string,
    @Headers('authorization') authorization: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ): Promise<void> {
    const trigger = this.agUiService.authorize(name, authorization);
    const input = parseRunInput(body);
    this.send(await this.agUiService.start(trigger, input), res);
  }

  @Get('capabilities')
  @ApiOperation({ summary: "The agent's AG-UI capabilities" })
  capabilities(
    @Param('name') name: string,
    @Headers('authorization') authorization: string | undefined,
  ): AgentCapabilities {
    const trigger = this.agUiService.authorize(name, authorization);
    return this.agUiService.capabilities(trigger);
  }

  @Get('threads/:threadId/runs/:runId')
  @ApiOperation({
    summary: 'Attach to a run again',
    description:
      'Streams the run from its start, then live. 404 if it is unknown, e.g. because agentqueue restarted.',
  })
  attach(
    @Param('name') name: string,
    @Param('threadId') threadId: string,
    @Param('runId') runId: string,
    @Headers('authorization') authorization: string | undefined,
    @Res() res: Response,
  ): void {
    const trigger = this.agUiService.authorize(name, authorization);
    this.send(this.agUiService.find(trigger, threadId, runId), res);
  }

  @Post('threads/:threadId/stop')
  @HttpCode(200)
  @ApiOperation({
    summary: "Stop the thread's runs",
    description: 'Aborts the running run and the queued ones.',
  })
  stop(
    @Param('name') name: string,
    @Param('threadId') threadId: string,
    @Headers('authorization') authorization: string | undefined,
  ): Promise<StopSessionRunsResult> {
    const trigger = this.agUiService.authorize(name, authorization);
    return this.agUiService.stop(trigger, threadId);
  }

  /**
   * Cut the open streams, or the HTTP server would wait for them to end and
   * the shutdown would never get to aborting the runs. Clients see a
   * truncated run, attach again and learn that it is gone.
   */
  beforeApplicationShutdown(): void {
    for (const res of this.responses) res.destroy();
  }

  private send(stream: AgUiRunStream, res: Response): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      // nginx buffers responses unless told not to
      'X-Accel-Buffering': 'no',
    });
    this.responses.add(res);
    const keepAlive = setInterval(
      () => res.write(': keep-alive\n\n'),
      KEEP_ALIVE_MS,
    );
    const unsubscribe = stream.subscribe({
      onEvent: (event) => res.write(`data: ${JSON.stringify(event)}\n\n`),
      onEnd: () => res.end(),
    });
    res.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
      this.responses.delete(res);
    });
  }
}
