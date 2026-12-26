import type { Logger } from '@nestjs/common';
import {
  interpolateEnvVars,
  type AgUiTrigger,
} from '../trigger-config.interface.js';
import { normalizeCwd } from '../../common/utils/cwd-path.js';
import {
  dropDuplicateNames,
  hasRequiredFields,
  hasResolvedSecret,
  validateCwd,
} from './common.js';

const REQUIRED = ['name', 'token', 'cwd'] as const;
/** The name is part of the URL and of a session key the DB caps at 255. */
const NAME = /^[\w.-]{1,64}$/;

const validate = (
  trigger: Record<string, unknown>,
  logger: Logger,
): boolean => {
  if (!hasRequiredFields(trigger, REQUIRED, logger, 'AG-UI trigger')) {
    return false;
  }
  const name = String(trigger['name']);
  if (!NAME.test(name)) {
    logger.warn(
      `Skipping ag-ui trigger "${name}": the name may have up to 64 letters, digits, ".", "_" and "-"`,
    );
    return false;
  }
  if (!hasResolvedSecret(trigger, 'token')) {
    logger.warn(
      `Skipping ag-ui trigger "${name}": token is empty or references an unset environment variable`,
    );
    return false;
  }
  return validateCwd(trigger['cwd'] as string, name, 'ag-ui', logger);
};

const mapEntry = (entry: Record<string, unknown>): AgUiTrigger => ({
  name: String(entry['name']),
  type: 'ag-ui',
  // secrets mounted from files often end in a newline no header can carry
  token: interpolateEnvVars(entry['token'] as string).trim(),
  cwd: normalizeCwd(entry['cwd'] as string, 'ag-ui trigger cwd'),
  ...(entry['append_system_prompt']
    ? { append_system_prompt: entry['append_system_prompt'] as string }
    : {}),
  ...(entry['timeout_ms'] ? { timeout_ms: entry['timeout_ms'] as number } : {}),
});

/** The endpoint is `/ag-ui/:name`, so names must be unique. */
export const parseAgUiTriggers = (
  raw: Record<string, unknown>[],
  logger: Logger,
): AgUiTrigger[] =>
  dropDuplicateNames(
    raw
      .filter((t) => t['type'] === 'ag-ui')
      .filter((t) => validate(t, logger))
      .map(mapEntry),
    'ag-ui',
    logger,
  );
