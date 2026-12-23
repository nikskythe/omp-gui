import { expect, test } from 'bun:test';
import { launchArgs, launchOptionsOf, sameLaunch } from './launch-options';
import { unavailableSlash } from './types';

test('named profile and layered config survive argument construction without shell splitting', () => {
  expect(launchArgs(launchOptionsOf({ profile: 'review', tools: ['read', 'grep'], config: ['config with spaces.yml', 'last.yml'],
    appendSystemPrompt: 'review only\nno edits', noExtensions: true }))).toEqual([
    '--profile', 'review', '--tools', 'read,grep', '--config', 'config with spaces.yml', '--config', 'last.yml',
    '--append-system-prompt', 'review only\nno edits', '--no-extensions',
  ]);
  expect(launchArgs(launchOptionsOf({ tools: 'none' }))).toEqual(['--no-tools']);
});

test('reject reserved and escaping profile names, and flags posing as tools or overlays', () => {
  for (const profile of ['../review', 'NUL', 'con.txt', 'x/', 'h'.repeat(65)]) {
    expect(() => launchOptionsOf({ profile })).toThrow('имя профиля');
  }
  expect(() => launchOptionsOf({ config: ['--plan'] })).toThrow('параметры запуска');
  expect(() => launchOptionsOf({ tools: ['read,write'] })).toThrow('параметры запуска');
});

test('launch comparison ignores profiles and options that do not emit arguments', () => {
  expect(sameLaunch({ profile: 'review' }, { profile: 'default', config: [], appendSystemPrompt: '', noExtensions: false })).toBe(true);
  expect(sameLaunch({ config: ['first.yml', 'last.yml'] }, { config: ['last.yml', 'first.yml'] })).toBe(false);
  expect(sameLaunch({ tools: 'none' }, {})).toBe(false);
  expect(sameLaunch({ tools: ['read', 'grep'] }, { tools: ['grep', 'read'] })).toBe(false);
  expect(sameLaunch({ appendSystemPrompt: 'review' }, { appendSystemPrompt: 'review ' })).toBe(false);
  expect(sameLaunch({ noExtensions: true }, { noExtensions: false })).toBe(false);
});

test('slash dispatch accepts advertised aliases and skill names but does not recognize paths as commands', () => {
  const commands = [{ name: 'skill:autopilot', description: '' }, { name: 'resume', aliases: ['open'], description: '' }];
  expect(unavailableSlash(commands, '/skill:autopilot details')).toBeUndefined();
  expect(unavailableSlash(commands, '/open')).toBeUndefined();
  expect(unavailableSlash(commands, '/plan next')).toBe('plan');
  expect(unavailableSlash(commands, '/src/App.tsx details')).toBeUndefined();
});
