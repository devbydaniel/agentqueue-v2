import type { Logger } from '@nestjs/common';
import {
  interpolateEnvVars,
  type TaprootTrigger,
} from '../trigger-config.interface.js';
import { normalizeCwd } from '../../common/utils/cwd-path.js';
import {
  hasRequiredFields,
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

/** The value with its `${VAR}`s filled in; undefined if empty or one is unset. */
const resolveSecret = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const secret = interpolateEnvVars(value);
  return secret.trim() === '' || /\$\{[^}]+\}/.test(secret)
    ? undefined
    : secret;
};

const configProblem = (
  trigger: Record<string, unknown>,
): string | undefined => {
  if (!isHttpUrl(trigger['base_url'] as string)) {
    return 'base_url must be an http:// or https:// URL';
  }
  // the webhook can start a run with full shell access, so an unresolved
  // `${VAR}` must not become a literal, guessable secret
  if (resolveSecret(trigger['signing_secret']) === undefined) {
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
  if (trigger['api_token'] && !resolveSecret(trigger['api_token'])) {
    logger.warn(
      `Taproot trigger "${name}": api_token references an unset environment variable; posting activities without it`,
    );
  }
  return validateCwd(trigger['cwd'] as string, name, 'taproot', logger);
};

const optionalApiToken = (
  entry: Record<string, unknown>,
): Pick<TaprootTrigger, 'api_token'> => {
  // a trailing newline from a mounted secret is not valid in a header
  const token = resolveSecret(entry['api_token'])?.trim();
  return token ? { api_token: token } : {};
};

const mapEntry = (entry: Record<string, unknown>): TaprootTrigger => ({
  name: entry['name'] as string,
  type: 'taproot',
  base_url: trimTrailingSlashes(entry['base_url'] as string),
  signing_secret: interpolateEnvVars(entry['signing_secret'] as string),
  ...optionalApiToken(entry),
  cwd: normalizeCwd(entry['cwd'] as string, 'taproot trigger cwd'),
  ...(entry['append_system_prompt']
    ? { append_system_prompt: entry['append_system_prompt'] as string }
    : {}),
  ...(entry['timeout_ms'] ? { timeout_ms: entry['timeout_ms'] as number } : {}),
});

/** The webhook route is `/webhooks/taproot/:name`, so names must be unique. */
const dropDuplicateNames = (
  triggers: TaprootTrigger[],
  logger: Logger,
): TaprootTrigger[] => {
  const seen = new Set<string>();
  return triggers.filter((trigger) => {
    if (!seen.has(trigger.name)) {
      seen.add(trigger.name);
      return true;
    }
    logger.warn(
      `Skipping duplicate taproot trigger "${trigger.name}": the first one with this name is used`,
    );
    return false;
  });
};

export const parseTaprootTriggers = (
  raw: Record<string, unknown>[],
  logger: Logger,
): TaprootTrigger[] =>
  dropDuplicateNames(
    raw
      .filter((t) => t['type'] === 'taproot')
      .filter((t) => validate(t, logger))
      .map(mapEntry),
    logger,
  );
