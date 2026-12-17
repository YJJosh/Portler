import { renderCompose } from '../../compose/index.ts';
import { configForRunMode } from '../../config/index.ts';
import { applyProduction, productionServices } from '../../config/production.ts';
import { UsageError, type ParsedArgs } from '../args.ts';
import { applyPinnedImages, loadRenderInput, validateRenderedContainerServices, validateRenderImageFlags } from '../release.ts';
import { endOfLifeWarnings, expandAndOrderServices, selectServiceNames } from '../services.ts';

/** Prints a plain, deterministic Docker Compose file to stdout; writes no `.portler/` state. */
export async function commandCompose(args: ParsedArgs): Promise<number> {
  const [subcommand, ...requested] = args.positionals;
  if (subcommand !== 'render') {
    throw new UsageError('unknown compose subcommand. Usage: portler compose render [service...] [--prod] [--release <path>] [--file <path>]');
  }

  const input = await loadRenderInput({ release: args.release, file: args.file, volumeSet: args.volumeSet });
  const prod = args.prod === true;
  const scopedConfig = productionServices(input.config, prod, requested);
  const requestedRootNames = selectServiceNames(scopedConfig, requested);
  const selectedNames = expandAndOrderServices(scopedConfig, requestedRootNames);

  let modeConfig = configForRunMode(scopedConfig, 'docker');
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

  validateRenderedContainerServices(finalConfig, selectedNames, 'Docker Compose', {
    releaseLabel: input.releaseLabel,
    checkContainerNames: true,
  });

  const rendered = renderCompose(finalConfig, selectedNames, {
    ...(input.release ? { releaseName: input.release.name, release: input.release } : {}),
    embeddedRelease: input.embeddedRelease,
  });

  for (const warning of [...input.warnings, ...endOfLifeWarnings(finalConfig, selectedNames), ...rendered.warnings]) {
    process.stderr.write(`[portler] warning: ${warning}\n`);
  }

  process.stdout.write(rendered.yaml);
  return 0;
}
