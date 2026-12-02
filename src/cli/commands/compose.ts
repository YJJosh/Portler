import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertReleaseMinVersion,
  loadReleaseManifest,
  renderCompose,
  verifyPortlerConfigSha256,
  type ReleaseManifest,
} from '../../compose/index.ts';
import { applyImageOverrides, configForRunMode, findConfigFile, loadConfig, loadConfigFromText } from '../../config/index.ts';
import { defaultDockerContainer } from '../../config/naming.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import type { DockerConfig, PortlerConfig } from '../../types/index.ts';
import type { ParsedArgs } from '../args.ts';
import { endOfLifeWarnings, expandAndOrderServices, noCommandForImage, selectServiceNames, validateImageOverrideTargets } from '../services.ts';

// Applies `deploy.json` digest pins to selected services; services without `docker:` in `portler.yml`
// (local dev command + CI-built Dockerfile) receive a container config using the image's own CMD.
function applyReleaseImages(config: PortlerConfig, release: ReleaseManifest, selectedNames: readonly string[]): PortlerConfig {
  const services = { ...config.services };
  for (const name of selectedNames) {
    const entry = release.images[name];
    if (!entry) continue;
    const service = services[name];
    if (!service) continue;

    const docker: DockerConfig = service.docker
      ? { ...service.docker, image: entry.ref, imageExplicit: true }
      : {
          image: entry.ref,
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
          : `service "${name}" has no container config for Docker Compose. Add image, build, dockerfile, or docker: {...}, or pass --release <deploy.json>.`,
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
      loadedConfig = await loadConfigFromText(release.portler.config, virtualPath, releaseDir, { volumeSet: args.volumeSet });
      embeddedRelease = true;
    } else {
      const filePath = await findConfigFile(process.cwd(), args.file);
      const rawText = await fs.readFile(filePath, 'utf8');
      if (release.portler.sha256 !== undefined) {
        verifyPortlerConfigSha256(rawText, release.portler.sha256, path.basename(filePath));
      }
      loadedConfig = await loadConfigFromText(rawText, filePath, process.cwd(), { volumeSet: args.volumeSet });
    }
  } else {
    loadedConfig = await loadConfig(process.cwd(), args.file, { volumeSet: args.volumeSet });
  }

  const prod = args.prod === true;
  const scopedConfig = productionServices(loadedConfig, prod, requested);
  const requestedRootNames = selectServiceNames(scopedConfig, requested);
  const selectedNames = expandAndOrderServices(scopedConfig, requestedRootNames);

  let modeConfig = configForRunMode(scopedConfig, 'docker');
  if (release) modeConfig = applyReleaseImages(modeConfig, release, selectedNames);
  if (args.images) {
    validateImageOverrideTargets(args.images, selectedNames, new Set());
    modeConfig = applyImageOverrides(modeConfig, args.images);
  }
  const finalConfig = applyProduction(modeConfig, prod);

  validateComposeServices(finalConfig, selectedNames, releaseLabel);

  const rendered = renderCompose(finalConfig, selectedNames, {
    ...(release ? { releaseName: release.name } : {}),
    embeddedRelease,
  });

  for (const warning of [...endOfLifeWarnings(finalConfig, selectedNames), ...rendered.warnings]) {
    process.stderr.write(`[portler] warning: ${warning}\n`);
  }

  process.stdout.write(rendered.yaml);
  return 0;
}
