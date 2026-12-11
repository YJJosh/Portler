/** An OpenPGP key the test fixtures sign with, as nodejs.org and swift.org sign theirs. Only for tests. */
import { createHash, createPrivateKey, sign } from 'node:crypto';

const JWK = { kty: 'OKP', crv: 'Ed25519', x: 'nUfckZ-wLCml9MMklFpFLOZIDIfYeo8dKZlMd7L_ZIY', d: 'cQ0hc9KqRA-XfDh6H6j1j43tzlvLRsVm7cvsqDX_ii8' };
const privateKey = createPrivateKey({ key: JWK, format: 'jwk' });
const CREATED = Buffer.from([0x65, 0x00, 0x00, 0x00]);

function mpi(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const value = bytes.subarray(start);
  const bits = (value.length - 1) * 8 + (32 - Math.clz32(value[0]!));
  return Buffer.concat([Buffer.from([bits >> 8, bits & 0xff]), value]);
}

function packet(tag: number, body: Buffer): Buffer {
  if (body.length >= 192) throw new Error('test packets stay short');
  return Buffer.concat([Buffer.from([0xc0 | tag, body.length]), body]);
}

/** The public key packet body, base64, as pgp-keys.ts holds keys. */
export const TEST_KEY = Buffer.concat([
  Buffer.from([4]),
  CREATED,
  Buffer.from([22, 9]),
  Buffer.from('2b06010401da470f01', 'hex'),
  mpi(Buffer.concat([Buffer.from([0x40]), Buffer.from(JWK.x, 'base64url')])),
]).toString('base64');

const fingerprint = createHash('sha1')
  .update(Buffer.from([0x99, 0, Buffer.from(TEST_KEY, 'base64').length]))
  .update(Buffer.from(TEST_KEY, 'base64'))
  .digest();

/** A detached binary signature of `data` (v4, SHA-256 unless `hash` names another: 2 SHA-1, 10 SHA-512, 11 SHA-224), as a `.sig`
 * file holds it, with `extra` hashed subpackets. */
export function signDetached(data: Buffer, options: { hash?: 2 | 8 | 10 | 11; extra?: Buffer; type?: number } = {}): Buffer {
  const hash = options.hash ?? 8;
  const subpackets = Buffer.concat([Buffer.from([5, 2]), CREATED, Buffer.from([22, 33, 4]), fingerprint, options.extra ?? Buffer.alloc(0)]);
  const hashed = Buffer.concat([Buffer.from([4, options.type ?? 0x00, 22, hash, 0, subpackets.length]), subpackets]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(hashed.length);
  const digest = createHash({ 2: 'sha1', 8: 'sha256', 10: 'sha512', 11: 'sha224' }[hash])
    .update(data)
    .update(hashed)
    .update(Buffer.from([4, 0xff]))
    .update(length)
    .digest();
  const signature = sign(null, digest, privateKey);
  return packet(2, Buffer.concat([hashed, Buffer.from([0, 0]), digest.subarray(0, 2), mpi(signature.subarray(0, 32)), mpi(signature.subarray(32))]));
}
