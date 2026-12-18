// Which project a checkout belongs to: the links of resolveLinkedCheckout, followed up to the main checkout.
import fs from 'node:fs/promises';
import path from 'node:path';
import { isBareRepository, resolveLinkedCheckout, type LinkedCheckout } from './volumes.ts';
import { isObject, isString } from '../util/guards.ts';

/** A checkout's place in its project. Paths are the same project folder in each checkout, as real paths. */
export interface CheckoutLink {
  /** `null`: a linked checkout that is gone, of which only its source is still known. */
  kind: 'main' | 'worktree' | 'workspace' | null;
  /** This checkout. */
  dir: string;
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

export async function realPath(dir: string): Promise<string> {
  return fs.realpath(dir).catch(() => dir);
}

/** The workspace's name, or the branch a git worktree has checked out (its folder's name without one). */
async function linkName({ name, gitDir }: LinkedCheckout): Promise<string> {
  if (gitDir === undefined) return name;
  const head = path.join(gitDir, 'HEAD');
  // A FIFO in its place would block the read.
  const text = (await fs.stat(head).catch(() => undefined))?.isFile() ? await fs.readFile(head, 'utf8').catch(() => '') : '';
  const branch = /^ref: refs\/heads\/(.+?)\s*$/.exec(text)?.[1];
  // A repository with the reftable format keeps its branches elsewhere and this in every HEAD.
  return branch === undefined || branch === '.invalid' ? name : branch;
}

/** The link of a checkout's root. A bare repository is the end, also inside another repository's checkout. */
async function linkAbove(root: string): Promise<LinkedCheckout | undefined> {
  return (await isBareRepository(root).catch(() => false)) ? undefined : resolveLinkedCheckout(root);
}

/** Reads the links of a folder that exists. A folder without a confirmed link is a main checkout. */
export async function readCheckoutLink(projectDir: string): Promise<CheckoutLink> {
  const dir = await realPath(projectDir);
  const own: CheckoutLink = { kind: 'main', dir, name: null, main: dir, source: null, sourceName: null, target: false };
  const linked = await resolveLinkedCheckout(dir);
  if (!linked) return own;
  // The links go from checkout to checkout; the project's place in them stays the same. Only the roots are resolved: a
  // subfolder that is a symbolic link in another checkout leads to some other project.
  const inCheckout = path.relative(linked.root, linked.source);
  const root = await realPath(linked.root);
  // A config that names its own checkout as source, through a symbolic link.
  if (path.join(root, inCheckout) === dir) return own;
  const parent = await linkAbove(root);
  const seen = new Set([root]);
  let main = root;
  for (let next = parent; next; next = await linkAbove(main)) {
    main = await realPath(next.root);
    // Configs that name each other as source: no checkout is the main one.
    if (seen.has(main)) return own;
    seen.add(main);
  }
  return {
    kind: linked.kind === 'clone' ? 'workspace' : 'worktree',
    dir,
    name: await linkName(linked),
    main: path.join(main, inCheckout),
    source: path.join(root, inCheckout),
    sourceName: parent ? await linkName(parent) : null,
    target: linked.target === true,
  };
}

/** A link as a project record keeps it. */
export function isCheckoutLink(value: unknown): value is CheckoutLink {
  const textOrNull = (field: unknown): boolean => field === null || isString(field);
  return isObject(value) && (value.kind === 'main' || value.kind === 'worktree' || value.kind === 'workspace') && isString(value.dir) && isString(value.main)
    && textOrNull(value.name) && textOrNull(value.source) && textOrNull(value.sourceName) && typeof value.target === 'boolean';
}
