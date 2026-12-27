/** Finds the JavaScript apps in a folder and writes a portler.yml for them (`portler init`). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { isObject } from '../util/guards.ts';

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

interface Framework {
  label: string;
  port: number;
  /** Arguments that make it listen on $PORT; none when it reads PORT itself. */
  portArgs?: string;
}

// By the program the dev script starts.
const FRAMEWORKS: Record<string, Framework> = {
  next: { label: 'Next.js', port: 3000 },
  nuxt: { label: 'Nuxt', port: 3000 },
  vite: { label: 'Vite', port: 5173, portArgs: '--port $PORT --strictPort' },
  astro: { label: 'Astro', port: 4321, portArgs: '--port $PORT' },
  'react-router': { label: 'React Router', port: 5173, portArgs: '--port $PORT' },
};
const SERVER_PACKAGES = ['express', 'fastify', 'hono', 'koa', '@nestjs/core', 'elysia'];

const DATABASES = [
  { service: 'postgres', preset: 'postgres@18', label: 'PostgreSQL', key: 'DATABASE_URL', value: 'postgres.database_url', packages: ['pg', 'postgres', '@prisma/adapter-pg'] },
  { service: 'mysql', preset: 'mysql@8.4', label: 'MySQL', key: 'DATABASE_URL', value: 'mysql.database_url', packages: ['mysql', 'mysql2'] },
  { service: 'redis', preset: 'redis@8', label: 'Redis', key: 'REDIS_URL', value: 'redis.redis_url', packages: ['redis', 'ioredis', 'bullmq'] },
];
// Names portler.yml refuses, and the database services above.
const TAKEN_NAMES = ['docker', 'k8s', 'self', 'env', 'portler', 'proxy', ...DATABASES.map((database) => database.service)];

interface Package {
  /** Relative to the project folder, `.` for the folder itself. */
  dir: string;
  scripts: Record<string, string>;
  packages: Set<string>;
  packageManager?: PackageManager;
  workspaces: boolean;
}

interface App {
  name: string;
  pkg: Package;
  manager: PackageManager;
  script: 'dev' | 'start';
  framework?: Framework;
  /** False when the port arguments cannot be appended, because the script starts more than one program. */
  portArgsFit: boolean;
}

export interface Detected {
  yml: string;
  /** What was found, for the message `init` prints. */
  found: string[];
  notes: string[];
}

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

function strings(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

async function lockfileManager(dir: string): Promise<PackageManager | undefined> {
  const files: Array<[string, PackageManager]> = [
    ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'],
  ];
  for (const [file, manager] of files) if (await exists(path.join(dir, file))) return manager;
  return undefined;
}

async function readPackage(root: string, dir: string): Promise<Package | undefined> {
  const folder = path.join(root, dir);
  const text = await fs.readFile(path.join(folder, 'package.json'), 'utf8').catch(() => undefined);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(json)) return undefined;
  const declared = typeof json.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(json.packageManager)?.[1] : undefined;
  return {
    dir,
    scripts: strings(json.scripts),
    packages: new Set([...Object.keys(strings(json.dependencies)), ...Object.keys(strings(json.devDependencies))]),
    packageManager: (declared as PackageManager | undefined) ?? (await lockfileManager(folder)),
    workspaces: json.workspaces !== undefined || (await exists(path.join(folder, 'pnpm-workspace.yaml'))),
  };
}

function toApp(pkg: Package, rootManager: PackageManager | undefined): App | undefined {
  const script = pkg.scripts.dev ? 'dev' : pkg.scripts.start ? 'start' : undefined;
  if (!script) return undefined;
  const words = pkg.scripts[script]!.split(/[\s;&|]+/);
  const program = words.find((word) => Object.hasOwn(FRAMEWORKS, word));
  return {
    name: '',
    pkg,
    manager: pkg.packageManager ?? rootManager ?? 'npm',
    script,
    framework: program === undefined ? undefined : FRAMEWORKS[program],
    portArgsFit: !/[;&|]/.test(pkg.scripts[script]!) && !words.includes('concurrently'),
  };
}

/** Folders that may hold one app each: directly below the root, and one deeper in the usual workspace folders. */
async function appFolders(root: string): Promise<string[]> {
  const below = async (dir: string): Promise<string[]> => {
    const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => path.posix.join(dir, entry.name))
      .sort();
  };
  return [...(await below('.')), ...(await below('apps')), ...(await below('packages'))];
}

/** A folder name as a service name. Only `-` separates words: `my_app` and `my-app` would share one PORTLER_MY_APP_* prefix. */
function serviceName(folder: string): string {
  return folder.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

function nameApps(apps: App[]): void {
  const used = new Set<string>();
  for (const app of apps) {
    const folder = app.pkg.dir === '.' ? (app.framework ? 'web' : 'app') : serviceName(path.basename(app.pkg.dir));
    const base = TAKEN_NAMES.includes(folder) ? `${folder}-app` : folder;
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base}-${n}`;
    used.add(name);
    app.name = name;
  }
}

function command(app: App): string {
  const run = `${app.manager} run ${app.script}`;
  const args = app.portArgsFit ? app.framework?.portArgs : undefined;
  if (!args) return run;
  // npm keeps arguments that start with a dash for itself unless `--` comes first; the others pass them on.
  return `${run} ${app.manager === 'npm' ? '-- ' : ''}${args}`;
}

const CLEAN_INSTALL: Record<PackageManager, string> = {
  npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install', bun: 'bun install --frozen-lockfile',
};

const quote = (value: string): string => (/^[A-Za-z0-9._/-]+$/.test(value) ? value : `'${value.replaceAll("'", "''")}'`);

/** A portler.yml for the apps in `root`, or undefined when it holds none this function knows. */
export async function detectProject(root: string): Promise<Detected | undefined> {
  const rootPackage = await readPackage(root, '.');
  const own = rootPackage && !rootPackage.workspaces ? toApp(rootPackage, undefined) : undefined;
  const apps: App[] = own ? [own] : [];
  if (!own) {
    for (const dir of await appFolders(root)) {
      const pkg = await readPackage(root, dir);
      const app = pkg && toApp(pkg, rootPackage?.packageManager);
      // A library has a dev script too (`tsc --watch`): only what serves something is a service.
      if (app && (app.framework || SERVER_PACKAGES.some((name) => app.pkg.packages.has(name)))) apps.push(app);
    }
  }
  if (apps.length === 0) return undefined;
  nameApps(apps);

  const databases = DATABASES.filter((database) => apps.some((app) => database.packages.some((name) => app.pkg.packages.has(name))));
  const manager = rootPackage?.packageManager ?? 'npm';
  const found = [
    ...apps.map((app) => `${app.framework?.label ?? 'Node.js'} app${app.pkg.dir === '.' ? '' : ` in ${app.pkg.dir}/`}`),
    ...databases.map((database) => `${database.label} client`),
  ];
  const notes: string[] = [];
  const lines = [
    '# Written by `portler init` from the package.json files here. Check it, then run `portler up`.',
    '# Every key: https://yjjosh.github.io/Portler/reference/configuration',
  ];
  if (rootPackage?.workspaces) lines.push(`setup: [{run: ${manager} install, if_missing: node_modules}]`);
  lines.push('', 'services:');
  for (const database of databases) {
    lines.push(`  ${database.service}:`, `    use: ${database.preset}   # built-in preset, runs in Docker`, '');
  }
  for (const app of apps) {
    const mine = databases.filter((database) => database.packages.some((name) => app.pkg.packages.has(name)));
    lines.push(`  ${app.name}:`, `    command: ${command(app)}`);
    if (app.pkg.dir !== '.') lines.push(`    cwd: ${quote(app.pkg.dir)}`);
    lines.push(`    port: ${app.framework?.port ?? 3000}   # in a container; on this machine Portler picks a free port`, '    port_env: PORT');
    if (!rootPackage?.workspaces) lines.push(`    setup: [{run: ${app.manager} install, if_missing: node_modules}]`);
    if (mine.length > 0) {
      lines.push(`    depends_on: [${mine.map((database) => database.service).join(', ')}]`, '    env:');
      const keys = new Map<string, string>();
      for (const database of mine) {
        const taken = keys.get(database.key);
        if (taken === undefined) {
          keys.set(database.key, database.label);
          lines.push(`      ${database.key}: \${${database.value}}`);
        } else {
          notes.push(`${app.name}: ${database.key} is the ${taken} one; give the app \${${database.value}} under the name it reads for ${database.label}`);
        }
      }
    }
    if (app.script === 'dev' && app.pkg.scripts.start) {
      const build = app.pkg.scripts.build ? [`${app.manager} run build`] : [];
      const install = rootPackage?.workspaces ? [] : [CLEAN_INSTALL[app.manager]];
      lines.push('    prod:', `      command: ${app.manager} run start`);
      if (install.length + build.length > 0) lines.push(`      setup: [${[...install, ...build].join(', ')}]`);
    }
    lines.push('');
    if (app.framework?.portArgs && !app.portArgsFit) {
      notes.push(`${app.name}: its ${app.script} script starts several programs, so add ${app.framework.portArgs} to ${app.framework.label} yourself`);
    }
    if (!app.framework) notes.push(`${app.name}: the app must listen on the port in the PORT variable`);
  }
  return { yml: `${lines.join('\n').trimEnd()}\n`, found, notes };
}
