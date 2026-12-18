/**
 * What Portler says when it meets something it does not know that a newer Portler may know: one text for every such
 * error, so a key from a newer release reads as "update" and not as a mistake in the file. It asks no server; the
 * daily update check's cached answer is used when there is one.
 */
import { VERSION } from '../constants.ts';
import { NewerPolicyError, policyIsBeingRead } from '../net/settings.ts';
import { installKind, installScript, knownNewerRelease, newerPolicyRefusal, selfUpdateRefusal, updateCommandFor } from './index.ts';

export const ISSUES_URL = 'https://github.com/YJJosh/Portler/issues';

// How each advice under an error opens. The texts and `opensAdvice` are both built from these.
const INDENT = '  ';
const UPDATE_OPENER = `You are on Portler ${VERSION}; a newer release may support this`;
const TYPO_OPENER = `If that is not a typo, a newer Portler may support it (you are on ${VERSION}).`;
const WRITTEN_FOR = ' is written for Portler ';
const SINCE = ' Things may have changed or been removed since.';

function opensAdvice(line: string): boolean {
  if (!line.startsWith(INDENT)) return false;
  const text = line.slice(INDENT.length);
  return text.startsWith(UPDATE_OPENER) || text.startsWith(TYPO_OPENER) || (text.includes(WRITTEN_FOR) && text.endsWith(SINCE));
}

/** What Portler says first of a file written for an older release line than its own: a warning, or advice under an error. */
export function writtenForOlderLine(file: string, key: string, written: string, current: string): string {
  return `${file}${WRITTEN_FOR}${written} ("${key}:") and this is Portler ${current}.${SINCE}`;
}

// `broken`: the policy is being read or cannot be read, so no command runs that needs it, `portler update` included.
function policyAnswer(): { refusal?: string; broken?: true } {
  if (policyIsBeingRead()) return { broken: true };
  let refusal: string | undefined;
  try {
    refusal = selfUpdateRefusal();
  } catch (error) {
    // A policy too new to apply is not set aside yet when the first files are read; what it says of updates holds.
    if (!(error instanceof NewerPolicyError)) return { broken: true };
    refusal = newerPolicyRefusal(error);
  }
  // An admin's message may span lines; advice is one line.
  return refusal === undefined ? {} : { refusal: refusal.trim().replace(/\s*[\r\n]+\s*/g, ' ') };
}

/** How to update this install, as a sentence; where the admin policy turns `portler update` off, what it says instead. */
export function updateAdvice(): string {
  const { refusal, broken } = policyAnswer();
  if (refusal !== undefined) return refusal;
  const kind = installKind();
  return `To update, run: ${broken && kind === 'binary' ? installScript() : updateCommandFor(kind)}`;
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
  if (typo) return `${INDENT}${TYPO_OPENER} ${update}`;
  const newer = knownNewerRelease();
  return [
    `${INDENT}${UPDATE_OPENER}${newer ? ` (${newer} is out)` : ''}. ${update}`,
    `${INDENT}If it still fails on the newest Portler, open an issue at ${ISSUES_URL}`,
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

// Advice runs from the first line that opens one to the end. Other indented lines (a command, a list) are not advice.
function adviceStart(message: string): number {
  let at = message.indexOf('\n');
  while (at !== -1) {
    const end = message.indexOf('\n', at + 1);
    if (opensAdvice(message.slice(at + 1, end === -1 ? undefined : end))) return at;
    at = end;
  }
  return message.length;
}

/** A message without the advice it ends with. */
export function withoutAdvice(message: string): string {
  return message.slice(0, adviceStart(message));
}

/** The advice a message ends with, from its line break on; empty when it has none. */
export function adviceOf(message: string): string {
  return message.slice(adviceStart(message));
}

/** `message` with `reword` applied to what it says, so text added at its end stays before the advice. */
export function beforeAdvice(message: string, reword: (fact: string) => string): string {
  const at = adviceStart(message);
  return `${reword(message.slice(0, at))}${message.slice(at)}`;
}
