import type { Logger } from '@nestjs/common';
import {
  interpolateEnvVars,
  type TaprootTrigger,
} from '../trigger-config.interface.js';
import { normalizeCwd } from '../../common/utils/cwd-path.js';
import {
  dropDuplicateNames,
  hasRequiredFields,
  hasResolvedSecret,
  trimTrailingSlashes,
  validateCwd,
} from './common.js';

const REQUIRED = ['name', 'base_url', 'signing_secret', 'cwd'] as const;

const isHttpUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

const configProblem = (
  trigger: Record<string, unknown>,
): string | undefined => {
  if (!isHttpUrl(trigger['base_url'] as string)) {
    return 'base_url must be an http:// or https:// URL';
  }
  if (!hasResolvedSecret(trigger, 'signing_secret')) {
    return 'signing_secret is empty or references an unset environment variable';
  }
  return undefined;
};

const validate = (
  trigger: Record<string, unknown>,
  logger: Logger,
): boolean => {
  if (!hasRequiredFields(trigger, REQUIRED, logger, 'Taproot trigger')) {
    return false;
  }
  const name = trigger['name'] as string;
  const problem = configProblem(trigger);
  if (problem) {
    logger.warn(`Skipping taproot trigger "${name}": ${problem}`);
    return false;
  }
  return validateCwd(trigger['cwd'] as string, name, 'taproot', logger);
};

const mapEntry = (entry: Record<string, unknown>): TaprootTrigger => ({
  name: entry['name'] as string,
  type: 'taproot',
  base_url: trimTrailingSlashes(entry['base_url'] as string),
  signing_secret: interpolateEnvVars(entry['signing_secret'] as string),
  cwd: normalizeCwd(entry['cwd'] as string, 'taproot trigger cwd'),
  ...(entry['append_system_prompt']
    ? { append_system_prompt: entry['append_system_prompt'] as string }
    : {}),
  ...(entry['timeout_ms'] ? { timeout_ms: entry['timeout_ms'] as number } : {}),
});

/** The webhook route is `/webhooks/taproot/:name`, so names must be unique. */
export const parseTaprootTriggers = (
  raw: Record<string, unknown>[],
  logger: Logger,
): TaprootTrigger[] =>
  dropDuplicateNames(
    raw
      .filter((t) => t['type'] === 'taproot')
      .filter((t) => validate(t, logger))
      .map(mapEntry),
    'taproot',
    logger,
  );
