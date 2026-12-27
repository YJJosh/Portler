import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { detectProject } from '../src/cli/detect.ts';
import { loadConfig } from '../src/config/loader.ts';
import type { PortlerConfig } from '../src/types/index.ts';
import './own-global-dir.ts';

const dirs: string[] = [];
after(async () => {
  await Promise.all(dirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Makes a folder with `files` (objects as JSON) and loads the portler.yml written for it: every result must be a valid file. */
async function detect(files: Record<string, unknown>): Promise<{ yml: string; found: string[]; notes: string[]; services: PortlerConfig['services'] } | undefined> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-init-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  const detected = await detectProject(dir);
  if (!detected) return undefined;
  await fs.writeFile(path.join(dir, 'portler.yml'), detected.yml);
  return { ...detected, services: (await loadConfig(dir)).services };
}

describe('portler init finds the apps', () => {
  it('writes a Next.js app with the database its driver needs', async () => {
    const result = (await detect({
      'package.json': { scripts: { dev: 'next dev --turbopack', build: 'next build', start: 'next start' }, dependencies: { next: '16', pg: '8' } },
      'package-lock.json': '{}',
    }))!;
    assert.deepEqual(result.found, ['Next.js app', 'PostgreSQL client']);
    assert.deepEqual(result.notes, []);
    const web = result.services.web!;
    assert.equal(web.command, 'npm run dev');
    assert.equal(web.port, 3000);
    assert.deepEqual(web.dependsOn.map((entry) => entry.service), ['postgres']);
    assert.equal(web.env.DATABASE_URL, '${postgres.database_url}');
    assert.match(result.yml, /prod:\n {6}command: npm run start\n {6}setup: \[npm ci, npm run build\]/);
  });

  it('passes the port to tools that do not read PORT, in the way each package manager wants', async () => {
    const vite = { scripts: { dev: 'vite' }, devDependencies: { vite: '7' } };
    const commandWith = async (files: Record<string, unknown>) => (await detect(files))!.services.web!.command;
    assert.equal(await commandWith({ 'package.json': vite }), 'npm run dev -- --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': vite, 'pnpm-lock.yaml': '' }), 'pnpm run dev --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': { ...vite, packageManager: 'yarn@4.5.0' }, 'package-lock.json': '{}' }), 'yarn run dev --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': { scripts: { dev: 'NODE_ENV=x astro dev' } }, 'bun.lock': '' }), 'bun run dev --port $PORT');
  });

  it('says so when the port cannot be passed on, or the app must read it', async () => {
    const several = (await detect({ 'package.json': { scripts: { dev: 'vite & node api.js' } } }))!;
    assert.equal(several.services.web!.command, 'npm run dev');
    assert.match(several.notes.join(), /starts several programs, so add --port \$PORT --strictPort to Vite yourself/);
    const plain = (await detect({ 'package.json': { scripts: { start: 'node server.js' } } }))!;
    assert.equal(plain.services.app!.command, 'npm run start');
    assert.match(plain.notes.join(), /app must listen on the port in the PORT variable/);
  });

  it('writes one service per app of a workspace, installs once at the root, and leaves libraries out', async () => {
    const result = (await detect({
      'package.json': { workspaces: ['apps/*'], scripts: { dev: 'turbo dev' } },
      'pnpm-lock.yaml': '',
      'apps/web/package.json': { scripts: { dev: 'next dev' }, dependencies: { next: '16' } },
      'apps/redis/package.json': { scripts: { dev: 'tsx watch server.ts' }, dependencies: { hono: '4', ioredis: '5' } },
      'packages/ui/package.json': { scripts: { dev: 'tsc --watch' } },
      'node_modules/next/package.json': { scripts: { dev: 'next dev' } },
    }))!;
    assert.deepEqual(Object.keys(result.services), ['redis', 'redis-app', 'web']);
    assert.equal(result.services['redis-app']!.command, 'pnpm run dev');
    assert.match(result.yml, /^setup: \[\{run: pnpm install, if_missing: node_modules\}\]$/m);
    assert.doesNotMatch(result.yml, /^ {4}setup:/m);
  });

  it('gives separate apps their own install, and apps of the same name different service names', async () => {
    const app = { scripts: { dev: 'next dev' } };
    const result = (await detect({ 'web/package.json': app, 'web/yarn.lock': '', 'apps/web/package.json': app, 'my app/package.json': app }))!;
    assert.deepEqual(Object.keys(result.services), ['my-app', 'web', 'web-2']);
    assert.equal(path.basename(result.services['my-app']!.cwd!), 'my app');
    assert.equal(result.services.web!.command, 'yarn run dev');
  });

  it('makes a valid service name of any folder name', async () => {
    const app = { scripts: { dev: 'next dev' } };
    const result = (await detect({
      'apps/api.server/package.json': app, 'apps/my_app/package.json': app, 'apps/my-app/package.json': app, 'apps/2: [x] #y/package.json': app, 'apps/äö/package.json': app, "apps/it's/package.json": app,
    }))!;
    assert.deepEqual(Object.keys(result.services).sort(), ['2-x-y', 'api-server', 'app', 'it-s', 'my-app', 'my-app-2']);
    assert.equal(path.basename(result.services['2-x-y']!.cwd!), '2: [x] #y');
    assert.equal(path.basename(result.services['it-s']!.cwd!), "it's");
  });

  it('gives DATABASE_URL to one database only, and says what to do with the other', async () => {
    const result = (await detect({ 'package.json': { scripts: { dev: 'next dev' }, dependencies: { pg: '8', mysql2: '3' } } }))!;
    assert.equal(result.services.web!.env.DATABASE_URL, '${postgres.database_url}');
    assert.deepEqual(result.services.web!.dependsOn.map((entry) => entry.service), ['postgres', 'mysql']);
    assert.match(result.notes.join(), /give the app \$\{mysql\.database_url\} under the name it reads for MySQL/);
  });

  it('finds nothing in an empty folder, a broken package.json or a library', async () => {
    assert.equal(await detect({}), undefined);
    assert.equal(await detect({ 'package.json': '{' }), undefined);
    assert.equal(await detect({ 'package.json': { scripts: { build: 'tsc' } } }), undefined);
    assert.equal(await detect({ 'package.json': { scripts: 'dev', workspaces: true } }), undefined);
  });
});
