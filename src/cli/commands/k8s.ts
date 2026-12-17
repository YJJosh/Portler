import { mergeEnvMaps } from '../../config/env-spec.ts';
import { configForRunMode, loadConfig } from '../../config/index.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import { renderK8sProd, renderManifests, writeManifestFiles } from '../../k8s/index.ts';
import { generatedEntries } from '../../runtime/dockerfile.ts';
import { withLifecycleLock } from '../../state/lock.ts';
import type { PortlerConfig, ServiceConfig } from '../../types/index.ts';
import { podSettingFlags, UsageError, type ParsedArgs } from '../args.ts';
import { applyPinnedImages, loadRenderInput, validateRenderedContainerServices, validateRenderImageFlags } from '../release.ts';
import { endOfLifeWarnings, expandAndOrderServices, selectServiceNames, validateImages } from '../services.ts';
import { ensureAssignments } from './env.ts';
import { validateK8sMode } from './up-k8s.ts';

function prodOnlyFlagsUsed(args: ParsedArgs): string[] {
  return [
    ...(args.namespace !== undefined ? ['--namespace'] : []),
    ...(args.secret !== undefined ? ['--secret'] : []),
    ...(args.pvcSizes !== undefined ? ['--pvc-size'] : []),
    ...(args.ingressHosts !== undefined ? ['--ingress-host'] : []),
    ...(args.ingressClass !== undefined ? ['--ingress-class'] : []),
    ...(args.tlsSecret !== undefined ? ['--tls-secret'] : []),
    ...(args.imagePullSecrets !== undefined ? ['--image-pull-secret'] : []),
    ...(args.images !== undefined ? ['--image'] : []),
    ...(args.volumeSet !== undefined ? ['--volume-set'] : []),
    ...(args.networkPolicy ? ['--network-policy'] : []),
    ...podSettingFlags(args.podSettings),
  ];
}

// Layers `k8s.env` over Docker-mode env without stripping `command` healthchecks (which `applyK8sMode` drops for local dev).
function mergeK8sEnv(config: PortlerConfig): PortlerConfig {
  const services = Object.assign(
    Object.create(null) as Record<string, ServiceConfig>,
    Object.fromEntries(
      Object.entries(config.services).map(([name, service]) => [
        name,
        service.k8s ? { ...service, env: mergeEnvMaps(service.env, service.k8s.env) } : service,
      ]),
    ),
  );
  return { ...config, services };
}

async function renderProdK8s(args: ParsedArgs, requested: string[]): Promise<number> {
  const input = await loadRenderInput({ release: args.release, file: args.file, volumeSet: args.volumeSet });
  const prod = args.prod === true;
  const scopedConfig = productionServices(input.config, prod, requested);
  const requestedRootNames = selectServiceNames(scopedConfig, requested);
  const selectedNames = expandAndOrderServices(scopedConfig, requestedRootNames);

  let modeConfig = mergeK8sEnv(configForRunMode(scopedConfig, 'docker'));
  if (input.release) {
    const releaseRefs = Object.assign(
      Object.create(null) as Record<string, string>,
      Object.fromEntries(Object.entries(input.release.images).map(([name, entry]) => [name, entry.ref])),
    );
    modeConfig = applyPinnedImages(modeConfig, releaseRefs, selectedNames);
  }
  if (args.images) {
    validateRenderImageFlags(modeConfig, args.images, selectedNames);
    modeConfig = applyPinnedImages(modeConfig, args.images, selectedNames);
  }
  const finalConfig = applyProduction(modeConfig, prod);

  validateRenderedContainerServices(finalConfig, selectedNames, 'Kubernetes', {
    releaseLabel: input.releaseLabel,
    requirePinnedImages: true,
  });

  const rendered = renderK8sProd(finalConfig, selectedNames, {
    ...(input.release ? { releaseName: input.release.name } : {}),
    namespace: args.namespace,
    secretName: args.secret,
    pvcSizes: args.pvcSizes,
    ingressHosts: args.ingressHosts,
    ingressClass: args.ingressClass,
    tlsSecret: args.tlsSecret,
    imagePullSecrets: args.imagePullSecrets,
    networkPolicy: args.networkPolicy === true,
    podSettings: args.podSettings,
  });

  for (const warning of [...input.warnings, ...endOfLifeWarnings(finalConfig, selectedNames), ...rendered.warnings]) {
    process.stderr.write(`[portler] warning: ${warning}\n`);
  }
  if (rendered.secretKeys.length > 0 && args.secret !== undefined) {
    process.stderr.write(`[portler] Secret "${args.secret}" must define keys: ${rendered.secretKeys.join(', ')}\n`);
  }

  process.stdout.write(rendered.yaml);
  return 0;
}

/**
 * Local dev (bare `k8s render`): writes manifests to `.portler/k8s/` and prints them.
 * With `--prod` or `--release`: prints pure, deterministic production manifests to stdout with no `.portler/` writes.
 */
export async function commandK8s(args: ParsedArgs): Promise<number> {
  const [subcommand, ...requested] = args.positionals;
  if (subcommand !== 'render') {
    throw new UsageError('unknown k8s subcommand. Usage: portler k8s render [service...] [--prod] [--release <path>]');
  }

  if (args.prod === true || args.release !== undefined) {
    return renderProdK8s(args, requested);
  }

  const prodFlags = prodOnlyFlagsUsed(args);
  if (prodFlags.length > 0) {
    throw new UsageError(
      `${prodFlags.join(', ')} only ${prodFlags.length === 1 ? 'applies' : 'apply'} to "portler k8s render" with --prod or --release`,
    );
  }

  // As `up k8s`: dev PVCs are named without a volume set.
  const rawConfig = await loadConfig(process.cwd(), args.file, { volumeSetEnv: false });
  const requestedRootNames = selectServiceNames(rawConfig, requested);
  const selectedNames = expandAndOrderServices(rawConfig, requestedRootNames);
  const config = configForRunMode(rawConfig, 'k8s');

  validateK8sMode(config, selectedNames);
  validateImages(config, selectedNames, { fromBlock: true, imageFlag: false });
  // As `up k8s`: an image Portler would build from runtime: entries it cannot install is refused here, not at deploy.
  generatedEntries(config, selectedNames);

  return withLifecycleLock(config.projectDir, async () => {
    // Manifests must not carry this machine's shared URLs.
    const { assignments } = await ensureAssignments(config, { share: false });
    const rendered = await renderManifests(config, selectedNames, assignments);
    const manifestDir = await writeManifestFiles(config.projectDir, rendered);

    for (const file of rendered.files) {
      process.stdout.write(file.shown);
    }
    process.stderr.write(`[portler] wrote ${rendered.files.length} manifest files to ${manifestDir}${rendered.files.some((file) => file.shown !== file.text) ? '; they hold the secret values this output masks' : ''}\n`);

    return 0;
  });
}
