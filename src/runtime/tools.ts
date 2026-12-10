/**
 * The runtimes Portler installs, each read from its own project's release list (one file per tool in tools/).
 * Adding one means a new file there: where its versions and checksums are, which file is for which machine, and
 * what it adds to the environment.
 */
import type { RuntimeTool } from './tool.ts';
import { bun } from './tools/bun.ts';
import { deno } from './tools/deno.ts';
import { dotnet } from './tools/dotnet.ts';
import { elixir } from './tools/elixir.ts';
import { erlang } from './tools/erlang.ts';
import { go } from './tools/go.ts';
import { java } from './tools/java.ts';
import { node } from './tools/node.ts';
import { python } from './tools/python.ts';
import { ruby } from './tools/ruby.ts';
import { rust } from './tools/rust.ts';
import { zig } from './tools/zig.ts';

export { NoDownloadError, type Artifact, type OsvPackage, type Release, type RuntimeTool, type ToolEnv } from './tool.ts';

/** `['node', '24']` for `node@24`. */
export function splitEntry(entry: string): [string, string] {
  const at = entry.lastIndexOf('@');
  return [entry.slice(0, at), entry.slice(at + 1)];
}

export const RUNTIME_TOOLS: Readonly<Record<string, RuntimeTool>> = { node, go, python, java, rust, ruby, bun, deno, dotnet, zig, erlang, elixir };

export function runtimeTool(name: string): RuntimeTool {
  const tool = Object.hasOwn(RUNTIME_TOOLS, name) ? RUNTIME_TOOLS[name] : undefined;
  if (!tool) throw new Error(`Portler cannot install "${name}"; it installs ${Object.keys(RUNTIME_TOOLS).join(', ')}`);
  return tool;
}
