import { Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/public.decorator.js';
import { LinearWebhooksService } from './linear-webhooks.service.js';
import { GithubWebhooksService } from './github-webhooks.service.js';
import { TaprootWebhooksService } from './taproot-webhooks.service.js';

interface RawBodyRequest {
  rawBody?: Buffer;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

@Public()
@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly linearWebhooksService: LinearWebhooksService,
    private readonly githubWebhooksService: GithubWebhooksService,
    private readonly taprootWebhooksService: TaprootWebhooksService,
  ) {}

  @Get('linear/:agentName')
  @HttpCode(200)
  @ApiOperation({ summary: 'Webhook URL verification' })
  @ApiResponse({ status: 200, description: 'URL is valid' })
  verifyLinearWebhook(): { ok: boolean } {
    return { ok: true };
  }

  @Post('linear/:agentName')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Receive Linear Agent Interaction webhooks',
    description:
      'Verifies the webhook signature, parses the payload, and fires an agent run in the background. Returns 200 immediately.',
  })
  @ApiResponse({ status: 200, description: 'Webhook accepted' })
  @ApiResponse({ status: 400, description: 'Malformed payload' })
  @ApiResponse({
    status: 401,
    description: 'Invalid signature or stale timestamp',
  })
  @ApiResponse({
    status: 404,
    description: 'Linear not configured or agent not found',
  })
  handleLinearWebhook(
    @Param('agentName') agentName: string,
    @Req() req: RawBodyRequest,
  ): { accepted: boolean } {
    this.linearWebhooksService.handleWebhook({
      agentName,
      rawBody: req.rawBody,
      signatureHeader: req.headers['linear-signature'] as string | undefined,
      timestampHeader: req.headers['linear-timestamp'] as string | undefined,
      body: req.body as Record<string, unknown>,
    });
    return { accepted: true };
  }

  @Post('taproot/:name')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Receive Taproot chat webhooks',
    description:
      "Verifies the Taproot-Signature HMAC and the webhookTimestamp, then steers the message into the chat's running run, enqueues a new run, or stops the chat. Returns 200 right after dispatch.",
  })
  @ApiResponse({ status: 200, description: 'Webhook accepted' })
  @ApiResponse({ status: 400, description: 'Malformed payload' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid signature, or stale timestamp',
  })
  @ApiResponse({ status: 404, description: 'Taproot trigger not found' })
  handleTaprootWebhook(
    @Param('name') name: string,
    @Req() req: RawBodyRequest,
  ): { ok: boolean } {
    this.taprootWebhooksService.handleWebhook({
      triggerName: name,
      rawBody: req.rawBody,
      signatureHeader: req.headers['taproot-signature'] as string | undefined,
      body: req.body,
    });
    return { ok: true };
  }

  @Post('github')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Receive GitHub webhooks',
    description:
      'Verifies the webhook signature, matches against configured GitHub triggers, and fires agent runs for matching triggers.',
  })
  @ApiResponse({ status: 200, description: 'Webhook processed' })
  @ApiResponse({ status: 401, description: 'Invalid signature' })
  handleGithubWebhook(@Req() req: RawBodyRequest): {
    accepted: boolean;
    triggered: number;
  } {
    const result = this.githubWebhooksService.handleWebhook({
      rawBody: req.rawBody,
      signatureHeader: req.headers['x-hub-signature-256'] as string | undefined,
      eventType:
        (req.headers['x-github-event'] as string | undefined) ?? 'unknown',
      body: req.body as Record<string, unknown>,
    });
    return { accepted: true, triggered: result.triggered };
  }
}
