import type { Message, RunAgentInput } from '@ag-ui/core';
import {
  describeContext,
  parseRunInput,
  promptWithHistory,
  splitMessages,
} from './ag-ui-input.js';

const user = (id: string, content: string): Message => ({
  id,
  role: 'user',
  content,
});
const assistant = (id: string, content: string): Message => ({
  id,
  role: 'assistant',
  content,
});
const input = (overrides: Partial<RunAgentInput> = {}): RunAgentInput => ({
  threadId: 't1',
  runId: 'r1',
  messages: [user('m1', 'hi')],
  tools: [],
  context: [],
  ...overrides,
});
const none = () => false;

describe('parseRunInput', () => {
  it('accepts an input without the optional fields', () => {
    const parsed = parseRunInput({
      threadId: 't1',
      runId: 'r1',
      messages: [user('m1', 'hi')],
    });
    expect(parsed).toMatchObject({ threadId: 't1', runId: 'r1' });
  });

  it.each([
    ['not an object', 'text'],
    ['no thread id', { runId: 'r1', messages: [] }],
    ['an empty run id', { ...input(), runId: '' }],
    ['an unknown role', { ...input(), messages: [{ id: '1', role: 'x' }] }],
    [
      'a thread id too long to store',
      { ...input(), threadId: 'x'.repeat(129) },
    ],
  ])('rejects %s', (_name, body) => {
    expect(() => parseRunInput(body)).toThrow();
  });
});

describe('splitMessages', () => {
  it('takes the user messages after the last answer as new', () => {
    const messages = [
      user('m1', 'one'),
      assistant('a1', 'answer'),
      user('m2', 'two'),
      user('m3', 'three'),
    ];
    expect(splitMessages(messages, none)).toEqual({
      history: messages.slice(0, 2),
      fresh: ['two', 'three'],
    });
  });

  it('leaves out messages an earlier run was given', () => {
    const messages = [user('m1', 'stopped'), user('m2', 'next')];
    expect(splitMessages(messages, (id) => id === 'm1')).toEqual({
      history: [messages[0]],
      fresh: ['next'],
    });
  });

  it('takes a repeated last message as new: the client asks again', () => {
    expect(splitMessages([user('m1', 'again')], () => true).fresh).toEqual([
      'again',
    ]);
  });

  it('reads the text of multimodal messages and skips empty ones', () => {
    const messages: Message[] = [
      {
        id: 'm1',
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', source: { type: 'url', value: 'https://x/y.png' } },
        ],
      },
      user('m2', '  '),
    ];
    expect(splitMessages(messages, none).fresh).toEqual(['look']);
  });
});

describe('promptWithHistory', () => {
  it('is the prompt alone for a new conversation', () => {
    expect(promptWithHistory([], 'hi')).toBe('hi');
  });

  it('puts the conversation before the new message', () => {
    const prompt = promptWithHistory(
      [user('m1', 'What is AG-UI?'), assistant('a1', 'A protocol.')],
      'Who made it?',
    );
    expect(prompt).toContain('User: What is AG-UI?\n\nYou: A protocol.');
    expect(prompt.endsWith('Who made it?')).toBe(true);
  });

  it('keeps the latest part of a long conversation', () => {
    const prompt = promptWithHistory(
      [user('m1', `start ${'x'.repeat(100_000)} end`)],
      'next',
    );
    expect(prompt).not.toContain('start');
    expect(prompt).toContain('end');
  });
});

describe('describeContext', () => {
  it('is nothing without context or instructions', () => {
    expect(describeContext(input())).toBeUndefined();
  });

  it('lists every context entry and the application instructions', () => {
    const text = describeContext(
      input({
        messages: [
          { id: 's1', role: 'system', content: 'Answer briefly.' },
          user('m1', 'hi'),
        ],
        context: [
          { description: 'The page', value: 'Kitchen' },
          { description: 'The bullets above', value: '- Budget' },
        ],
      }),
    );
    expect(text).toContain('Answer briefly.');
    expect(text).toContain('The page:\nKitchen');
    expect(text).toContain('The bullets above:\n- Budget');
  });
});
