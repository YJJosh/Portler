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
    assert.match(result.yml, /prod:\n {6}command: npm run start\n {6}setup:\n {8}- \{run: npm ci, always: true\}\n {8}- \{run: npm run build, always: true\}/);
  });

  it('passes the port to tools that do not read PORT, in the way each package manager wants', async () => {
    const vite = { scripts: { dev: 'vite' }, devDependencies: { vite: '7' } };
    const commandWith = async (files: Record<string, unknown>) => (await detect(files))!.services.web!.command;
    assert.equal(await commandWith({ 'package.json': vite }), 'npm run dev -- --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': vite, 'pnpm-lock.yaml': '' }), 'pnpm run dev --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': { ...vite, packageManager: 'yarn@4.5.0' }, 'package-lock.json': '{}' }), 'yarn run dev --port $PORT --strictPort');
    assert.equal(await commandWith({ 'package.json': { scripts: { dev: 'NODE_ENV=x astro dev' } }, 'bun.lock': '' }), 'bun run dev --port $PORT');
  });

  it('gives the start script its port too, and installs without a lockfile when there is none', async () => {
    const result = (await detect({ 'package.json': { scripts: { dev: 'astro dev', start: 'astro preview' }, packageManager: 'pnpm@10.0.0' } }))!;
    assert.match(result.yml, /prod:\n {6}command: pnpm run start --port \$PORT\n {6}setup:\n {8}- \{run: pnpm install, always: true\}/);
  });

  it('says so when the script sets a port itself', async () => {
    for (const dev of ['next dev --turbopack --port 3000', 'next dev -p 3000', 'next dev --port=3000', 'PORT=3000 next dev']) {
      assert.match((await detect({ 'package.json': { scripts: { dev } } }))!.notes.join(), /its dev script sets a port itself; remove that/, dev);
    }
    const start = (await detect({ 'package.json': { scripts: { dev: 'vite', start: 'vite preview --port 4173' } } }))!;
    assert.match(start.notes.join(), /its start script sets a port itself/);
    for (const dev of ['next dev --profile', 'vite --port $PORT', 'vite --port ${PORT:-5173}']) {
      const result = (await detect({ 'package.json': { scripts: { dev } } }))!;
      assert.deepEqual([result.notes, result.services.web!.command], [[], 'npm run dev'], dev);
    }
  });

  it('uses the apps in the folders below when the root script only starts those', async () => {
    const apps = {
      'backend/package.json': { scripts: { dev: 'nodemon server.js' }, dependencies: { express: '5', pg: '8' } },
      'frontend/package.json': { scripts: { dev: 'vite' } },
    };
    for (const dev of ['concurrently "npm run dev --prefix backend" "npm run dev --prefix frontend"', 'npm run dev --prefix frontend', 'cd backend && npm run dev', 'turbo dev']) {
      const result = (await detect({ 'package.json': { scripts: { dev } }, ...apps }))!;
      assert.deepEqual(Object.keys(result.services), ['postgres', 'backend', 'frontend'], dev);
    }
  });

  it('keeps a root app next to app folders, whatever else its script does', async () => {
    const client = { 'client/package.json': { scripts: { dev: 'vite' } } };
    const roots: Array<[string, Record<string, string>, string]> = [
      ['next dev', {}, 'web'],
      ['prisma generate && next dev', { next: '16' }, 'web'],
      ['next dev | pino-pretty', { next: '16' }, 'web'],
      ['concurrently "vite" "cd server && npm run dev"', { vite: '7' }, 'web'],
      ['prisma generate && node server.js', { 'socket.io': '4' }, 'app'],
      ['nodemon -w src server.js', {}, 'app'],
      ['nodemon -w src server.js', { express: '5' }, 'app'],
      ['pnpm exec nodemon -w src server.js', {}, 'app'],
      ['next dev --turbo', {}, 'web'],
      ['npm run build --prefix client && node server.js', { express: '5' }, 'app'],
      ['concurrently "node server.js" "npm run dev --prefix client"', { express: '5' }, 'app'],
    ];
    for (const [dev, dependencies, name] of roots) {
      const result = (await detect({ 'package.json': { scripts: { dev }, dependencies }, ...client }))!;
      assert.deepEqual(Object.keys(result.services), [name], dev);
      assert.match(result.notes.join(), /left out client\/: add a service for each one that serves something and that the root dev script does not start/, dev);
    }
    // The root of an Nx repository lists the packages of all its apps.
    for (const dependencies of [{}, { express: '5', next: '16' }]) {
      for (const dev of ['cd client && vite', 'npm run dev -w client', 'pnpm -C client dev', 'pnpm --dir client dev', 'pnpm -r dev', 'yarn workspace client dev', 'nx run-many -t dev', 'npx turbo dev', 'concurrently -k "npm run dev --prefix client"']) {
        const result = (await detect({ 'package.json': { scripts: { dev }, dependencies }, ...client }))!;
        assert.deepEqual(Object.keys(result.services), ['client'], dev);
      }
    }
    for (const dev of ['run-p dev:*', 'npm run dev:next']) {
      const result = (await detect({ 'package.json': { scripts: { dev, 'dev:next': 'next dev' } }, ...client }))!;
      assert.deepEqual(Object.keys(result.services), ['client']);
      assert.match(result.notes.join(), /left out the root package: its dev script seems to start only the others/, dev);
    }
    const quiet = (await detect({ 'package.json': { scripts: { dev: 'turbo dev' } }, ...client }))!;
    assert.deepEqual(quiet.notes, []);
    const socket = (await detect({ 'package.json': { scripts: { dev: 'next dev' } }, 'server/package.json': { scripts: { dev: 'node index.js' }, dependencies: { 'socket.io': '4' } } }))!;
    assert.match(socket.notes.join(), /left out server\//);
  });

  it('says so when the port cannot be passed on, or the app must read it', async () => {
    const several = (await detect({ 'package.json': { scripts: { dev: 'vite & node api.js' } } }))!;
    assert.equal(several.services.web!.command, 'npm run dev');
    assert.match(several.notes.join(), /starts several programs, so add --port \$PORT --strictPort to Vite yourself/);
    for (const dev of ['concurrently "vite" "node api.js"', 'npm-run-all -p vite api']) {
      const quoted = (await detect({ 'package.json': { scripts: { dev } } }))!;
      assert.equal(quoted.services.web!.command, 'npm run dev');
      assert.match(quoted.notes.join(), /starts several programs/);
    }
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

  it('installs a workspace cleanly at the root under --prod, also without a root package.json', async () => {
    const web = { 'apps/web/package.json': { scripts: { dev: 'next dev', build: 'next build', start: 'next start' } } };
    const clean = /^prod: \{setup: \[\{run: pnpm install --frozen-lockfile, always: true\}\]\}$/m;
    for (const files of [{ 'package.json': { packageManager: 'pnpm@10.0.0' } }, {}]) {
      const result = (await detect({ ...files, 'pnpm-workspace.yaml': 'packages: [apps/*]', 'pnpm-lock.yaml': '', ...web }))!;
      assert.match(result.yml, clean);
      assert.match(result.yml, /setup:\n {8}- \{run: pnpm run build, always: true\}\n$/);
      assert.equal(result.services.web!.command, 'pnpm run dev');
    }
    assert.match((await detect({ 'pnpm-workspace.yaml': '', ...web }))!.yml, /^setup: \[\{run: pnpm install, if_missing: node_modules\}\]\nprod: \{setup: \[\{run: pnpm install, always: true\}\]\}$/m);
    assert.match((await detect({ 'package.json': { workspaces: ['apps/*'] }, ...web }))!.yml, /^prod: \{setup: \[\{run: npm install, always: true\}\]\}$/m);
  });

  it('takes the root app when no workspace folder holds an app', async () => {
    const library = { 'packages/ui/package.json': { scripts: { dev: 'vite build --watch' }, devDependencies: { vite: '7' } } };
    for (const workspaces of [false, [], null, {}, { packages: [] }, ['packages/*'], { packages: ['packages/*'] }]) {
      const result = (await detect({ 'package.json': { workspaces, scripts: { dev: 'next dev' } }, ...library }))!;
      assert.deepEqual(Object.keys(result.services), ['web'], JSON.stringify(workspaces));
    }
  });

  it('writes the root app of a workspace next to the others, and names the folders it leaves out', async () => {
    const result = (await detect({
      'package.json': { workspaces: ['apps/*'], scripts: { dev: 'next dev' } },
      'apps/api/package.json': { scripts: { dev: 'tsx server.ts' }, dependencies: { fastify: '5' } },
      'apps/worker/package.json': { scripts: { dev: 'node worker.js' } },
      'packages/ui/package.json': { scripts: { dev: 'tsc --watch' } },
    }))!;
    assert.deepEqual(Object.keys(result.services), ['web', 'api']);
    assert.match(result.notes.join(), /left out apps\/worker\/: add a service/);
  });

  it('starts both parts of a MERN project, and a compiled server with its start script', async () => {
    const result = (await detect({
      'package.json': { scripts: { dev: 'concurrently "npm run dev --prefix server" "npm start --prefix client"' } },
      'server/package.json': { scripts: { dev: 'tsc --watch', start: 'node dist/index.js' }, dependencies: { express: '5' } },
      'client/package.json': { scripts: { start: 'react-scripts start', build: 'react-scripts build' } },
    }))!;
    assert.deepEqual(Object.entries(result.services).map(([name, service]) => [name, service.command]), [['client', 'npm run start'], ['server', 'npm run start']]);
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
    for (const folder of ['2024', '0', '1e3', '-1', 'true', 'False', 'null', '~', '_app', 'example.com', '#x', '$HOME', '${a.b}', '`x`', '"', '&a', '*a', '- a', 'a: b', '@x', '%x', '!x']) {
      const { services } = (await detect({ [`${folder}/package.json`]: app }))!;
      assert.equal(path.basename(Object.values(services)[0]!.cwd!), folder);
    }
    assert.deepEqual(Object.keys((await detect({ [`${'long-name-'.repeat(9)}/package.json`]: app, [`${'long-name-'.repeat(10)}/package.json`]: app }))!.services), ['long-name-long-name-long-name-long-name', 'long-name-long-name-long-name-long-name-2']);
    assert.equal(await detect({ 'a\nb/package.json': app }), undefined);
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
    for (const dev of ['tsc --watch', 'vite build --watch']) assert.equal(await detect({ 'package.json': { workspaces: ['packages/*'], scripts: { dev } } }), undefined, dev);
    assert.equal(await detect({ 'lib/package.json': { scripts: { dev: 'vite build --watch' } } }), undefined);
  });
});
