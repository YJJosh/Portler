/**
 * Checks a minisign signature (format: https://jedisct1.github.io/minisign/), as Zig signs its downloads: the key id,
 * the Ed25519 signature of the file ("Ed") or of its BLAKE2b-512 hash ("ED"), and the signed trusted comment.
 */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';

interface PublicKey {
  keyId: Buffer;
  key: KeyObject;
}

function publicKey(base64: string): PublicKey {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString('latin1') !== 'Ed') throw new Error('not a minisign public key');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.subarray(10).toString('base64url') }, format: 'jwk' });
  return { keyId: raw.subarray(2, 10), key };
}

async function blake2b512(file: string): Promise<Buffer> {
  const hash = createHash('blake2b512');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest();
}

/** Throws unless `signature` (the text of a .minisig file) signs `file` with `trustedKey` (base64, as minisign prints
 * it). Returns the trusted comment, which the key signs too. */
export async function verifyMinisign(file: string, signature: string, trustedKey: string, name: string): Promise<string> {
  const { keyId, key } = publicKey(trustedKey);
  const lines = signature.split(/\r?\n/);
  const trustedPrefix = 'trusted comment: ';
  if (lines.length < 4 || !lines[2]!.startsWith(trustedPrefix)) throw new Error(`the minisign signature of ${name} is not readable`);
  const sig = Buffer.from(lines[1]!, 'base64');
  const globalSig = Buffer.from(lines[3]!, 'base64');
  if (sig.length !== 74 || globalSig.length !== 64) throw new Error(`the minisign signature of ${name} is not readable`);
  const algorithm = sig.subarray(0, 2).toString('latin1');
  if (algorithm !== 'ED' && algorithm !== 'Ed') throw new Error(`the minisign signature of ${name} uses an unknown algorithm`);
  if (!sig.subarray(2, 10).equals(keyId)) throw new Error(`${name} is signed with another key than the project's`);
  const message = algorithm === 'ED' ? await blake2b512(file) : await fs.readFile(file);
  if (!verify(null, message, key, sig.subarray(10))) throw new Error(`the minisign signature of ${name} does not match the file; nothing was installed`);
  const comment = lines[2]!.slice(trustedPrefix.length);
  const trusted = Buffer.concat([sig.subarray(10), Buffer.from(comment, 'utf8')]);
  if (!verify(null, trusted, key, globalSig)) throw new Error(`the trusted comment in the minisign signature of ${name} was changed; nothing was installed`);
  return comment;
}
