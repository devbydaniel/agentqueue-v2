import { WebhooksController } from './webhooks.controller.js';
import type { LinearWebhooksService } from './linear-webhooks.service.js';
import type { GithubWebhooksService } from './github-webhooks.service.js';
import type { TaprootWebhooksService } from './taproot-webhooks.service.js';

describe('WebhooksController', () => {
  let controller: WebhooksController;
  let linearWebhooksService: jest.Mocked<LinearWebhooksService>;
  let githubWebhooksService: jest.Mocked<GithubWebhooksService>;
  let taprootWebhooksService: jest.Mocked<TaprootWebhooksService>;

  beforeEach(() => {
    linearWebhooksService = {
      handleWebhook: jest.fn(),
    } as unknown as jest.Mocked<LinearWebhooksService>;

    githubWebhooksService = {
      handleWebhook: jest.fn().mockReturnValue({ triggered: 1 }),
    } as unknown as jest.Mocked<GithubWebhooksService>;

    taprootWebhooksService = {
      handleWebhook: jest.fn(),
    } as unknown as jest.Mocked<TaprootWebhooksService>;

    controller = new WebhooksController(
      linearWebhooksService,
      githubWebhooksService,
      taprootWebhooksService,
    );
  });

  it('should return ok for Linear webhook verification', () => {
    expect(controller.verifyLinearWebhook()).toEqual({ ok: true });
  });

  it('should delegate Linear webhook payloads to LinearWebhooksService', () => {
    const req = {
      rawBody: Buffer.from('{"hello":"world"}'),
      headers: {
        'linear-signature': 'sig',
        'linear-timestamp': '123',
      },
      body: { hello: 'world' },
    };

    const result = controller.handleLinearWebhook('coding-agent', req);

    expect(result).toEqual({ accepted: true });
    expect(linearWebhooksService.handleWebhook).toHaveBeenCalledWith({
      agentName: 'coding-agent',
      rawBody: req.rawBody,
      signatureHeader: 'sig',
      timestampHeader: '123',
      body: { hello: 'world' },
    });
  });

  it('should delegate Taproot webhooks and answer ok', () => {
    const req = {
      rawBody: Buffer.from('{"action":"stop"}'),
      headers: { 'taproot-signature': 'sig' },
      body: { action: 'stop' },
    };

    const result = controller.handleTaprootWebhook('taproot', req);

    expect(result).toEqual({ ok: true });
    expect(taprootWebhooksService.handleWebhook).toHaveBeenCalledWith({
      triggerName: 'taproot',
      rawBody: req.rawBody,
      signatureHeader: 'sig',
      body: { action: 'stop' },
    });
  });

  it('should delegate GitHub webhooks and return the trigger count', () => {
    const req = {
      rawBody: Buffer.from('{"action":"opened"}'),
      headers: {
        'x-hub-signature-256': 'sha256=abc',
        'x-github-event': 'issues',
      },
      body: { action: 'opened' },
    };

    const result = controller.handleGithubWebhook(req);

    expect(result).toEqual({ accepted: true, triggered: 1 });
    expect(githubWebhooksService.handleWebhook).toHaveBeenCalledWith({
      rawBody: req.rawBody,
      signatureHeader: 'sha256=abc',
      eventType: 'issues',
      body: { action: 'opened' },
    });
  });
});
