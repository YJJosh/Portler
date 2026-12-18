/**
 * What Portler says when it meets something it does not know that a newer Portler may know: one text for every such
 * error, so a key from a newer release reads as "update" and not as a mistake in the file. It asks no server; the
 * daily update check's cached answer is used when there is one.
 */
import { VERSION } from '../constants.ts';
import { installKind, knownNewerRelease, updateCommandFor } from './index.ts';

export const ISSUES_URL = 'https://github.com/YJJosh/Portler/issues';

/** How to update this install, as a sentence. */
export function updateAdvice(): string {
  return `To update, run: ${updateCommandFor(installKind())}`;
}

function newerPortlerAdvice(typo: boolean): string {
  const update = updateAdvice();
  if (typo) return `  If that is not a typo, it may be something from a newer Portler than this ${VERSION}. ${update}`;
  const newer = knownNewerRelease();
  return [
    `  This is Portler ${VERSION}; this may be something from a newer Portler${newer ? ` (${newer} is out)` : ''}. ${update}`,
    `  If the newest Portler says the same, open an issue at ${ISSUES_URL}`,
  ].join('\n');
}

/**
 * Portler refuses a key, value or name it does not know, which a newer Portler may know. The message is `fact` and,
 * on the lines after it, how to update. `typo`: the fact names a close match, so the advice is one short line.
 */
export class UnknownConfigError extends Error {
  override name = 'UnknownConfigError';
  readonly fact: string;
  readonly typo: boolean;

  constructor(fact: string, { typo = false }: { typo?: boolean } = {}) {
    super(`${fact}\n${newerPortlerAdvice(typo)}`);
    this.fact = fact;
    this.typo = typo;
  }
}

/** A message without the advice on the lines after its first. */
export function withoutAdvice(message: string): string {
  return message.split('\n', 1)[0]!;
}

/** The lines after a message's first, with their line break; empty when it has one line. */
export function adviceOf(message: string): string {
  return message.slice(withoutAdvice(message).length);
}

/** `error` with `reword` applied to what it says, so text added at its end stays before the advice. */
export function reworded(error: unknown, reword: (fact: string) => string): Error {
  if (error instanceof UnknownConfigError) return new UnknownConfigError(reword(error.fact), { typo: error.typo });
  return new Error(reword((error as Error).message));
}
