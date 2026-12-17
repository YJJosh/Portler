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
import { forgeTool } from './tools/forge.ts';
import { erlang } from './tools/erlang.ts';
import { go } from './tools/go.ts';
import { gradle } from './tools/gradle.ts';
import { java } from './tools/java.ts';
import { maven } from './tools/maven.ts';
import { miseTool } from './tools/mise.ts';
import { node } from './tools/node.ts';
import { python } from './tools/python.ts';
import { ruby } from './tools/ruby.ts';
import { rust } from './tools/rust.ts';
import { swift } from './tools/swift.ts';
import { zig } from './tools/zig.ts';

export { NoDownloadError, toolFolder, type Artifact, type OsvPackage, type Release, type RuntimeTool, type ToolEnv } from './tool.ts';

/** `['node', '24']` for `node@24`. */
export function splitEntry(entry: string): [string, string] {
  const at = entry.lastIndexOf('@');
  return [entry.slice(0, at), entry.slice(at + 1)];
}

export const RUNTIME_TOOLS: Readonly<Record<string, RuntimeTool>> = { node, go, python, java, maven, gradle, rust, ruby, bun, deno, dotnet, zig, erlang, elixir, swift };

/** What Portler installs: the tools above, any `github:`, `gitlab:` or `forgejo:` project's release files, and what mise installs. */
export const SUPPORTED_TOOLS = `${Object.keys(RUNTIME_TOOLS).join(', ')}, release files of github:owner/repo, gitlab:group/project or forgejo:owner/repo, and mise:<tool> for any tool mise installs`;

/** The tool `name` stands for, or undefined. */
export function findTool(name: string): RuntimeTool | undefined {
  return (Object.hasOwn(RUNTIME_TOOLS, name) ? RUNTIME_TOOLS[name] : undefined) ?? forgeTool(name) ?? miseTool(name);
}

export function runtimeTool(name: string): RuntimeTool {
  const tool = findTool(name);
  if (!tool) throw new Error(`Portler cannot install "${name}"; it installs ${SUPPORTED_TOOLS}`);
  return tool;
}
