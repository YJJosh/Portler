import { spawn } from 'node:child_process';

export interface DockerCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface DockerCommandOptions {
  /** In its own process group, so a terminal's Ctrl-C (sent to Portler's group) cannot cut the command short. */
  detached?: boolean;
  /** Stops the command (SIGTERM). */
  signal?: AbortSignal;
}

/** Rejects only when the docker CLI cannot be run; a failed command is a result. */
export function runDocker(args: string[], options: DockerCommandOptions = {}): Promise<DockerCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], detached: options.detached === true, signal: options.signal });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error('docker CLI not found in PATH. Install Docker to manage volumes.'));
        return;
      }
      reject(error);
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function dockerOrThrow(args: string[], options: DockerCommandOptions = {}): Promise<string> {
  const result = await runDocker(args, options);

  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
    throw new Error(`"docker ${args.slice(0, 2).join(' ')}" failed: ${detail}`);
  }

  return result.stdout;
}

export async function ensureDockerRunning(): Promise<void> {
  const result = await runDocker(['version', '--format', '{{.Server.Version}}']);

  if (result.code !== 0) {
    const detail = result.stderr.trim().split('\n')[0] ?? '';
    throw new Error(`Docker daemon is not reachable${detail ? ` (${detail})` : ''}. Start Docker and retry.`);
  }
}
