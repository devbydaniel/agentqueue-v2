import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type {
  AgUiTrigger,
  CronTrigger,
  GithubTrigger,
  LinearTrigger,
  MatrixTrigger,
  SlackTrigger,
  TaprootTrigger,
  TelegramTrigger,
  TriggersFile,
} from './trigger-config.interface.js';
import { readIncludedTriggers } from './trigger-files.js';
import { parseCronTriggers } from './trigger-parsers/cron.parser.js';
import {
  parseLinearTriggers,
  VALID_LINEAR_EVENT_TYPES,
} from './trigger-parsers/linear.parser.js';
import { parseGithubTriggers } from './trigger-parsers/github.parser.js';
import { parseTelegramTriggers } from './trigger-parsers/telegram.parser.js';
import { parseSlackTriggers } from './trigger-parsers/slack.parser.js';
import { parseMatrixTriggers } from './trigger-parsers/matrix.parser.js';
import { parseTaprootTriggers } from './trigger-parsers/taproot.parser.js';
import { parseAgUiTriggers } from './trigger-parsers/ag-ui.parser.js';

interface LoadedTriggers {
  cron: CronTrigger[];
  linear: LinearTrigger[];
  github: GithubTrigger[];
  telegram: TelegramTrigger[];
  slack: SlackTrigger[];
  matrix: MatrixTrigger[];
  taproot: TaprootTrigger[];
  'ag-ui': AgUiTrigger[];
}

const EMPTY_TRIGGERS: LoadedTriggers = {
  cron: [],
  linear: [],
  github: [],
  telegram: [],
  slack: [],
  matrix: [],
  taproot: [],
  'ag-ui': [],
};

@Injectable()
export class TriggerConfigService implements OnModuleInit {
  private readonly logger = new Logger(TriggerConfigService.name);

  private cronTriggers: CronTrigger[] = [];
  private linearTriggers: LinearTrigger[] = [];
  private githubTriggers: GithubTrigger[] = [];
  private telegramTriggers: TelegramTrigger[] = [];
  private slackTriggers: SlackTrigger[] = [];
  private matrixTriggers: MatrixTrigger[] = [];
  private taprootTriggers: TaprootTrigger[] = [];
  private agUiTriggers: AgUiTrigger[] = [];

  onModuleInit(): void {
    const result = this.loadTriggers();
    this.cronTriggers = result.cron;
    this.linearTriggers = result.linear;
    this.githubTriggers = result.github;
    this.telegramTriggers = result.telegram;
    this.slackTriggers = result.slack;
    this.matrixTriggers = result.matrix;
    this.taprootTriggers = result.taproot;
    this.agUiTriggers = result['ag-ui'];
  }

  getCronTriggers(): CronTrigger[] {
    return this.cronTriggers;
  }

  static triggerKey(trigger: LinearTrigger): string {
    return trigger.on ? `${trigger.name}:${trigger.on}` : trigger.name;
  }

  getLinearTriggers(): LinearTrigger[] {
    return this.linearTriggers;
  }

  getLinearTrigger(name: string): LinearTrigger | undefined {
    return this.linearTriggers.find((t) => t.name === name);
  }

  /** Returns all Linear triggers sharing the given name (webhook endpoint). */
  getLinearTriggersByName(name: string): LinearTrigger[] {
    return this.linearTriggers.filter((t) => t.name === name);
  }

  /**
   * Resolves a composite trigger key (`"name:on"` or plain `"name"`)
   * back to a specific LinearTrigger. Falls back to first match by name.
   */
  getLinearTriggerByKey(key: string): LinearTrigger | undefined {
    const colonIdx = key.lastIndexOf(':');
    if (colonIdx > 0) {
      const possibleEvent = key.slice(colonIdx + 1);
      if (VALID_LINEAR_EVENT_TYPES.has(possibleEvent)) {
        const name = key.slice(0, colonIdx);
        const match = this.linearTriggers.find(
          (t) => t.name === name && t.on === possibleEvent,
        );
        if (match) return match;
      }
    }
    return this.getLinearTrigger(key);
  }

  getGithubTriggers(): GithubTrigger[] {
    return this.githubTriggers;
  }

  getTelegramTriggers(): TelegramTrigger[] {
    return this.telegramTriggers;
  }

  getTelegramTrigger(name: string): TelegramTrigger | undefined {
    return this.telegramTriggers.find((t) => t.name === name);
  }

  getTelegramTriggersForBot(botName: string): TelegramTrigger[] {
    return this.telegramTriggers.filter((t) => t.bot_name === botName);
  }

  getSlackTriggers(): SlackTrigger[] {
    return this.slackTriggers;
  }

  getSlackTrigger(name: string): SlackTrigger | undefined {
    return this.slackTriggers.find((t) => t.name === name);
  }

  getSlackTriggersForBot(botName: string): SlackTrigger[] {
    return this.slackTriggers.filter((t) => t.bot_name === botName);
  }

  getMatrixTriggers(): MatrixTrigger[] {
    return this.matrixTriggers;
  }

  getMatrixTrigger(name: string): MatrixTrigger | undefined {
    return this.matrixTriggers.find((t) => t.name === name);
  }

  getMatrixTriggersForBot(botName: string): MatrixTrigger[] {
    return this.matrixTriggers.filter((t) => t.bot_name === botName);
  }

  getTaprootTriggers(): TaprootTrigger[] {
    return this.taprootTriggers;
  }

  /** The Taproot trigger behind the webhook route `/webhooks/taproot/:name`. */
  getTaprootTrigger(name: string): TaprootTrigger | undefined {
    return this.taprootTriggers.find((t) => t.name === name);
  }

  /** The AG-UI trigger behind the endpoint `/ag-ui/:name`. */
  getAgUiTrigger(name: string): AgUiTrigger | undefined {
    return this.agUiTriggers.find((t) => t.name === name);
  }

  getConfigPath(): string {
    return path.join(os.homedir(), '.agentqueue', 'triggers.yaml');
  }

  /**
   * Drops entries with `paused: true` so no trigger type registers them.
   * Pausing keeps the entry in the config, unlike commenting it out.
   */
  private dropPausedTriggers(
    raw: Record<string, unknown>[],
  ): Record<string, unknown>[] {
    return raw.filter((trigger) => {
      if (trigger.paused !== true) return true;
      this.logger.log(`Skipping paused trigger "${String(trigger.name)}"`);
      return false;
    });
  }

  private loadTriggers(): LoadedTriggers {
    const configPath = this.getConfigPath();

    // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is built from os.homedir(), not user input
    if (!existsSync(configPath)) {
      this.logger.warn(
        `Triggers config not found at ${configPath}, no cron triggers will be registered`,
      );
      return { ...EMPTY_TRIGGERS };
    }

    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- path is built from os.homedir(), not user input
      const content = readFileSync(configPath, 'utf-8');
      const parsed = yaml.load(content) as TriggersFile | null;
      if (!parsed) return { ...EMPTY_TRIGGERS };

      const mainEntries = (parsed.triggers ?? []) as unknown as Record<
        string,
        unknown
      >[];
      const raw = this.dropPausedTriggers([
        ...mainEntries,
        ...readIncludedTriggers(
          parsed.include,
          configPath,
          mainEntries,
          this.logger,
        ),
      ]);
      const result: LoadedTriggers = {
        cron: parseCronTriggers(raw, this.logger),
        linear: parseLinearTriggers(raw, this.logger),
        github: parseGithubTriggers(raw, this.logger),
        telegram: parseTelegramTriggers(raw, this.logger),
        slack: parseSlackTriggers(raw, this.logger),
        matrix: parseMatrixTriggers(raw, this.logger),
        taproot: parseTaprootTriggers(raw, this.logger),
        'ag-ui': parseAgUiTriggers(raw, this.logger),
      };

      for (const type of Object.keys(result) as (keyof LoadedTriggers)[]) {
        // eslint-disable-next-line security/detect-object-injection -- type is a known key of LoadedTriggers
        const count = result[type].length;
        if (count > 0) {
          this.logger.log(`Loaded ${count} ${type} trigger(s)`);
        }
      }
      return result;
    } catch (error) {
      this.logger.error(
        `Failed to load triggers config: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ...EMPTY_TRIGGERS };
    }
  }
}
