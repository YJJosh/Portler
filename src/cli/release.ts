// Shared release-manifest loading and image pinning for `compose render` and `k8s render --prod/--release`.
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertReleaseMinVersion,
  loadReleaseManifest,
  releaseProjectName,
  verifyPortlerConfigSha256,
  type ReleaseManifest,
} from '../compose/index.ts';
import { findConfigFile, loadConfig, loadConfigFromText, withReleaseVolumeRoot } from '../config/index.ts';
import { ConfigNotFoundError } from '../config/loader.ts';
import { defaultDockerContainer } from '../config/naming.ts';
import { ownBuild } from '../config/docker.ts';
import { didYouMean } from '../util/suggest.ts';
import type { DockerConfig, PortlerConfig, ServiceConfig } from '../types/index.ts';
import { noCommandForImage } from './services.ts';
import { UsageError } from './args.ts';

export interface LoadedRenderInput {
  config: PortlerConfig;
  release?: ReleaseManifest;
  releaseLabel?: string;
  embeddedRelease: boolean;
  warnings: string[];
}

async function resolveExternalReleaseConfig(
  cwd: string,
  explicitFile: string | undefined,
  manifestPath: string | undefined,
): Promise<string> {
  if (explicitFile !== undefined) return findConfigFile(cwd, explicitFile);
  if (manifestPath !== undefined) {
    // By real path, so a link inside the folder cannot lead out of it. A path that is not a file in this folder
    // (often one relative to the repository root) falls back to ./portler.yml, which portler.sha256 still verifies.
    const resolved = await fs.realpath(path.resolve(cwd, manifestPath)).catch(() => undefined);
    const relative = resolved === undefined ? undefined : path.relative(await fs.realpath(cwd), resolved);
    const inside = relative !== undefined && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    if (inside && (await fs.stat(resolved!)).isFile()) return resolved!;
  }
  // Run in the folder above, the --release path would name another file: no hint to move there.
  return findConfigFile(cwd).catch((error: unknown) => {
    throw error instanceof ConfigNotFoundError ? new Error(error.fact) : error;
  });
}

/** Loads either a verified `--release` manifest or a local `portler.yml` without reading `PORTLER_VOLUME_SET`. */
export async function loadRenderInput(
  options: { release?: string; file?: string; volumeSet?: string },
  cwd = process.cwd(),
): Promise<LoadedRenderInput> {
  const warnings: string[] = [];

  if (options.release !== undefined) {
    const loaded = await loadReleaseManifest(options.release, cwd);
    const release = loaded.manifest;
    const releaseLabel = path.basename(loaded.path);
    assertReleaseMinVersion(release);

    if (release.portler.config !== undefined) {
      if (options.file !== undefined) {
        throw new UsageError(`--file cannot be combined with --release "${releaseLabel}" because the release manifest already embeds portler.config`);
      }
      const releaseDir = path.dirname(loaded.path);
      const virtualPath = path.resolve(releaseDir, release.portler.path ?? 'portler.yml');
      const config = await loadConfigFromText(release.portler.config, virtualPath, releaseDir, {
        volumeSet: options.volumeSet,
        volumeSetEnv: false,
        allowFilePresets: false,
      });
      return { config: { ...withReleaseVolumeRoot(config), releaseScope: config.name ?? releaseProjectName(release.name) }, release, releaseLabel, embeddedRelease: true, warnings };
    }

    const filePath = await resolveExternalReleaseConfig(cwd, options.file, release.portler.path);
    const rawBytes = await fs.readFile(filePath);
    if (release.portler.sha256 !== undefined) {
      verifyPortlerConfigSha256(rawBytes, release.portler.sha256, path.basename(filePath));
    } else {
      warnings.push(
        `release manifest "${releaseLabel}" has no portler.sha256; "${path.basename(filePath)}" was not hash-verified.`,
      );
    }
    let rawText: string;
    try {
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    } catch {
      throw new Error(`${path.basename(filePath)} is not valid UTF-8`);
    }
    const config = await loadConfigFromText(rawText, filePath, cwd, {
      volumeSet: options.volumeSet,
      volumeSetEnv: false,
      // portler.sha256 covers portler.yml only, not the preset files it points to.
      allowFilePresets: release.portler.sha256 === undefined,
    });
    return { config: { ...withReleaseVolumeRoot(config), releaseScope: config.name ?? releaseProjectName(release.name) }, release, releaseLabel, embeddedRelease: false, warnings };
  }

  const config = await loadConfig(cwd, options.file, {
    volumeSet: options.volumeSet,
    volumeSetEnv: false,
  });
  return { config: withReleaseVolumeRoot(config), embeddedRelease: false, warnings };
}

// Applies image pins (`deploy.json` or `--image`) to selected services; services without `docker:`
// in `portler.yml` (local dev command + CI-built Dockerfile) receive a container config using the image's own CMD.
export function applyPinnedImages(
  config: PortlerConfig,
  images: Readonly<Record<string, string>>,
  selectedNames: readonly string[],
): PortlerConfig {
  const services = Object.assign(Object.create(null) as Record<string, ServiceConfig>, config.services);
  for (const name of selectedNames) {
    const image = Object.hasOwn(images, name) ? images[name] : undefined;
    if (image === undefined) continue;
    const service = Object.hasOwn(services, name) ? services[name] : undefined;
    if (!service) continue;

    const docker: DockerConfig = service.docker
      ? { ...service.docker, image, imageExplicit: true, ...(ownBuild(service.docker) ? { pinnedBuild: true as const } : {}) }
      : {
          image,
          imageExplicit: true,
          pinnedBuild: true,
          containerName: defaultDockerContainer(config.projectDir, name),
          volumes: [],
          env: {},
        };
    delete docker.build;
    services[name] = { ...service, docker };
  }
  return { ...config, services };
}

export function validateRenderImageFlags(
  config: PortlerConfig,
  images: Readonly<Record<string, string>>,
  selectedNames: readonly string[],
): void {
  const selected = new Set(selectedNames);
  const known = Object.keys(config.services);
  for (const name of Object.keys(images)) {
    if (!Object.hasOwn(config.services, name)) {
      throw new Error(`--image: unknown service "${name}"${didYouMean(name, known)}`);
    }
    if (!selected.has(name)) {
      throw new Error(
        `--image: service "${name}" is not rendered by this command, so the image would never be used. ` +
          'Name it, or a service that depends on it, in the command.',
      );
    }
  }
}

export function validateRenderedContainerServices(
  config: PortlerConfig,
  selectedNames: readonly string[],
  targetLabel: string,
  options: { releaseLabel?: string; requirePinnedImages?: boolean; checkContainerNames?: boolean } = {},
): void {
  const explicitContainers = new Map<string, string>();

  for (const name of selectedNames) {
    const service = config.services[name]!;
    if (!service.docker) {
      throw new Error(
        service.runtime && !service.command
          ? noCommandForImage(name)
          : options.releaseLabel !== undefined
            ? `service "${name}" has no container config in portler.yml and no image entry in release manifest "${options.releaseLabel}". ` +
              `Add "${name}" to images in ${options.releaseLabel} or pass --image ${name}=<image>.`
            : `service "${name}" has no container config for ${targetLabel}. Add image, build, dockerfile, or docker: {...}, or pass --release <deploy.json> or --image ${name}=<image>.`,
      );
    }
    if (service.docker.build) {
      if (options.releaseLabel !== undefined || options.requirePinnedImages) {
        throw new Error(
          options.releaseLabel !== undefined
            ? `service "${name}" requires a build, but release manifest "${options.releaseLabel}" has no image entry for "${name}". ` +
                `Add "${name}" to images in ${options.releaseLabel} or pass --image ${name}=<image>.`
            : `service "${name}" requires a build, which ${targetLabel} cannot run. Pass --release <deploy.json> or --image ${name}=<image>.`,
        );
      }
    } else if (!service.docker.imageExplicit) {
      throw new Error(
        options.releaseLabel !== undefined
          ? `service "${name}" has no explicit image in portler.yml and no image entry in release manifest "${options.releaseLabel}". ` +
              `Add "${name}" to images in ${options.releaseLabel} or pass --image ${name}=<image>.`
          : `service "${name}" has no explicit image for ${targetLabel}. Set image in portler.yml, or pass --release <deploy.json> or --image ${name}=<image>.`,
      );
    }
    if (options.checkContainerNames && service.docker.containerNameExplicit) {
      const existing = explicitContainers.get(service.docker.containerName);
      if (existing) {
        throw new Error(
          `services "${existing}" and "${name}" both use Docker container name "${service.docker.containerName}"; container names must be unique`,
        );
      }
      explicitContainers.set(service.docker.containerName, name);
    }
  }
}
