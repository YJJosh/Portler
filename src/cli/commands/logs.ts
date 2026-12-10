import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { loadConfig } from '../../config/index.ts';
import { PROXY_SERVICE_NAME } from '../../constants.ts';
import { createLinePrinter, inspectResource, ownershipVerdict, prefixStream, readPids, serviceLogPath } from '../../process/index.ts';
import { closablePipe } from '../../process/relay.ts';
import { pathExists } from '../../util/fs.ts';
import { sleep } from '../../util/sleep.ts';
import type { ParsedArgs } from '../args.ts';
import { readerGone } from '../output.ts';
import { selectServiceNames, selectServiceTargets } from '../services.ts';

const FOLLOW_POLL_MS = 250;

type LogSource =
  | { serviceName: string; kind: 'docker'; containerName: string }
  | { serviceName: string; kind: 'file'; filePath: string };

async function ownedContainerId(containerName: string, projectDir: string): Promise<string | undefined> {
  const inspected = await inspectResource('container', containerName);
  if (inspected.status !== 'found') return undefined;
  return ownershipVerdict(inspected.labels, projectDir) === 'owned' ? inspected.id : undefined;
}

function streamDockerLogs(serviceName: string, containerName: string, follow: boolean): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn('docker', ['logs', ...(follow ? ['--follow'] : []), containerName], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.stdout) prefixStream(serviceName, child.stdout, process.stdout);
    if (child.stderr) prefixStream(serviceName, child.stderr, process.stderr);
    child.on('error', () => resolve());
    child.on('exit', () => resolve());
  });
}

async function printLogFile(serviceName: string, filePath: string): Promise<void> {
  const content = await fs.readFile(filePath, 'utf8').catch(() => '');
  const printer = createLinePrinter(serviceName, process.stdout);

  printer.write(content);
  printer.flush();
}

// Polls forever. A restart replaces the file, so start over on a new generation or a shrink.
async function followLogFile(serviceName: string, filePath: string): Promise<void> {
  const printer = createLinePrinter(serviceName, process.stdout);
  let position = 0;
  let generation: string | undefined;

  for (;;) {
    // Open before stat so identity, size and bytes refer to the same generation,
    // even when a restart replaces the path during this poll.
    const handle = await fs.open(filePath, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (handle) {
      try {
        const stats = await handle.stat();
        const currentGeneration = `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
        if (currentGeneration !== generation || stats.size < position) {
          // Do not merge an old run's trailing partial line into the new run.
          printer.flush();
          position = 0;
        }
        generation = currentGeneration;
        if (stats.size > position) {
          const length = stats.size - position;
          const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, position);
          printer.write(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
      } finally {
        await handle.close();
      }
    }

    await sleep(FOLLOW_POLL_MS);
  }
}

// A live Docker container wins over the `.portler/logs/` file that `up --detach` writes.
async function resolveLogSources(projectDir: string, serviceNames: string[], explicit: boolean): Promise<LogSource[]> {
  const pids = await readPids(projectDir);
  const sources: LogSource[] = [];

  for (const serviceName of serviceNames) {
    const containerName = pids?.services[serviceName]?.dockerContainer;
    const filePath = serviceLogPath(projectDir, serviceName);

    const containerId = containerName ? await ownedContainerId(containerName, projectDir) : undefined;
    if (containerId) {
      sources.push({ serviceName, kind: 'docker', containerName: containerId });
    } else if (await pathExists(filePath)) {
      sources.push({ serviceName, kind: 'file', filePath });
    } else if (explicit) {
      process.stderr.write(`[portler] no logs for "${serviceName}". Logs are captured for services started with "portler up -d".\n`);
    }
  }

  return sources;
}

// Read-only, and `--follow` never ends by itself: stop once nobody reads the logs. Container stderr goes to stderr,
// which counts only when it shares stdout's pipe (`2>&1`); a separate stderr reader may go while stdout is read.
function exitOnClosedOutput(): void {
  // Without an argument, process.exit keeps an exit code a failure already set.
  const exit = (error: NodeJS.ErrnoException): never => (readerGone(error) ? process.exit() : process.exit(1));
  process.stdout.on('error', exit);
  const out = closablePipe(1);
  if (out !== undefined && out === closablePipe(2)) process.stderr.on('error', exit);
}

export async function commandLogs(args: ParsedArgs): Promise<number> {
  const config = await loadConfig(process.cwd(), args.file);
  const serviceNames =
    args.positionals.length > 0
      ? selectServiceTargets(config, args.positionals)
      : [...selectServiceNames(config, []), ...(config.proxy ? [PROXY_SERVICE_NAME] : [])];
  const sources = await resolveLogSources(config.projectDir, serviceNames, args.positionals.length > 0);

  if (sources.length === 0) {
    process.stdout.write('[portler] no logs found. Start services with "portler up -d" first.\n');
    return args.positionals.length > 0 ? 1 : 0;
  }
  // Only now: an error before this point keeps its exit code 1.
  exitOnClosedOutput();

  if (args.follow) {
    // File followers never resolve; Ctrl+C ends the stream.
    await Promise.all(
      sources.map((source) => {
        return source.kind === 'docker'
          ? streamDockerLogs(source.serviceName, source.containerName, true)
          : followLogFile(source.serviceName, source.filePath);
      }),
    );
    return 0;
  }

  for (const source of sources) {
    if (source.kind === 'docker') await streamDockerLogs(source.serviceName, source.containerName, false);
    else await printLogFile(source.serviceName, source.filePath);
  }

  return 0;
}
