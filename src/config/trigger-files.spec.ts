/* eslint-disable security/detect-non-literal-fs-filename, sonarjs/publicly-writable-directories -- the tests read and write their own temp directory */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Logger } from '@nestjs/common';
import { TriggerConfigService } from './trigger-config.service.js';

describe('included trigger files', () => {
  let dir: string;
  let errors: jest.SpyInstance;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-files-'));
    fs.mkdirSync(path.join(dir, 'triggers.d'));
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true });
  });

  const write = (name: string, lines: string[]): void =>
    fs.writeFileSync(path.join(dir, name), lines.join('\n'));

  const writeMain = (include: string, ...triggers: string[]): void =>
    write('triggers.yaml', [
      `include: ${include}`,
      'triggers:',
      ...triggers.map((name) => `  - ${cron(name)}`),
    ]);

  const cron = (name: string): string =>
    `{ name: ${name}, schedule: "0 8 * * *", cwd: /tmp/a, prompt: from yaml }`;

  const markdown = (name: string, ...body: string[]): string[] => [
    '---',
    `name: ${name}`,
    'schedule: "0 7 * * *"',
    'cwd: /tmp/a',
    '---',
    ...body,
  ];

  const load = (): TriggerConfigService => {
    const service = new TriggerConfigService();
    jest
      .spyOn(service, 'getConfigPath')
      .mockReturnValue(path.join(dir, 'triggers.yaml'));
    service.onModuleInit();
    return service;
  };

  const cronNames = (service: TriggerConfigService): string[] =>
    service.getCronTriggers().map((t) => t.name);

  it('adds YAML and Markdown files to the main triggers', () => {
    writeMain('[triggers.d/*.yaml, triggers.d/*.md]', 'main');
    write('triggers.d/b.yaml', ['triggers:', `  - ${cron('b')}`]);
    write('triggers.d/a.yaml', ['triggers:', `  - ${cron('a')}`]);
    write('triggers.d/c.md', markdown('c', 'Do it.'));

    const service = load();

    expect(cronNames(service)).toEqual(['main', 'a', 'b', 'c']);
    expect(service.getCronTriggers()[3]).toEqual({
      name: 'c',
      schedule: '0 7 * * *',
      cwd: '/tmp/a',
      prompt: 'Do it.',
    });
    expect(errors).not.toHaveBeenCalled();
  });

  it('works without a triggers list in the main file', () => {
    write('triggers.yaml', ['include: [triggers.d/a.md]']);
    write('triggers.d/a.md', markdown('a', 'Do it.'));

    expect(cronNames(load())).toEqual(['a']);
  });

  it('keeps later --- lines, blank lines and indentation in the prompt', () => {
    const body = ['# Title', '', '  indented', '---', 'key: "value"', '---'];
    writeMain('[triggers.d/a.md]');
    write('triggers.d/a.md', markdown('a', '', ...body, ''));

    expect(load().getCronTriggers()[0].prompt).toBe(body.join('\n'));
  });

  it('loads GitHub triggers from Markdown', () => {
    writeMain('[triggers.d/a.md]');
    write('triggers.d/a.md', [
      '---',
      'name: a',
      'type: github',
      'events: [push]',
      'cwd: /tmp/a',
      '---',
      'Review it.',
    ]);

    expect(load().getGithubTriggers()[0].prompt).toBe('Review it.');
  });

  it('honours paused in an included file', () => {
    writeMain('[triggers.d/a.md]', 'main');
    write('triggers.d/a.md', [
      '---',
      'paused: true',
      ...markdown('a').slice(1),
    ]);

    expect(cronNames(load())).toEqual(['main']);
  });

  it.each([
    ['broken YAML', 'bad.yaml', ['triggers: [']],
    ['a non-object trigger', 'bad.yaml', ['triggers:', '  - null']],
    ['no triggers list', 'bad.yaml', ['name: a']],
    ['a nested include', 'bad.yaml', ['include: [x.md]', 'triggers: []']],
    ['no frontmatter', 'bad.md', ['Do it.']],
    ['unclosed frontmatter', 'bad.md', ['---', 'name: a']],
    ['empty frontmatter', 'bad.md', ['---', '---', 'Do it.']],
    [
      'a prompt in the frontmatter',
      'bad.md',
      ['---', 'prompt: x', ...markdown('a', 'Do it.').slice(1)],
    ],
    [
      'a type without prompt',
      'bad.md',
      ['---', 'type: telegram', ...markdown('a', 'Do it.').slice(1)],
    ],
    ['another extension', 'bad.txt', ['Do it.']],
  ])('skips only the file with %s', (_problem, name, lines) => {
    writeMain('[triggers.d/*]', 'main');
    write(`triggers.d/${name}`, lines);
    write('triggers.d/good.md', markdown('good', 'Do it.'));

    expect(cronNames(load())).toEqual(['main', 'good']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(name));
  });

  it('keeps the first of two triggers with the same name', () => {
    writeMain('[triggers.d/*.md]', 'main');
    write('triggers.d/a.md', markdown('main', 'from markdown'));

    const triggers = load().getCronTriggers();

    expect(triggers.map((t) => t.prompt)).toEqual(['from yaml']);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('reads a file once, and never the main file again', () => {
    writeMain('["*.yaml", triggers.d/a.md, triggers.d/*.md]', 'main');
    write('extra.yaml', ['triggers:', `  - ${cron('extra')}`]);
    write('triggers.d/a.md', markdown('a', 'Do it.'));

    expect(cronNames(load())).toEqual(['main', 'extra', 'a']);
    expect(errors).not.toHaveBeenCalled();
  });

  it('reports a pattern without matches', () => {
    writeMain('[triggers.d/*.md]', 'main');

    expect(cronNames(load())).toEqual(['main']);
    expect(errors).toHaveBeenCalledWith(
      'Trigger include "triggers.d/*.md" matches no file',
    );
  });

  it('reports an include that is not a list', () => {
    writeMain('triggers.d/*.md', 'main');

    expect(cronNames(load())).toEqual(['main']);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
