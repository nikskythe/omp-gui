import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { collectCommand, gitWorkspace, localArtifact } from './workspace-tools';
import type { ChatSnapshot } from './types';
import { gitChanges } from '../web/src/git-status';

test('Git stages, restores and commits paths with spaces without interpreting pathspecs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-git-'));
  try {
    await collectCommand(['git', 'init', '-q'], root);
    await collectCommand(['git', 'config', 'user.name', 'Relay test'], root);
    await collectCommand(['git', 'config', 'user.email', 'relay-test@example.invalid'], root);
    const chat = { info: { cwd: root } } as ChatSnapshot;
    await collectCommand(['git', 'commit', '--allow-empty', '-qm', 'initial'], root);
    const run = (action: string, params = {}) => gitWorkspace({ type: 'gui_git', action, ...params }, chat);
    const file = 'file with spaces.txt';
    await Bun.write(join(root, file), 'initial\n');
    await run('stage', { file });
    expect(await run('diff', { file, staged: true })).toContain('+initial');
    await run('unstage', { file });
    expect(await run('status')).toContain(`? ${file}\0`);
    await expect(run('stage', { file: '../outside' })).rejects.toThrow();
    await expect(run('commit', { message: 'empty' })).rejects.toThrow();
    await run('stage', { file });
    await run('commit', { message: 'save file' });
    expect(await collectCommand(['git', 'show', 'HEAD:' + file], root)).toBe('initial\n');
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`);
    await Bun.write(join(root, file), lines.join('\n') + '\n');
    await run('stage', { file });
    await run('commit', { message: 'baseline' });
    lines[0] = 'first change';
    lines[29] = 'last change';
    await Bun.write(join(root, file), lines.join('\n') + '\n');
    const diff = await run('diff', { file });
    const version = createHash('sha256').update(diff).digest('hex');
    await run('hunk', { file, index: 1, version });
    const staged = await run('diff', { file, staged: true });
    expect(staged).toContain('+last change');
    expect(staged).not.toContain('+first change');
    await expect(run('hunk', { file, index: 0, version })).rejects.toThrow('Diff изменился');
    await run('hunk', { file, index: 0, staged: true, version: createHash('sha256').update(staged).digest('hex') });
    expect(await run('diff', { file, staged: true })).toBe('');
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('real porcelain v2 merge conflicts can only be staged by explicit resolution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-merge-'));
  try {
    const git = (...args: string[]) => collectCommand(['git', ...args], root);
    await git('init', '-q', '-b', 'base');
    await git('config', 'user.name', 'Relay test');
    await git('config', 'user.email', 'relay-test@example.invalid');
    await git('config', 'commit.gpgsign', 'false');
    const file = ' conflicting file.txt';
    const duplicate = 'staged and untracked.txt';
    await Bun.write(join(root, file), 'initial\n');
    await Bun.write(join(root, duplicate), 'old\n');
    await git('add', '--', file, duplicate);
    await git('commit', '-qm', 'base');
    await git('switch', '-qc', 'other');
    await Bun.write(join(root, file), 'other\n');
    await git('commit', '-qam', 'other');
    await git('switch', '-q', 'base');
    await Bun.write(join(root, file), 'ours\n');
    await git('commit', '-qam', 'ours');
    await expect(git('-c', 'rerere.enabled=false', 'merge', 'other')).rejects.toThrow();
    await git('rm', '--cached', '--', duplicate);
    const chat = { info: { cwd: root } } as ChatSnapshot;
    const run = (action: string, params = {}) => gitWorkspace({ type: 'gui_git', action, ...params }, chat);
    const changes = gitChanges(await run('status'));
    expect(changes.filter(entry => entry.conflict)).toEqual([
      { file, staged: false, unstaged: true, conflict: true, untracked: false },
    ]);
    expect(changes.filter(entry => entry.file === duplicate).map(entry => [entry.staged, entry.untracked]))
      .toEqual([[true, false], [false, true]]);
    for (const action of ['stage', 'unstage', 'hunk']) await expect(run(action, { file })).rejects.toThrow('конфликт');
    await expect(run('commit', { message: 'not resolved' })).rejects.toThrow('конфликт');
    await Bun.write(join(root, file), 'resolved\n');
    await run('resolve', { file });
    await expect(run('resolve', { file })).rejects.toThrow('изменился');
    expect(gitChanges(await run('status')).some(entry => entry.conflict)).toBe(false);
    await run('commit', { message: 'resolved' });
    expect(await git('show', 'HEAD:' + file)).toBe('resolved\n');
  } finally { await rm(root, { force: true, recursive: true }); }
}, 15_000);

test('local artifacts resolve within the session root and refuse traversal and binary files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-artifact-'));
  try {
    await mkdir(join(root, 'session', 'local'), { recursive: true });
    const chat = { info: { sessionId: 'session' }, state: { sessionFile: join(root, 'session.jsonl') } } as ChatSnapshot;
    await Bun.write(join(root, 'session', 'local', 'report.md'), '# report');
    await Bun.write(join(root, 'session', 'local', 'raw.bin'), new Uint8Array([0, 1]));
    expect(await localArtifact(chat, undefined)).toContain('report.md');
    expect(await localArtifact(chat, 'report.md')).toBe('# report');
    await expect(localArtifact(chat, '../session.jsonl')).rejects.toThrow('имя файла');
    await expect(localArtifact(chat, 'raw.bin')).rejects.toThrow('Двоичный');
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('undo requires a fresh confirmed worktree diff and preserves index and unrelated hunks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-undo-'));
  try {
    const git = (...args:string[]) => collectCommand(['git',...args],cwd);
    await git('init','-q');
    await git('config', 'core.autocrlf', 'false');
    const file = 'demo file.txt';
    const path = join(cwd,file);
    const lines = Array.from({length:50},(_,i)=>'line '+i);
    const text = () => lines.join('\n')+'\n';
    await Bun.write(path,text()); await git('add','--',file);
    const staged = await git('show',':'+file);
    lines[0]='first';lines[48]='last'; await Bun.write(path,text());
    const chat = { info:{cwd} } as ChatSnapshot;
    const run = (action:string,extra={}) => gitWorkspace({type:'gui_git',action,file,index:0,...extra},chat);
    const getVersion = async()=>createHash('sha256').update(await run('diff')).digest('hex');
    const version = await getVersion();
    await expect(run('undo_hunk',{version})).rejects.toThrow();
    lines[48]='other person';await Bun.write(path,text());
    await expect(run('undo_hunk',{version,confirmed:true})).rejects.toThrow('изменился');
    expect(await Bun.file(path).text()).toBe(text());
    await run('undo_hunk',{version:await getVersion(),confirmed:true});
    lines[0]='line 0';expect(await Bun.file(path).text()).toBe(text());
    expect(await git('show',':'+file)).toBe(staged);
  } finally { await rm(cwd,{recursive:true,force:true}); }
});
