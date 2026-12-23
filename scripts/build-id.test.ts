import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import config from '../vite.config';
import { requiresRelayRestart } from '../web/src/components/BuildRestartNotice';

const app = 'omp-workspace';

test('пересборка после правки сервера требует перезапуска, даже если имя файла интерфейса не изменилось', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-build-id-'));
  const root = join(dir, 'web');
  const server = join(dir, 'server');
  try {
    await mkdir(root);
    await mkdir(server);
    const buildRoot = await realpath(root);
    await Bun.write(join(root, 'index.html'), '<html><head></head><body><script type="module" src="/main.js"></script></body></html>');
    await Bun.write(join(root, 'main.js'), 'document.body.textContent = "Relay";');
    const entry = join(server, 'index.ts');
    async function bundle() {
      await build({ ...config, configFile: false, root: buildRoot, logLevel: 'silent', build: { minify: false } });
      const html = await Bun.file(join(root, 'dist', 'index.html')).text();
      const id = /<meta name="relay-build-id" content="([^"]+)">/.exec(html)?.[1];
      const asset = /src="(\/assets\/[^"]+)"/.exec(html)?.[1];
      if (!id || !asset) throw new Error('В сборке Relay нет идентификатора или файла интерфейса.');
      return { id, asset };
    }

    await Bun.write(entry, 'export const value = 1;');
    const first = await bundle();
    await Bun.write(entry, 'export const value = 2;');
    const second = await bundle();

    expect(second.asset).toBe(first.asset);
    expect(await requiresRelayRestart(Response.json({ app, buildId: first.id }), second.id)).toBe(true);
    expect(await requiresRelayRestart(Response.json({ app, buildId: second.id }), second.id)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('предупреждает, если сервер старый или был запущен без сборки', async () => {
  for (const response of [new Response(null, { status: 404 }), Response.json({ app }), Response.json({ app, buildId: null })]) {
    expect(await requiresRelayRestart(response, 'new-build')).toBe(true);
  }
});

test('не принимает временную ошибку прокси за устаревший сервер', async () => {
  expect(await requiresRelayRestart(new Response(null, { status: 503 }), 'new-build')).toBe(false);
});
