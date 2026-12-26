import type { Logger } from '@nestjs/common';
import { normalizeCwd } from '../../common/utils/cwd-path.js';
import { interpolateEnvVars } from '../trigger-config.interface.js';

export const hasRequiredFields = (
  trigger: Record<string, unknown>,
  fields: readonly string[],
  logger: Logger,
  label: string,
): boolean => {
  const missing = fields.filter((f) => {
    // eslint-disable-next-line security/detect-object-injection -- f is from a hardcoded REQUIRED list, not user input
    const value = trigger[f];
    return value === undefined || value === null || value === '';
  });
  if (missing.length === 0) return true;
  logger.warn(
    `${label} missing required fields (${missing.join(', ')}): ${JSON.stringify(trigger)}`,
  );
  return false;
};

export const validateCwd = (
  cwd: string,
  triggerName: string,
  kind: string,
  logger: Logger,
): boolean => {
  try {
    normalizeCwd(cwd, `${kind} trigger "${triggerName}" cwd`);
    return true;
  } catch (error) {
    logger.warn(
      `Skipping ${kind} trigger "${triggerName}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
};

export const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
};

/**
 * Such an endpoint can start a run with full shell access, so a secret whose
 * `${VAR}` did not resolve must not become a literal, guessable secret.
 */
export const hasResolvedSecret = (
  trigger: Record<string, unknown>,
  field: 'signing_secret' | 'token',
): boolean => {
  // eslint-disable-next-line security/detect-object-injection -- field is one of two literals
  const secret = interpolateEnvVars(String(trigger[field]));
  return secret.trim() !== '' && !/\$\{[^}]+\}/.test(secret);
};

/** Keep the first trigger of each name, for types addressed by name in a URL. */
export const dropDuplicateNames = <T extends { name: string }>(
  triggers: T[],
  kind: string,
  logger: Logger,
): T[] => {
  const seen = new Set<string>();
  return triggers.filter((trigger) => {
    if (!seen.has(trigger.name)) {
      seen.add(trigger.name);
      return true;
    }
    logger.warn(
      `Skipping duplicate ${kind} trigger "${trigger.name}": the first one with this name is used`,
    );
    return false;
  });
};
