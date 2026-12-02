import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertReleaseMinVersion,
  loadReleaseManifest,
  renderCompose,
  verifyPortlerConfigSha256,
  type ReleaseManifest,
} from '../../compose/index.ts';
import { configForRunMode, findConfigFile, loadConfig, loadConfigFromText } from '../../config/index.ts';
import { defaultDockerContainer } from '../../config/naming.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import { pathExists } from '../../util/fs.ts';
import { didYouMean } from '../../util/suggest.ts';
import type { DockerConfig, PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { endOfLifeWarnings, expandAndOrderServices, noCommandForImage, selectServiceNames } from '../services.ts';

// Applies image pins (`deploy.json` or `--image`) to selected services; services without `docker:`
// in `portler.yml` (local dev command + CI-built Dockerfile) receive a container config using the image's own CMD.
function applyComposeImages(
  config: PortlerConfig,
  images: Readonly<Record<string, string>>,
  selectedNames: readonly string[],
): PortlerConfig {
  const services = { ...config.services };
  for (const name of selectedNames) {
    const image = images[name];
    if (image === undefined) continue;
    const service = services[name];
    if (!service) continue;

    const docker: DockerConfig = service.docker
      ? { ...service.docker, image, imageExplicit: true }
      : {
          image,
          imageExplicit: true,
          containerName: defaultDockerContainer(config.projectDir, name),
          volumes: [],
          env: {},
        };
    delete docker.build;
    services[name] = { ...service, docker };
  }
  return { ...config, services };
}

function validateComposeImageFlags(
  config: PortlerConfig,
  images: Readonly<Record<string, string>>,
  selectedNames: readonly string[],
): void {
  const selected = new Set(selectedNames);
  const known = Object.keys(config.services);
  for (const name of Object.keys(images)) {
    if (!config.services[name]) {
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

function validateComposeServices(
  config: PortlerConfig,
  selectedNames: readonly string[],
  releaseLabel?: string,
): void {
  const explicitContainers = new Map<string, string>();

  for (const name of selectedNames) {
    const service = config.services[name]!;
    if (!service.docker) {
      throw new Error(
        service.runtime && !service.command
          ? noCommandForImage(name)
          : releaseLabel !== undefined
            ? `service "${name}" has no container config in portler.yml and no image entry in release manifest "${releaseLabel}". ` +
              `Add "${name}" to images in ${releaseLabel} or pass --image ${name}=<image>.`
            : `service "${name}" has no container config for Docker Compose. Add image, build, dockerfile, or docker: {...}, or pass --release <deploy.json> or --image ${name}=<image>.`,
      );
    }
    if (releaseLabel !== undefined && service.docker.build) {
      throw new Error(
        `service "${name}" requires a build, but release manifest "${releaseLabel}" has no image entry for "${name}". ` +
          `Add "${name}" to images in ${releaseLabel} or pass --image ${name}=<image>.`,
      );
    }
    if (service.docker.containerNameExplicit) {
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

async function resolveExternalReleaseConfig(cwd: string, explicitFile: string | undefined, manifestPath: string | undefined): Promise<string> {
  if (explicitFile !== undefined) return findConfigFile(cwd, explicitFile);
  if (manifestPath !== undefined) {
    const resolved = path.resolve(cwd, manifestPath);
    const relative = path.relative(cwd, resolved);
    if (!relative.startsWith('..') && !path.isAbsolute(relative) && (await pathExists(resolved))) {
      return resolved;
    }
  }
  return findConfigFile(cwd);
}

/** Prints a plain, deterministic Docker Compose file to stdout; writes no `.portler/` state. */
export async function commandCompose(args: ParsedArgs): Promise<number> {
  const [subcommand, ...requested] = args.positionals;
  if (subcommand !== 'render') {
    throw new Error('unknown compose subcommand. Usage: portler compose render [service...] [--prod] [--release <path>] [--file <path>]');
  }

  let release: ReleaseManifest | undefined;
  let releaseLabel: string | undefined;
  let embeddedRelease = false;
  let loadedConfig: PortlerConfig;
  const cliWarnings: string[] = [];

  if (args.release !== undefined) {
    const loaded = await loadReleaseManifest(args.release, process.cwd());
    release = loaded.manifest;
    releaseLabel = path.basename(loaded.path);
    assertReleaseMinVersion(release);

    if (release.portler.config !== undefined) {
      if (args.file !== undefined) {
        throw new Error(`--file cannot be combined with --release "${releaseLabel}" because the release manifest already embeds portler.config`);
      }
      const releaseDir = path.dirname(loaded.path);
      const virtualPath = path.resolve(releaseDir, release.portler.path ?? 'portler.yml');
      loadedConfig = await loadConfigFromText(release.portler.config, virtualPath, releaseDir, {
        volumeSet: args.volumeSet,
        volumeSetEnv: false,
        allowFilePresets: false,
      });
      embeddedRelease = true;
    } else {
      const filePath = await resolveExternalReleaseConfig(process.cwd(), args.file, release.portler.path);
      const rawBytes = await fs.readFile(filePath);
      if (release.portler.sha256 !== undefined) {
        verifyPortlerConfigSha256(rawBytes, release.portler.sha256, path.basename(filePath));
      } else {
        cliWarnings.push(
          `release manifest "${releaseLabel}" has no portler.sha256; "${path.basename(filePath)}" was not hash-verified.`,
        );
      }
      let rawText: string;
      try {
        rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      } catch {
        throw new Error(`${path.basename(filePath)} is not valid UTF-8`);
      }
      loadedConfig = await loadConfigFromText(rawText, filePath, process.cwd(), {
        volumeSet: args.volumeSet,
        volumeSetEnv: false,
      });
    }
  } else {
    loadedConfig = await loadConfig(process.cwd(), args.file, {
      volumeSet: args.volumeSet,
      volumeSetEnv: false,
    });
  }

  const prod = args.prod === true;
  const scopedConfig = productionServices(loadedConfig, prod, requested);
  const requestedRootNames = selectServiceNames(scopedConfig, requested);
  const selectedNames = expandAndOrderServices(scopedConfig, requestedRootNames);

  let modeConfig = configForRunMode(scopedConfig, 'docker');
  if (release) {
    const releaseRefs = Object.fromEntries(Object.entries(release.images).map(([name, entry]) => [name, entry.ref]));
    modeConfig = applyComposeImages(modeConfig, releaseRefs, selectedNames);
  }
  if (args.images) {
    validateComposeImageFlags(modeConfig, args.images, selectedNames);
    modeConfig = applyComposeImages(modeConfig, args.images, selectedNames);
  }
  const finalConfig = applyProduction(modeConfig, prod);

  validateComposeServices(finalConfig, selectedNames, releaseLabel);

  const rendered = renderCompose(finalConfig, selectedNames, {
    ...(release ? { releaseName: release.name } : {}),
    embeddedRelease,
  });

  for (const warning of [...cliWarnings, ...endOfLifeWarnings(finalConfig, selectedNames), ...rendered.warnings]) {
    process.stderr.write(`[portler] warning: ${warning}\n`);
  }

  process.stdout.write(rendered.yaml);
  return 0;
}
