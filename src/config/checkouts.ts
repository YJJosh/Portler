// Which project a checkout belongs to: the links of resolveLinkedCheckout, followed up to the main checkout.
import fs from 'node:fs/promises';
import { resolveLinkedCheckout } from './volumes.ts';
import { isObject, isString } from '../util/guards.ts';

/** A checkout's place in its project. Paths are the same project folder in each checkout, as real paths. */
export interface CheckoutLink {
  /** `null`: a linked checkout that is gone, of which only its source is still known. */
  kind: 'main' | 'worktree' | 'workspace' | null;
  /** The Workler workspace's name or the git worktree's branch; `null` for the main checkout. */
  name: string | null;
  /** The main checkout, where the links end; the checkout itself when it is one. */
  main: string;
  /** The checkout it was made from: the main one, or another workspace. `null` for the main checkout. */
  source: string | null;
  /** The source's `name`; `null` when the source is the main checkout. */
  sourceName: string | null;
  /** A Workler workspace made with `--target`, in a folder of its own. */
  target: boolean;
}

async function realPath(dir: string): Promise<string> {
  return fs.realpath(dir).catch(() => dir);
}

/** Reads the links of a folder that exists. A folder without a confirmed link is a main checkout. */
export async function readCheckoutLink(projectDir: string): Promise<CheckoutLink> {
  const own = await realPath(projectDir);
  const linked = await resolveLinkedCheckout(own);
  if (!linked) return { kind: 'main', name: null, main: own, source: null, sourceName: null, target: false };
  const source = await realPath(linked.source);
  const parent = await resolveLinkedCheckout(source);
  // Two configs could name each other as source.
  const seen = new Set([own, source]);
  let main = source;
  for (let next = parent; next; next = await resolveLinkedCheckout(main)) {
    const above = await realPath(next.source);
    if (seen.has(above)) break;
    seen.add(above);
    main = above;
  }
  return {
    kind: linked.kind === 'clone' ? 'workspace' : 'worktree',
    name: linked.name,
    main,
    source,
    sourceName: parent?.name ?? null,
    target: linked.target === true,
  };
}

/** A link as a project record keeps it. */
export function isCheckoutLink(value: unknown): value is CheckoutLink {
  const textOrNull = (field: unknown): boolean => field === null || isString(field);
  return isObject(value) && (value.kind === 'main' || value.kind === 'worktree' || value.kind === 'workspace') && isString(value.main)
    && textOrNull(value.name) && textOrNull(value.source) && textOrNull(value.sourceName) && typeof value.target === 'boolean';
}
