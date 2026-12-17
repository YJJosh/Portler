import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadBaseEnv } from '../config/index.ts';
import { caBundle, trustedCertificates } from '../net/ca.ts';
import { authorizationHeader, loginFor } from '../net/mirrors.ts';
import { isLoopbackHost, proxyEnv, proxyVariableSource } from '../net/proxy.ts';
import { currentPolicy } from '../net/settings.ts';
import { APT_CA_SECRET, APT_LOGIN_SECRET, CA_SECRET, DOWNLOAD_FAILED, generatedDockerfilePath, INSTALL_END, INSTALL_START, loginSecret, type ImageNetwork } from '../runtime/dockerfile.ts';
import { buildGeneratedEnv, exportEnvReader, resolveEnvValue, serviceViewer } from '../env/index.ts';
import { runStreaming } from './exec.ts';
import { maskUrlCredentials } from '../util/url-credentials.ts';
import { projectStatePath } from '../state/index.ts';
import { containerEngine, containerEngineCommand } from '../process/engine.ts';
import type { Assignments, EnvMap, PortlerConfig, ServiceConfig } from '../types/index.ts';

/** `env` holds the build arg values: docker reads `--build-arg NAME` from it, so they stay off the command line. */
function dockerBuildArgs(config: PortlerConfig, service: ServiceConfig, assignments: Assignments, baseEnv: EnvMap): { args: string[]; env: EnvMap } | undefined {
  const docker = service.docker;
  const build = docker?.build;
  if (!docker || !build) return undefined;

  const args = ['build', '-t', docker.image];

  if (build.dockerfile) {
    const dockerfilePath = path.isAbsolute(build.dockerfile)
      ? build.dockerfile
      : path.resolve(config.projectDir, build.context, build.dockerfile);
    args.push('-f', dockerfilePath);
  }
  if (build.target) args.push('--target', build.target);

  // Build args resolve as the image runs: in the cluster, with the same exports as its env.
  const resolveOptions = { config, viewer: serviceViewer(config, service), self: service.name,
    exportEnv: exportEnvReader(config, baseEnv, buildGeneratedEnv(assignments, config), assignments) };
  const env: EnvMap = {};
  for (const [key, value] of Object.entries(build.args)) {
    args.push('--build-arg', key);
    env[key] = resolveEnvValue(value, assignments, { ...resolveOptions, envValue: true });
  }

  args.push(path.resolve(config.projectDir, build.context));

  return { args, env };
}

/** Docker's predefined proxy build args (docs.docker.com/build/building/variables): passed by name, so the value
 * comes from this environment and never shows in a process list, and Docker keeps them out of the image history. */
const PROXY_ARGS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'];

/** The proxy build args. Docker fills one Portler leaves out from its own config (`proxies` in ~/.docker/config.json),
 * so under a policy that locks the proxy each one it does not set goes in empty, and the build gets nothing else. */
function proxyBuildArgs(env: NodeJS.ProcessEnv, locked: boolean): string[] {
  const args = PROXY_ARGS.flatMap((name) => (env[name]?.trim() ? ['--build-arg', name] : locked ? ['--build-arg', `${name}=`] : []));
  // Docker's config can also name an FTP proxy, which Portler never sets.
  return locked ? [...args, '--build-arg', 'FTP_PROXY=', '--build-arg', 'ftp_proxy='] : args;
}

/** A proxy on this machine's loopback is not reachable from inside a build container. */
function loopbackProxy(env: NodeJS.ProcessEnv): { name: string; url: URL } | undefined {
  for (const name of PROXY_ARGS.filter((key) => !/no_proxy/i.test(key))) {
    const value = env[name]?.trim();
    if (!value) continue;
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
      if (isLoopbackHost(url.hostname)) return { name, url };
    } catch {
      // Not a URL: Docker passes it on as it is.
    }
  }
  return undefined;
}

/** Why a build cannot use a proxy on this machine, and what to use. Docker Desktop (macOS, Windows) reaches this
 * machine as host.docker.internal, from a build too; Docker Engine on Linux has no such name in a build. */
export function loopbackProxyHint(source: string, url: URL, platform: NodeJS.Platform = process.platform, engine = containerEngine()): string {
  const hint = `${source} points at this machine, which a Docker build cannot reach; use an address the build container can reach`;
  if (engine !== 'docker' || (platform !== 'darwin' && platform !== 'win32')) return hint;
  // Scheme, name and port only: no login in a warning.
  return `${hint}, such as ${url.protocol}//host.docker.internal${url.port ? `:${url.port}` : ''} with Docker Desktop`;
}

interface BuildSecrets {
  args: string[];
  /** The logins, each a curl config in a variable that `--secret id=…,env=…` reads: never on disk. */
  env: Record<string, string>;
  cleanup: () => Promise<void>;
}

const NO_SECRETS: BuildSecrets = { args: [], env: {}, cleanup: async () => {} };

/** The BuildKit secrets a generated build mounts. Only the CA goes through a file, which is no secret: one an
 * interrupted build leaves behind does no harm. */
export async function buildSecrets(network: ImageNetwork | undefined): Promise<BuildSecrets> {
  if (!network || (network.caFiles.length === 0 && network.loginHosts.length === 0 && network.apt.length === 0)) return NO_SECRETS;
  const args: string[] = [];
  const env: Record<string, string> = {};
  // One curl config per host, holding only that host's login.
  for (const [index, host] of network.loginHosts.entries()) {
    const login = loginFor(host);
    if (!login) throw new Error(`the login for ${host} is gone since the Dockerfile was written; run the command again`);
    const variable = `PORTLER_BUILD_LOGIN_${index}`;
    env[variable] = `header = "${`Authorization: ${authorizationHeader(login, host)}`.replace(/[\\"]/g, '\\$&')}"\n`;
    args.push('--secret', `id=${loginSecret(index)},env=${variable}`);
  }
  // apt's auth.conf, one line per mirror host.
  if (network.aptLoginHosts.length > 0) {
    env.PORTLER_BUILD_APT_LOGIN = network.aptLoginHosts
      .map((host) => {
        const login = loginFor(host);
        if (!login?.username) throw new Error(`the login for ${host} is gone since the Dockerfile was written; run the command again`);
        return `machine ${host} login ${login.username} password ${login.password}\n`;
      })
      .join('');
    args.push('--secret', `id=${APT_LOGIN_SECRET},env=PORTLER_BUILD_APT_LOGIN`);
  }
  const aptHttps = network.apt.some(({ to }) => to.startsWith('https:'));
  if (network.caFiles.length === 0 && !aptHttps) return { args, env, cleanup: async () => {} };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-build-'));
  if (network.caFiles.length > 0) {
    const file = path.join(dir, 'ca.pem');
    await fs.writeFile(file, caBundle(network.caFiles));
    args.unshift('--secret', `id=${CA_SECRET},src=${file}`);
  }
  // Every CA this machine trusts, for apt before the image has a CA store.
  if (aptHttps) {
    const file = path.join(dir, 'apt-ca.pem');
    await fs.writeFile(file, `${trustedCertificates().join('\n')}\n`);
    args.unshift('--secret', `id=${APT_CA_SECRET},src=${file}`);
  }
  return { args, env, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

/** For a generated build that failed on a runtime download: which tool, and curl's last error line before that, so the
 * cause ends the output instead of hiding among docker's copies of the RUN script. The proxy hint comes again. */
/** A line with an install script in it, as Docker prints a failed step several times (its line breaks as `\n`), with
 * each script as one short note. A line without both markers is printed as it is. */
export function installScriptNote(line: string, dockerfile: string): string {
  if (!line.includes(INSTALL_START) || !line.includes(INSTALL_END)) return line;
  const start = INSTALL_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const end = INSTALL_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return line.replace(new RegExp(`${start} (\\S+) (\\S+?)(?:\\\\n|\\n).*?${end}`, 'g'), (_, tool: string, version: string) => `[install script for ${tool} ${version}, see ${dockerfile}]`);
}

export function downloadFailure(output: string, serviceName: string, proxyHint: string | undefined): string | undefined {
  // BuildKit prefixes each line with its step and time ("#7 0.300 ").
  // Progress lines end in a bare \r.
  const lines = output.split(/\r\n|\r|\n/).map((line) => line.replace(/^#\d+ (?:\d+(?:\.\d+)? )?/, '').trim());
  const at = lines.findLastIndex((line) => line.startsWith(`${DOWNLOAD_FAILED} `));
  if (at < 0) return undefined;
  const what = lines[at]!.slice(DOWNLOAD_FAILED.length + 1);
  const cause = lines.slice(0, at).findLast((line) => /^curl: \(\d+\)/.test(line));
  // curl names the proxy it could not use, login and all.
  return `the image build for ${serviceName} could not download ${maskUrlCredentials(what)}${cause ? `: ${maskUrlCredentials(cause)}` : ''}${proxyHint ? `. ${proxyHint}` : ''}`;
}

export async function buildServiceImages(
  config: PortlerConfig,
  selectedNames: string[],
  assignments: Assignments,
  signal?: AbortSignal,
  loadedBaseEnv?: EnvMap,
  /** What writeGeneratedDockerfiles returned: each generated build's CA files and login hosts. */
  networks?: ReadonlyMap<string, ImageNetwork>,
  /** A plain build's environment, as the service shell would build it with (dockerHostEnv); else this process's. */
  hostEnvs?: ReadonlyMap<string, EnvMap>,
): Promise<string[]> {
  const builtImages: string[] = [];
  const baseEnv = loadedBaseEnv ?? (selectedNames.some((name) => config.services[name]?.docker?.build) ? await loadBaseEnv(config) : {});

  for (const serviceName of selectedNames) {
    const service = config.services[serviceName]!;
    const build = dockerBuildArgs(config, service, assignments, baseEnv);
    if (!build) continue;

    process.stdout.write(`[portler] building image ${service.docker!.image} for ${serviceName}...\n`);
    const generated = service.docker!.build!.generated === true;
    // A generated build keeps env files out with <Dockerfile>.dockerignore, which only BuildKit reads: without
    // BuildKit the build fails instead of copying them in.
    // The proxy the downloads use (policy, environment, user config) replaces the environment's, in both spellings
    // (apt reads only `http_proxy`, curl never `HTTP_PROXY`), so `--build-arg HTTPS_PROXY` passes it by name.
    const secrets = generated ? await buildSecrets(networks?.get(serviceName)) : NO_SECRETS;
    const proxied = generated ? proxyEnv() : undefined;
    const env = proxied
      ? { ...proxied, ...build.env, ...secrets.env, DOCKER_BUILDKIT: '1' }
      : { ...(hostEnvs?.get(serviceName) ?? process.env), ...build.env };
    const args = build.args;
    const loopback = proxied ? loopbackProxy(env) : undefined;
    const proxyHint = loopback ? loopbackProxyHint(proxyVariableSource(loopback.name, proxied!), loopback.url) : undefined;
    try {
      if (proxied) {
        if (proxyHint) process.stderr.write(`[portler] warning: ${proxyHint}\n`);
        // Before the context, which docker build takes last.
        args.splice(args.length - 1, 0, ...proxyBuildArgs(env, currentPolicy()?.locked.has('proxy') === true), ...secrets.args);
      }
      const explain = generated ? (output: string) => downloadFailure(output, serviceName, proxyHint) : undefined;
      const dockerfile = path.relative(config.projectDir, generatedDockerfilePath(config.projectDir, serviceName));
      // Only Portler's own Dockerfile: the output of a project's own build is printed as it comes.
      const rewrite = generated ? (line: string) => installScriptNote(line, dockerfile) : undefined;
      const rawLog = generated ? projectStatePath(config.projectDir, 'build', `${serviceName}.build.log`) : undefined;
      try {
        await runStreaming(containerEngineCommand(), args, serviceName, config.projectDir, signal, env, explain, rewrite, rawLog);
      } catch (error) {
        if (rawLog === undefined || signal?.aborted || !(error instanceof Error)) throw error;
        throw new Error(`${error.message}. Docker's whole output, as it printed it: ${path.relative(config.projectDir, rawLog)}`);
      }
    } finally {
      await secrets.cleanup();
    }
    builtImages.push(service.docker!.image);
  }

  return builtImages;
}
