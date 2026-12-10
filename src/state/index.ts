import fs from 'node:fs/promises';
import path from 'node:path';
import { formatDotEnv } from '../parse/dotenv.ts';
import { isObject, isOptionalPort, isOptionalString, isPort, isString } from '../util/guards.ts';
import { readValidatedJsonFile, writeJsonFile } from '../util/json-file.ts';
import { isPortTransport } from '../ports/transport.ts';
import type { Assignments, EnvMap, ServiceAssignment, StateFile } from '../types/index.ts';

function isServiceAssignment(value: unknown): value is ServiceAssignment {
  return (
    isObject(value) &&
    isString(value.name) &&
    isPort(value.port) &&
    isOptionalPort(value.desiredPort) &&
    isString(value.host) &&
    isString(value.urlHost) &&
    isOptionalString(value.localUrlHost) &&
    isString(value.protocol) &&
    isString(value.url) &&
    (value.transport === undefined || isPortTransport(value.transport)) &&
    isOptionalString(value.containerName) &&
    isOptionalString(value.image)
  );
}

function isAssignments(value: unknown): value is Assignments {
  return isObject(value) && Object.values(value).every(isServiceAssignment);
}

function isStateFile(value: unknown): value is StateFile {
  return (
    isObject(value) &&
    value.version === 1 &&
    isString(value.project) &&
    isString(value.updatedAt) &&
    isAssignments(value.services)
  );
}

export function portlerDir(projectDir: string): string {
  return path.join(projectDir, '.portler');
}

export function statePath(projectDir: string): string {
  return path.join(portlerDir(projectDir), 'state.json');
}

export function runtimeEnvPath(projectDir: string): string {
  return path.join(portlerDir(projectDir), 'runtime.env');
}

export async function readState(projectDir: string): Promise<StateFile | null> {
  // A copied checkout can carry another project's `.portler/`: never reuse its assignments.
  return readValidatedJsonFile(
    statePath(projectDir),
    'Portler state file',
    (value): value is StateFile => isStateFile(value) && value.project === projectDir,
  );
}

export async function writeState(projectDir: string, assignments: Assignments): Promise<void> {
  const state: StateFile = {
    version: 1,
    project: projectDir,
    updatedAt: new Date().toISOString(),
    services: assignments,
  };

  await writeJsonFile(statePath(projectDir), state);
}

/** Owner-only: `.portler/` holds resolved env values, service logs and rendered manifests, which carry secrets. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

const gitIgnored = new Set<string>();

/**
 * Creates `.portler/` owner-only with a `.gitignore` of `*`, so git never offers to commit the secrets it holds, also in
 * a project that does not list `.portler/` itself. Never fails: the files that need the directory report their own errors.
 */
export async function preparePortlerDir(projectDir: string): Promise<void> {
  if (gitIgnored.has(projectDir)) return;
  try {
    await fs.mkdir(portlerDir(projectDir), { recursive: true, mode: PRIVATE_DIR_MODE });
    await fs.writeFile(path.join(portlerDir(projectDir), '.gitignore'), '*\n', { flag: 'wx', mode: PRIVATE_FILE_MODE });
  } catch {
    // EEXIST: written by an earlier run, or by the user.
  }
  gitIgnored.add(projectDir);
}

export async function writeRuntimeEnv(projectDir: string, env: EnvMap): Promise<void> {
  await fs.mkdir(portlerDir(projectDir), { recursive: true, mode: PRIVATE_DIR_MODE });
  // Also one an older Portler made: the directory's mode alone keeps other users out of all it holds.
  await fs.chmod(portlerDir(projectDir), PRIVATE_DIR_MODE);
  const file = runtimeEnvPath(projectDir);
  await fs.writeFile(file, formatDotEnv(env), { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  // The mode above applies only when the file is created.
  await fs.chmod(file, PRIVATE_FILE_MODE);
}
