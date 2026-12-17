/** Whether an Elixir entry can run on the Erlang entry next to it, as Hex.pm's builds of that Elixir tell. */
import { hostTarget } from './platform.ts';
import { keptReleases } from './store.ts';
import type { Release } from './tool.ts';
import { runtimeTool, splitEntry } from './tools.ts';
import { elixirOtpMismatch } from './tools/elixir.ts';

/** Throws when the Elixir build cannot run on the Erlang/OTP of the `erlang` entry next to it. */
export async function assertElixirFits(entries: readonly string[], versions: ReadonlyMap<string, string>, signal?: AbortSignal): Promise<void> {
  const elixir = versions.get('elixir');
  const erlang = entries.find((entry) => splitEntry(entry)[0] === 'erlang');
  const otp = Number(/^\d+/.exec(versions.get('erlang') ?? '')?.[0]);
  if (elixir === undefined || erlang === undefined || !Number.isInteger(otp)) return;
  // The list (the one this run read, or the copy kept from the install) tells which OTP versions the release has builds
  // for. It is never fetched for this: without a copy, only an `-otp-N` build's own OTP is known. Hex.pm adds builds for
  // a newer OTP later, so an old copy only tells the oldest OTP.
  const kept = await keptReleases(runtimeTool('elixir'), hostTarget());
  signal?.throwIfAborted();
  const releases: Release[] = kept?.releases ?? [];
  const mismatch = elixirOtpMismatch(releases, elixir, otp, `${erlang} (${versions.get('erlang')})`, kept?.current ?? false);
  if (mismatch) throw new Error(mismatch);
}
