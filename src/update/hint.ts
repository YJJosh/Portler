/**
 * What Portler says when it meets something it does not know that a newer Portler may know: one text for every such
 * error, so a key from a newer release reads as "update" and not as a mistake in the file. It asks no server; the
 * daily update check's cached answer is used when there is one.
 */
import { VERSION } from '../constants.ts';
import { policyIsBeingRead } from '../net/settings.ts';
import { installKind, knownNewerRelease, selfUpdateRefusal, updateCommandFor } from './index.ts';

export const ISSUES_URL = 'https://github.com/YJJosh/Portler/issues';

// The policy's answer is not there while its own file is read, and a policy that cannot be read gives none.
function policyRefusal(): string | undefined {
  if (policyIsBeingRead()) return undefined;
  try {
    return selfUpdateRefusal();
  } catch {
    return undefined;
  }
}

/** How to update this install, as a sentence; where the admin policy turns `portler update` off, what it says instead. */
export function updateAdvice(): string {
  return policyRefusal() ?? `To update, run: ${updateCommandFor(installKind())}`;
}

let withAdvice = true;

/**
 * `false` once this run has loaded a file written for an older release line (`version:`): its warning says what to
 * do, and "update" would say the opposite. An UnknownConfigError built from then on is its fact alone.
 */
export function adviseToUpdate(advise: boolean): void {
  withAdvice = advise;
}

function newerPortlerAdvice(typo: boolean): string {
  const update = updateAdvice();
  if (typo) return `  If that is not a typo, a newer Portler may support it (you are on ${VERSION}). ${update}`;
  const newer = knownNewerRelease();
  return [
    `  You are on Portler ${VERSION}; a newer release may support this${newer ? ` (${newer} is out)` : ''}. ${update}`,
    `  If it still fails on the newest Portler, open an issue at ${ISSUES_URL}`,
  ].join('\n');
}

/**
 * Portler refuses a key, value or name it does not know, which a newer Portler may know. The message is `fact` and,
 * on the lines after it, how to update. `typo`: the fact names a close match, so the advice is one short line.
 */
export class UnknownConfigError extends Error {
  override name = 'UnknownConfigError';
  readonly fact: string;

  constructor(fact: string, { typo = false }: { typo?: boolean } = {}) {
    super(withAdvice ? `${fact}\n${newerPortlerAdvice(typo)}` : fact);
    this.fact = fact;
  }
}

// Advice is the indented lines a message ends with; a message of several facts has none indented.
const ADVICE = /(?:\n {2}\S[^\n]*)+$/;

/** A message without the advice lines it ends with. */
export function withoutAdvice(message: string): string {
  return message.replace(ADVICE, '');
}

/** The advice lines a message ends with, from their line break on; empty when it has none. */
export function adviceOf(message: string): string {
  return ADVICE.exec(message)?.[0] ?? '';
}

/** `message` with `reword` applied to what it says, so text added at its end stays before the advice. */
export function beforeAdvice(message: string, reword: (fact: string) => string): string {
  return `${reword(withoutAdvice(message))}${adviceOf(message)}`;
}
