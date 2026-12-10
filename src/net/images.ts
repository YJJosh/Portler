/**
 * Image names through a registry mirror: `PORTLER_IMAGE_REPLACEMENTS` (JSON), `mirrors: images:` in the user config
 * and in the admin policy. Never in portler.yml: a registry mirror belongs to the machine's network, not to the app.
 * `postgres:18` is `docker.io/library/postgres:18` to Docker, so a rule for `docker.io/` turns it into
 * `artifactory.example.com/docker-remote/library/postgres:18`. Logins for the mirror are Docker's own (`docker login`).
 */
import path from 'node:path';
import { networkLayers, normalizeImageRules, type MirrorRule, type NetworkLayer } from './settings.ts';
import type { CommandRunner } from '../util/exec.ts';
import { containerEngineCommand, engineImage } from '../process/engine.ts';

const IMAGE_RULES_VARIABLE = 'PORTLER_IMAGE_REPLACEMENTS';

/** The name Docker pulls: the registry and, on Docker Hub, `library/` for an official image. */
export function fullImageName(image: string): string {
  const slash = image.indexOf('/');
  const first = slash < 0 ? '' : image.slice(0, slash);
  // A first part with a dot or a port, or `localhost`, is a registry; anything else is on Docker Hub.
  const registry = slash >= 0 && (first.includes('.') || first.includes(':') || first === 'localhost');
  if (registry && !DOCKER_HUB.has(first)) return image;
  const path = registry ? image.slice(slash + 1) : image;
  // As Docker reads it: an official image is under `library/`, however Docker Hub is spelled.
  return path.includes('/') ? `docker.io/${path}` : `docker.io/library/${path}`;
}

const DOCKER_HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);

function envImageRules(env: NodeJS.ProcessEnv): MirrorRule[] {
  const text = env[IMAGE_RULES_VARIABLE]?.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${IMAGE_RULES_VARIABLE} must be a JSON object of image rules, such as {"docker.io/": "artifactory.example.com/docker-remote/"}`);
  }
  return normalizeImageRules(parsed, IMAGE_RULES_VARIABLE);
}

/** The image rules of each place that sets them, in the order of `networkLayers`. */
export function imageRuleLayers(env: NodeJS.ProcessEnv = process.env): NetworkLayer<MirrorRule[]>[] {
  return networkLayers('mirrors', envImageRules(env), (network) => network.images, env);
}

/** Every image rule, first one wins. */
export function imageRules(env: NodeJS.ProcessEnv = process.env): MirrorRule[] {
  return imageRuleLayers(env).flatMap((layer) => layer.value);
}

/** `image` from the mirror the first matching rule names; `image` as written when no rule matches. Callers pull this
 * name and tag it as written, so an image this machine already has (built, loaded) runs as it is. */
export function mirroredImage(image: string, rules: readonly MirrorRule[] = imageRules()): string {
  // A local image ID names no repository at all.
  if (/^sha256:[0-9a-f]{64}$/.test(image)) return image;
  const full = fullImageName(image);
  const rule = rules.find((candidate) => full.startsWith(candidate.from));
  return rule ? `${rule.to}${full.slice(rule.from.length)}` : image;
}

/** A name pinned by digest (`postgres@sha256:…`): Docker cannot tag one, so it cannot take the mirror's copy as written. */
export function pinnedByDigest(image: string): boolean {
  return image.includes('@');
}

/** When a rule names a mirror for `image` and Docker does not have it: pulls it from the mirror and tags it with its own
 * name. True when a rule applies, so the caller can hand the image on (to a cluster with its own runtime). A name pinned
 * by digest is left to the cluster, which pulls it as written. */
export async function pullThroughMirror(image: string, run: CommandRunner, rules: readonly MirrorRule[] = imageRules()): Promise<boolean> {
  const mirrored = mirroredImage(image, rules);
  if (mirrored === image || pinnedByDigest(image)) return false;
  const engine = containerEngineCommand();
  const own = engineImage(image);
  if ((await run(engine, ['image', 'inspect', own])).code === 0) return true;
  for (const args of [['pull', mirrored], ['tag', mirrored, own]]) {
    const result = await run(engine, args);
    if (result.code !== 0) throw new Error(`${path.basename(engine)} ${args.join(' ')} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return true;
}
