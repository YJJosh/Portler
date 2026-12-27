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
  'react-scripts': { label: 'Create React App', port: 3000 },
};
/** What these programs do besides serving: `vite build --watch` is a library's dev script. */
const NOT_SERVING = ['build', 'check', 'generate', 'info', 'lint', 'optimize', 'prepare', 'sync', 'test', 'typecheck', 'typegen'];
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
  /** Whether the lockfile of its package manager lies next to it, which a clean install needs. */
  locked: boolean;
  /** Whether it lists workspace folders. */
  workspaces: boolean;
}

interface App {
  name: string;
  pkg: Package;
  manager: PackageManager;
  script: 'dev' | 'start';
  framework?: Framework;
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
  const lockfile = await lockfileManager(folder);
  const declared = typeof json.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(json.packageManager)?.[1] : undefined;
  return {
    dir,
    scripts: strings(json.scripts),
    packages: new Set([...Object.keys(strings(json.dependencies)), ...Object.keys(strings(json.devDependencies))]),
    packageManager: (declared as PackageManager | undefined) ?? lockfile,
    locked: lockfile !== undefined && (declared === undefined || declared === lockfile),
    workspaces: [json.workspaces, isObject(json.workspaces) && json.workspaces.packages].some((list) => Array.isArray(list) && list.length > 0),
  };
}

/** The framework whose program a script starts. */
function frameworkOf(script: string): Framework | undefined {
  const program = script.split(/[\s;&|"']+/).find((word, index, words) => Object.hasOwn(FRAMEWORKS, word) && !NOT_SERVING.includes(words[index + 1] ?? ''));
  return program === undefined ? undefined : FRAMEWORKS[program];
}

const startsSeveral = (script: string): boolean => /[;&|]|\b(concurrently|npm-run-all|run-p|run-s)\b/.test(script);
const setsPort = (script: string): boolean => /(^|\s)(-p|--port)[\s=]*\d|\bPORT=\d/.test(script);
const passesPort = (script: string): boolean => /\$\{?PORT\b/.test(script);
/** Whether a script runs something in another folder: `cd web && ...`, `--prefix web`, `turbo dev`. */
const leavesFolder = (script: string): boolean =>
  /(^|[\s"'])(turbo|nx|lerna|cd|--prefix|--filter|--workspaces?|--cwd|--dir)\b|\bnpm\b[^;&|]*\s-ws?\b|\bpnpm\b[^;&|]*\s-[CFr]\b|\byarn workspaces?\b/.test(script);

/** Whether a script only compiles, like a library's `tsc --watch`. */
const onlyBuilds = (script: string): boolean =>
  !startsSeveral(script) && (/^\s*(tsc|tsup|tsdown|unbuild|rollup)\b/.test(script) || (!frameworkOf(script) && Object.hasOwn(FRAMEWORKS, script.trim().split(/\s+/)[0]!)));

function toApp(pkg: Package, rootManager: PackageManager | undefined): App | undefined {
  const script = (['dev', 'start'] as const).find((name) => pkg.scripts[name] && !onlyBuilds(pkg.scripts[name]));
  if (!script) return undefined;
  return { name: '', pkg, manager: pkg.packageManager ?? rootManager ?? 'npm', script, framework: frameworkOf(pkg.scripts[script]!) };
}

const isServer = (app: App): boolean => SERVER_PACKAGES.some((name) => app.pkg.packages.has(name));

/** The programs a script runs in its own folder, each with its arguments. */
const ownPrograms = (app: App): string[] =>
  app.pkg.scripts[app.script]!.split(/[;|"']|(?<!&)&(?!&)/).flatMap((chain) => {
    const programs = chain.split('&&');
    const cd = programs.findIndex((program) => /^\s*cd\b/.test(program));
    return cd === -1 ? programs : programs.slice(0, cd);
  }).filter((program) => !leavesFolder(program) && !/^\s*(concurrently\b.*)?$/.test(program));

/** Whether the root package is no app of its own: its script only starts the apps in the folders below. */
function onlyStartsOthers(app: App): boolean {
  const own = ownPrograms(app);
  // A root with the packages of all its apps is a server only when it runs something itself.
  if (own.length > 0 && isServer(app)) return false;
  if (own.some((program) => frameworkOf(program) || /\b(node|nodemon|tsx|ts-node)\s/.test(program))) return false;
  const text = app.pkg.scripts[app.script]!;
  return leavesFolder(text) || /\b(concurrently|npm-run-all|run-p|run-s)\b|\b(npm|pnpm|yarn|bun) run\b/.test(text);
}

/** Folders that may hold one app each: directly below the root, and one deeper in the usual workspace folders. */
async function appFolders(root: string): Promise<string[]> {
  const below = async (dir: string): Promise<string[]> => {
    const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && !/\p{Cc}/u.test(entry.name))
      .map((entry) => path.posix.join(dir, entry.name))
      .sort();
  };
  return [...(await below('.')), ...(await below('apps')), ...(await below('packages'))];
}

/** A folder name as a service name. Only `-` separates words: `my_app` and `my-app` would share one PORTLER_MY_APP_* prefix. */
function serviceName(folder: string): string {
  return folder.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'app';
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

function command(app: App, script: 'dev' | 'start'): string {
  const text = app.pkg.scripts[script]!;
  const run = `${app.manager} run ${script}`;
  const args = startsSeveral(text) || passesPort(text) ? undefined : frameworkOf(text)?.portArgs;
  if (!args) return run;
  // npm keeps arguments that start with a dash for itself unless `--` comes first; the others pass them on.
  return `${run} ${app.manager === 'npm' ? '-- ' : ''}${args}`;
}

/** What the user still has to change for the app to listen on the port Portler gives it. */
function portNotes(app: App): string[] {
  const notes: string[] = [];
  for (const script of hasProduction(app) ? (['dev', 'start'] as const) : [app.script]) {
    const text = app.pkg.scripts[script]!;
    if (passesPort(text)) continue;
    const framework = frameworkOf(text);
    if (setsPort(text)) {
      notes.push(`${app.name}: its ${script} script sets a port itself; remove that, so the app listens on the port in the PORT variable`);
    } else if (framework?.portArgs && startsSeveral(text)) {
      notes.push(`${app.name}: its ${script} script starts several programs, so add ${framework.portArgs} to ${framework.label} yourself`);
    } else if (!framework && script === app.script) {
      notes.push(`${app.name}: the app must listen on the port in the PORT variable`);
    }
  }
  return notes;
}

const CLEAN_INSTALL: Record<PackageManager, string> = {
  npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install', bun: 'bun install --frozen-lockfile',
};

// A clean install fails without a lockfile.
const install = (manager: PackageManager, locked: boolean): string => (locked ? CLEAN_INSTALL[manager] : `${manager} install`);
const hasProduction = (app: App): boolean => app.script === 'dev' && Boolean(app.pkg.scripts.start);

// Always quoted: a folder may be called `2024`, `true` or `null`.
const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/** A portler.yml for the apps in `root`, or undefined when it holds none this function knows. */
export async function detectProject(root: string): Promise<Detected | undefined> {
  const rootPackage = await readPackage(root, '.');
  const rootLockfile = await lockfileManager(root);
  const pnpmWorkspace = await exists(path.join(root, 'pnpm-workspace.yaml'));
  const workspace = rootPackage?.workspaces === true || pnpmWorkspace;
  const rootManager = rootPackage?.packageManager ?? rootLockfile ?? (pnpmWorkspace ? 'pnpm' : undefined);
  const own = rootPackage && toApp(rootPackage, rootManager);
  const below: App[] = [];
  const unknown: App[] = [];
  for (const dir of await appFolders(root)) {
    const pkg = await readPackage(root, dir);
    const app = pkg && toApp(pkg, rootManager);
    if (app) (app.framework || isServer(app) ? below : unknown).push(app);
  }

  const notes: string[] = [];
  const list = (left: App[]): string => left.map((app) => `${app.pkg.dir}/`).join(', ');
  let apps: App[];
  if (own && (below.length === 0 || (!workspace && !onlyStartsOthers(own)))) {
    // Folders below an app may be examples or parts its own script starts.
    apps = [own];
    const left = [...below, ...unknown];
    if (left.length > 0) notes.push(`left out ${list(left)}: add a service for each one that serves something and that the root ${own.script} script does not start`);
  } else {
    const rootServes = own && workspace && !onlyStartsOthers(own) && (own.framework || isServer(own));
    apps = rootServes ? [own, ...below] : below;
    if (own && !rootServes && !leavesFolder(own.pkg.scripts[own.script]!)) {
      notes.push(`left out the root package: its ${own.script} script seems to start only the others; add a service if it is an app itself`);
    }
    if (apps.length > 0 && unknown.length > 0) notes.push(`left out ${list(unknown)}: add a service for each one that serves something`);
  }
  if (apps.length === 0) return undefined;
  nameApps(apps);

  const databases = DATABASES.filter((database) => apps.some((app) => database.packages.some((name) => app.pkg.packages.has(name))));
  const manager = rootManager ?? 'npm';
  const found = [
    ...apps.map((app) => `${app.framework?.label ?? 'Node.js'} app${app.pkg.dir === '.' ? '' : ` in ${app.pkg.dir}/`}`),
    ...databases.map((database) => `${database.label} client`),
  ];
  const lines = [
    '# Written by `portler init` from the package.json files here. Check it, then run `portler up`.',
    '# Every key: https://yjjosh.github.io/Portler/reference/configuration',
  ];
  if (workspace) {
    lines.push(`setup: [{run: ${manager} install, if_missing: node_modules}]`);
    if (apps.some(hasProduction)) lines.push(`prod: {setup: [{run: ${install(manager, rootLockfile === manager)}, always: true}]}`);
  }
  lines.push('', 'services:');
  for (const database of databases) {
    lines.push(`  ${database.service}:`, `    use: ${database.preset}   # built-in preset, runs in Docker`, '');
  }
  for (const app of apps) {
    const mine = databases.filter((database) => database.packages.some((name) => app.pkg.packages.has(name)));
    lines.push(`  ${app.name}:`, `    command: ${command(app, app.script)}`);
    if (app.pkg.dir !== '.') lines.push(`    cwd: ${quote(app.pkg.dir)}`);
    lines.push(`    port: ${app.framework?.port ?? 3000}   # in a container; on this machine Portler picks a free port`, '    port_env: PORT');
    if (!workspace) lines.push(`    setup: [{run: ${app.manager} install, if_missing: node_modules}]`);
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
    if (hasProduction(app)) {
      const steps: string[] = [];
      if (!workspace) steps.push(install(app.manager, app.pkg.locked));
      if (app.pkg.scripts.build) steps.push(`${app.manager} run build`);
      lines.push('    prod:', `      command: ${command(app, 'start')}`);
      // A plain step runs once per checkout, so a second deploy would serve the old build.
      if (steps.length > 0) lines.push('      setup:', ...steps.map((step) => `        - {run: ${step}, always: true}`));
    }
    lines.push('');
    notes.push(...portNotes(app));
  }
  return { yml: `${lines.join('\n').trimEnd()}\n`, found, notes };
}
