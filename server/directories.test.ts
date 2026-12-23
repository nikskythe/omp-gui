import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { ChatManager } from './chats';
import { createDirectory, listDirectories, type DirectoryListing } from './directories';

test('lists folders only, sorted numerically, with the parent chain up to the filesystem root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-dirs-'));
  try {
    await mkdir(join(root, 'proj10'));
    await mkdir(join(root, 'proj2'));
    await writeFile(join(root, 'file.txt'), '');
    const listing = await listDirectories(root);
    expect(listing.path).toBe(resolve(root));
    expect(listing.dirs).toEqual(['proj2', 'proj10']);
    expect(listing.parent).toBe(dirname(resolve(root)));
    expect(listing.missing).toBeUndefined();
    let current = listing;
    while (current.parent) current = await listDirectories(current.parent);
    expect(current.path).toBe(parse(root).root);
    expect(current.parent).toBeUndefined();
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('the nearest existing ancestor still offers to create the full nested path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-dirs-'));
  try {
    const base = resolve(root, 'project');
    const target = join(base, 'new', 'deep', 'directory');
    await mkdir(base);
    const listing = await listDirectories(target);
    expect(listing.path).toBe(base);
    expect(listing.missing).toBe(target);
    expect(await createDirectory(listing.missing)).toEqual({ path: target });
    expect(await listDirectories(target)).toMatchObject({ path: target, parent: dirname(target) });
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('a file is refused both as a destination and as an ancestor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-dirs-'));
  try {
    const file = join(root, 'file.txt');
    await writeFile(file, '');
    await expect(listDirectories(file)).rejects.toThrow('Это не папка');
    await expect(listDirectories(join(file, 'nested', 'directory'))).rejects.toThrow('Это не папка');
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('creates folders, joins a name onto the base, stays idempotent, and refuses an empty path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-dirs-'));
  try {
    const created = await createDirectory(root, 'alpha beta');
    expect(created.path).toBe(resolve(join(root, 'alpha beta')));
    expect((await listDirectories(root)).dirs).toContain('alpha beta');
    expect(await createDirectory(created.path)).toMatchObject({ path: created.path });
    await expect(createDirectory('   ')).rejects.toThrow('Укажите путь');
  } finally { await rm(root, { force: true, recursive: true }); }
});

test('ChatManager exposes creation of nested folders over RPC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-dirs-'));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const manager = new ChatManager(() => {});
  try {
    const name = join('via-rpc', 'child');
    const target = resolve(root, name);
    const listing = await manager.handle({ type: 'gui_list_dir', path: target }) as DirectoryListing;
    expect(listing).toMatchObject({ path: resolve(root), missing: target });
    expect(await manager.handle({ type: 'gui_make_dir', path: root, name: ` ${name} ` })).toEqual({ path: target });
    expect(await manager.handle({ type: 'gui_list_dir', path: target })).toMatchObject({ path: target, parent: dirname(target) });
    await expect(manager.handle({ type: 'gui_make_dir' })).rejects.toThrow('Укажите путь');
    await writeFile(join(root, 'file.txt'), '');
    await expect(manager.handle({ type: 'gui_list_dir', path: join(root, 'file.txt') })).rejects.toThrow('Это не папка');
  } finally {
    await manager.close();
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(root, { force: true, recursive: true });
  }
});