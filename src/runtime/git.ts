/**
 * The commit a git tag names, with one small request: git's protocol v2 `ls-refs` over HTTPS, asking for that tag
 * only (a repository like Bun's has a ref list of several MB).
 */
import { fetchBytes } from './http.ts';

/** One pkt-line: its length (4 hex digits, itself included), then the text. */
function pktLine(text: string): string {
  return `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;
}

/** The commit `tag` points at in `repo` (`https://github.com/<owner>/<name>`); an annotated tag is peeled to its commit. */
export async function tagCommit(repo: string, tag: string, signal?: AbortSignal): Promise<string> {
  const body = `${pktLine('command=ls-refs\n')}0001${pktLine('peel\n')}${pktLine(`ref-prefix refs/tags/${tag}\n`)}0000`;
  const answer = (
    await fetchBytes(`${repo}.git/git-upload-pack`, signal, {
      type: 'application/x-git-upload-pack-request',
      body,
      headers: { 'git-protocol': 'version=2' },
    })
  ).toString('utf8');
  // `<oid> refs/tags/<tag>[ peeled:<oid>]`, one per pkt-line; the prefix also matches longer tags (v1.2.0 and v1.2.01).
  for (const line of answer.split('\n')) {
    const match = /^[0-9a-f]{4}([0-9a-f]{40}) refs\/tags\/(\S+)(?: peeled:([0-9a-f]{40}))?$/.exec(line);
    if (match && match[2] === tag) return match[3] ?? match[1]!;
  }
  throw new Error(`${repo} has no tag ${tag}`);
}
