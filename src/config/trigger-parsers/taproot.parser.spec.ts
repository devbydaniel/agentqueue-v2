import type { Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseTaprootTriggers } from './taproot.parser.js';

describe('parseTaprootTriggers', () => {
  const logger = { warn: jest.fn() } as unknown as Logger;
  let cwd: string;

  const entry = (extra: Record<string, unknown> = {}) => ({
    name: 'taproot',
    type: 'taproot',
    base_url: 'https://taproot.example',
    signing_secret: 'shared-secret',
    cwd,
    ...extra,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'taproot-parser-'));
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    delete process.env['TEST_TAPROOT_SECRET'];
  });

  it('parses a trigger, interpolating the secret and trimming the URL', () => {
    process.env['TEST_TAPROOT_SECRET'] = 'from-env';
    const [trigger] = parseTaprootTriggers(
      [
        entry({
          base_url: 'http://localhost:8080//',
          signing_secret: '${TEST_TAPROOT_SECRET}',
          append_system_prompt: 'Chat {{chatId}}',
          timeout_ms: 60_000,
        }),
      ],
      logger,
    );

    expect(trigger).toEqual({
      name: 'taproot',
      type: 'taproot',
      base_url: 'http://localhost:8080',
      signing_secret: 'from-env',
      cwd,
      append_system_prompt: 'Chat {{chatId}}',
      timeout_ms: 60_000,
    });
  });

  it('skips triggers of other types and with missing fields', () => {
    const triggers = parseTaprootTriggers(
      [
        { name: 'linear', type: 'linear', cwd },
        entry({ base_url: undefined }),
        entry({ signing_secret: '' }),
      ],
      logger,
    );

    expect(triggers).toEqual([]);
  });

  it('skips a trigger whose secret references an unset variable', () => {
    const triggers = parseTaprootTriggers(
      [entry({ signing_secret: '${TEST_TAPROOT_SECRET}' })],
      logger,
    );

    expect(triggers).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('signing_secret'),
    );
  });

  it('skips a trigger whose base_url is not an http(s) URL', () => {
    const triggers = parseTaprootTriggers(
      [
        entry({ base_url: 'taproot.local' }),
        entry({ base_url: 'file:///taproot' }),
      ],
      logger,
    );

    expect(triggers).toEqual([]);
  });

  it('skips a trigger with a relative cwd', () => {
    expect(parseTaprootTriggers([entry({ cwd: 'relative' })], logger)).toEqual(
      [],
    );
  });

  it('keeps only the first of several triggers sharing a name', () => {
    const triggers = parseTaprootTriggers(
      [entry(), entry({ signing_secret: 'other' })],
      logger,
    );

    expect(triggers).toHaveLength(1);
    expect(triggers[0].signing_secret).toBe('shared-secret');
  });
});
