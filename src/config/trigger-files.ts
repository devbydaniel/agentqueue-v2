import type { Logger } from '@nestjs/common';
import { globSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

type TriggerEntry = Record<string, unknown>;

const FRONTMATTER_FENCE = '---';

/** The trigger types with a `prompt`, which a Markdown file's body becomes. */
const MARKDOWN_TYPES: readonly unknown[] = [undefined, 'cron', 'github'];

const isObject = (value: unknown): value is TriggerEntry =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Reads a Markdown trigger: the frontmatter holds the trigger's fields, the
 * body is its prompt. Only the first `---` pair delimits the frontmatter, so
 * the prompt may contain `---` lines itself.
 */
const parseMarkdownTrigger = (content: string): TriggerEntry => {
  const lines = content.split(/\r?\n/);
  const isFence = (line: string): boolean =>
    line.trimEnd() === FRONTMATTER_FENCE;
  const end = lines.findIndex((line, i) => i > 0 && isFence(line));
  if (!isFence(lines[0]) || end === -1) {
    throw new Error('a Markdown trigger must start with "---" frontmatter');
  }

  const fields = yaml.load(lines.slice(1, end).join('\n'));
  if (!isObject(fields)) {
    throw new Error('the frontmatter must be a mapping of trigger fields');
  }
  if (!MARKDOWN_TYPES.includes(fields['type'])) {
    throw new Error(
      `a ${String(fields['type'])} trigger has no prompt, define it in YAML`,
    );
  }
  if ('prompt' in fields) {
    throw new Error('the prompt goes in the body, not in the frontmatter');
  }
  const prompt = lines
    .slice(end + 1)
    .join('\n')
    .trim();
  return { ...fields, prompt };
};

const parseYamlTriggers = (content: string): TriggerEntry[] => {
  const parsed = yaml.load(content);
  if (!isObject(parsed)) {
    throw new Error('expected a "triggers" list');
  }
  if ('include' in parsed) {
    throw new Error('"include" only works in the main triggers file');
  }
  const triggers = parsed['triggers'];
  if (!Array.isArray(triggers) || !triggers.every(isObject)) {
    throw new Error('expected a "triggers" list');
  }
  return triggers;
};

const readTriggerFile = (file: string): TriggerEntry[] => {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- path comes from the operator's own triggers config
  const content = readFileSync(file, 'utf-8');
  switch (path.extname(file)) {
    case '.md':
      return [parseMarkdownTrigger(content)];
    case '.yaml':
    case '.yml':
      return parseYamlTriggers(content);
    default:
      throw new Error('expected a .yaml, .yml or .md file');
  }
};

/** The included files: in pattern order, sorted per pattern, each file once. */
const resolveIncludes = (
  include: unknown,
  configPath: string,
  logger: Logger,
): string[] => {
  if (include === undefined || include === null) return [];
  if (!Array.isArray(include) || !include.every((p) => typeof p === 'string')) {
    logger.error(`"include" in ${configPath} must be a list of paths or globs`);
    return [];
  }

  const baseDir = path.dirname(configPath);
  const files = new Set<string>();
  for (const pattern of include) {
    const matches = globSync(pattern, { cwd: baseDir })
      .map((match) => path.resolve(baseDir, match))
      .filter((file) => file !== configPath)
      .sort((a, b) => a.localeCompare(b));
    if (matches.length === 0) {
      logger.error(`Trigger include "${pattern}" matches no file`);
    }
    matches.forEach((file) => files.add(file));
  }
  return [...files];
};

/** Linear triggers may share a name (one per `on` event), others may not. */
const identity = ({ type = 'cron', name }: TriggerEntry): string | undefined =>
  type === 'linear' ? undefined : `${String(type)}:${String(name)}`;

/**
 * Reads the trigger entries of the files that the main config's `include`
 * lists. A broken file is logged and skipped, so it can't take the other
 * triggers down with it. The same goes for a trigger that an earlier file (or
 * the main config) already defines.
 */
export const readIncludedTriggers = (
  include: unknown,
  configPath: string,
  mainEntries: TriggerEntry[],
  logger: Logger,
): TriggerEntry[] => {
  const seen = new Set(mainEntries.map(identity));
  const included: TriggerEntry[] = [];

  for (const file of resolveIncludes(include, configPath, logger)) {
    let entries: TriggerEntry[];
    try {
      entries = readTriggerFile(file);
    } catch (error) {
      logger.error(`Skipping trigger file ${file}: ${errorMessage(error)}`);
      continue;
    }

    const fresh = entries.filter((entry) => {
      const id = identity(entry);
      if (id === undefined || !seen.has(id)) return true;
      logger.error(
        `Skipping trigger "${String(entry['name'])}" in ${file}: an earlier file already defines it`,
      );
      return false;
    });
    fresh.forEach((entry) => seen.add(identity(entry)));
    included.push(...fresh);
    logger.log(`Included ${fresh.length} trigger(s) from ${file}`);
  }
  return included;
};
