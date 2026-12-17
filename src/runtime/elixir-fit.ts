/** Whether an Elixir entry can run on the Erlang entry next to it, as Hex.pm's builds of that Elixir tell. */
import { hostTarget } from './platform.ts';
import { releaseIndex } from './store.ts';
import type { Release } from './tool.ts';
import { runtimeTool, splitEntry } from './tools.ts';
import { elixirOtpMismatch } from './tools/elixir.ts';

/** Throws when the Elixir build cannot run on the Erlang/OTP of the `erlang` entry next to it. */
export async function assertElixirFits(entries: readonly string[], versions: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<void> {
  const elixir = versions.get('elixir');
  const erlang = entries.find((entry) => splitEntry(entry)[0] === 'erlang');
  const otp = Number(/^\d+/.exec(versions.get('erlang') ?? '')?.[0]);
  if (elixir === undefined || erlang === undefined || !Number.isInteger(otp)) return;
  // The list tells which OTP versions the release has builds for; offline, only an `-otp-N` build's own is known.
  let releases: Release[] = [];
  try {
    releases = (await releaseIndex(runtimeTool('elixir'), hostTarget(), signal)).releases;
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  const mismatch = elixirOtpMismatch(releases, elixir, otp, `${erlang} (${versions.get('erlang')})`);
  if (mismatch) throw new Error(mismatch);
}
