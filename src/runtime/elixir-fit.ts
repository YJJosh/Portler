/** Whether an Elixir entry can run on the Erlang entry next to it, as Hex.pm's builds of that Elixir tell. */
import { hostTarget } from './platform.ts';
import { readReleaseIndex } from './store.ts';
import type { Release } from './tool.ts';
import { runtimeTool, splitEntry } from './tools.ts';
import { elixirOtpMismatch } from './tools/elixir.ts';

/** Throws when the Elixir build cannot run on the Erlang/OTP of the `erlang` entry next to it. */
export async function assertElixirFits(entries: readonly string[], versions: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<void> {
  const elixir = versions.get('elixir');
  const erlang = entries.find((entry) => splitEntry(entry)[0] === 'erlang');
  const otp = Number(/^\d+/.exec(versions.get('erlang') ?? '')?.[0]);
  if (elixir === undefined || erlang === undefined || !Number.isInteger(otp)) return;
  // The list, when this run read it (to pick or install the version), tells which OTP versions the release has builds
  // for. A run with everything installed reads no list, so only an `-otp-N` build's own OTP is known then.
  let releases: Release[] = [];
  try {
    releases = (await readReleaseIndex(runtimeTool('elixir'), hostTarget()))?.releases ?? [];
  } catch {
    // A list that could not be read decides nothing here.
  }
  signal?.throwIfAborted();
  const mismatch = elixirOtpMismatch(releases, elixir, otp, `${erlang} (${versions.get('erlang')})`);
  if (mismatch) throw new Error(mismatch);
}
