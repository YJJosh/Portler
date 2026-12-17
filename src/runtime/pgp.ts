/**
 * Checks an OpenPGP detached signature (RFC 4880 v4, binary documents) against release keys pinned in Portler
 * (pgp-keys.ts), as Node.js signs its checksum lists and Swift its downloads. RSA and Ed25519 keys, SHA-2 hashes.
 */
import { createHash, createPublicKey, publicDecrypt, verify, constants, type KeyObject } from 'node:crypto';
import { createReadStream } from 'node:fs';

const ED25519_OID = Buffer.from('2b06010401da470f01', 'hex');
const HASHES: Record<number, { name: string; digestInfo: string }> = {
  8: { name: 'sha256', digestInfo: '3031300d060960864801650304020105000420' },
  9: { name: 'sha384', digestInfo: '3041300d060960864801650304020205000430' },
  10: { name: 'sha512', digestInfo: '3051300d060960864801650304020305000440' },
  11: { name: 'sha224', digestInfo: '302d300d06096086480165030402040500041c' },
};

interface Packet {
  tag: number;
  body: Buffer;
}

/** The packets in `data`; throws on a length that runs past the end or a partial length. */
export function readPackets(data: Buffer): Packet[] {
  const packets: Packet[] = [];
  let at = 0;
  while (at < data.length) {
    const head = data[at]!;
    if ((head & 0x80) === 0) throw new Error('not an OpenPGP packet');
    let tag: number;
    let length: number;
    if (head & 0x40) {
      tag = head & 0x3f;
      const first = data[at + 1];
      if (first === undefined) throw new Error('a cut OpenPGP packet');
      if (first < 192) {
        length = first;
        at += 2;
      } else if (first < 224) {
        if (at + 2 >= data.length) throw new Error('a cut OpenPGP packet');
        length = ((first - 192) << 8) + data[at + 2]! + 192;
        at += 3;
      } else if (first === 255) {
        if (at + 6 > data.length) throw new Error('a cut OpenPGP packet');
        length = data.readUInt32BE(at + 2);
        at += 6;
      } else {
        throw new Error('an OpenPGP packet of partial lengths');
      }
    } else {
      tag = (head >> 2) & 0x0f;
      const size = [1, 2, 4][head & 0x03];
      if (size === undefined) throw new Error('an OpenPGP packet of unknown length');
      if (at + 1 + size > data.length) throw new Error('a cut OpenPGP packet');
      length = size === 1 ? data[at + 1]! : size === 2 ? data.readUInt16BE(at + 1) : data.readUInt32BE(at + 1);
      at += 1 + size;
    }
    if (at + length > data.length) throw new Error('a cut OpenPGP packet');
    packets.push({ tag, body: data.subarray(at, at + length) });
    at += length;
  }
  return packets;
}

/** A multiprecision integer at `at`: its bytes and where the next field starts. */
function mpi(data: Buffer, at: number): { value: Buffer; next: number } {
  if (at + 2 > data.length) throw new Error('a cut OpenPGP number');
  const bytes = Math.ceil(data.readUInt16BE(at) / 8);
  if (at + 2 + bytes > data.length) throw new Error('a cut OpenPGP number');
  return { value: data.subarray(at + 2, at + 2 + bytes), next: at + 2 + bytes };
}

export interface PgpKey {
  /** Upper-case hex, as `gpg --fingerprint` prints it without spaces. */
  fingerprint: string;
  keyId: string;
  algorithm: 1 | 22;
  key: KeyObject;
  /** RSA only: the modulus length in bytes. */
  size: number;
}

/** A v4 public key or subkey packet body. RSA of at least 2048 bits and Ed25519 only. */
export function parsePublicKey(body: Buffer): PgpKey {
  if (body[0] !== 4) throw new Error('not a v4 OpenPGP key');
  const fingerprint = createHash('sha1')
    .update(Buffer.from([0x99, body.length >> 8, body.length & 0xff]))
    .update(body)
    .digest('hex')
    .toUpperCase();
  const algorithm = body[5];
  if (algorithm === 1) {
    const n = mpi(body, 6);
    const e = mpi(body, n.next);
    if (n.value.length < 256) throw new Error(`OpenPGP key ${fingerprint} is RSA of under 2048 bits`);
    const key = createPublicKey({ key: { kty: 'RSA', n: n.value.toString('base64url'), e: e.value.toString('base64url') }, format: 'jwk' });
    return { fingerprint, keyId: fingerprint.slice(-16), algorithm, key, size: n.value.length };
  }
  if (algorithm === 22) {
    const oidLength = body[6]!;
    const oid = body.subarray(7, 7 + oidLength);
    if (!oid.equals(ED25519_OID)) throw new Error(`OpenPGP key ${fingerprint} is EdDSA on a curve other than Ed25519`);
    const point = mpi(body, 7 + oidLength).value;
    if (point.length !== 33 || point[0] !== 0x40) throw new Error(`OpenPGP key ${fingerprint} is not a readable Ed25519 key`);
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: point.subarray(1).toString('base64url') }, format: 'jwk' });
    return { fingerprint, keyId: fingerprint.slice(-16), algorithm, key, size: 32 };
  }
  throw new Error(`OpenPGP key ${fingerprint} uses algorithm ${algorithm}, which Portler does not check`);
}

interface Signature {
  algorithm: number;
  hash: { name: string; digestInfo: string };
  /** What is hashed after the document: the signed part of the packet and its trailer. */
  trailer: Buffer;
  hashStart: Buffer;
  issuers: { fingerprints: string[]; keyIds: string[]; created?: number; expires?: number };
  values: Buffer[];
}

function subpackets(data: Buffer, hashed: boolean, into: Signature['issuers']): void {
  let at = 0;
  while (at < data.length) {
    const first = data[at]!;
    let length: number;
    if (first < 192) {
      length = first;
      at += 1;
    } else if (first < 255) {
      if (at + 1 >= data.length) throw new Error('a cut OpenPGP signature subpacket');
      length = ((first - 192) << 8) + data[at + 1]! + 192;
      at += 2;
    } else {
      if (at + 5 > data.length) throw new Error('a cut OpenPGP signature subpacket');
      length = data.readUInt32BE(at + 1);
      at += 5;
    }
    if (length < 1 || at + length > data.length) throw new Error('a cut OpenPGP signature subpacket');
    const type = data[at]! & 0x7f;
    const critical = (data[at]! & 0x80) !== 0;
    const content = data.subarray(at + 1, at + length);
    if (type === 16 && content.length === 8) into.keyIds.push(content.toString('hex').toUpperCase());
    else if (type === 33 && content[0] === 4 && content.length === 21) into.fingerprints.push(content.subarray(1).toString('hex').toUpperCase());
    else if (hashed && type === 2 && content.length === 4) into.created = content.readUInt32BE(0);
    else if (hashed && type === 3 && content.length === 4) into.expires = content.readUInt32BE(0);
    // RFC 4880 5.2.3.1: a critical subpacket the reader does not know makes the signature invalid.
    else if (critical) throw new Error(`the OpenPGP signature has a critical subpacket (${type}) Portler does not know`);
    at += length;
  }
}

const ARMOR = /^-----BEGIN PGP SIGNATURE-----\r?\n(?:[^\r\n]+\r?\n)*?\r?\n([A-Za-z0-9+/=\r\n]+?)(?:\r?\n=[A-Za-z0-9+/]{4})?\r?\n-----END PGP SIGNATURE-----\s*$/;

/** The packets of a signature file: binary, or ASCII-armored as newer Swift signatures are. */
function signatureBytes(data: Buffer): Buffer {
  const text = data.subarray(0, 40).toString('latin1');
  if (!text.startsWith('-----BEGIN PGP SIGNATURE-----')) return data;
  const match = ARMOR.exec(data.toString('latin1'));
  if (!match) throw new Error('an ASCII-armored signature Portler cannot read');
  return Buffer.from(match[1]!.replace(/\s+/g, ''), 'base64');
}

/** One v4 signature of a binary document, binary or ASCII-armored. */
export function parseSignature(data: Buffer): Signature {
  // A real one is under 2 KiB.
  if (data.length > 16 * 1024) throw new Error('an OpenPGP signature larger than 16 KiB');
  const packets = readPackets(signatureBytes(data));
  if (packets.length !== 1 || packets[0]!.tag !== 2) throw new Error('not a single OpenPGP signature');
  const body = packets[0]!.body;
  if (body.length < 6) throw new Error('a cut OpenPGP signature');
  if (body[0] !== 4) throw new Error('not a v4 OpenPGP signature');
  if (body[1] !== 0x00) throw new Error('not an OpenPGP signature of a binary document');
  const algorithm = body[2]!;
  const hash = HASHES[body[3]!];
  // RFC 9580 5.2.3.4: Ed25519 needs a hash of at least 256 bits.
  if (!hash || (algorithm === 22 && hash.name === 'sha224')) throw new Error(`the OpenPGP signature uses hash ${body[3]}, which Portler does not accept`);
  const hashedLength = body.readUInt16BE(4);
  const hashedEnd = 6 + hashedLength;
  if (hashedEnd + 2 > body.length) throw new Error('a cut OpenPGP signature');
  const unhashedLength = body.readUInt16BE(hashedEnd);
  const unhashedEnd = hashedEnd + 2 + unhashedLength;
  if (unhashedEnd + 2 > body.length) throw new Error('a cut OpenPGP signature');
  const issuers: Signature['issuers'] = { fingerprints: [], keyIds: [] };
  subpackets(body.subarray(6, hashedEnd), true, issuers);
  subpackets(body.subarray(hashedEnd + 2, unhashedEnd), false, issuers);
  if (issuers.created === undefined) throw new Error('an OpenPGP signature without a creation time');
  if (issuers.expires && issuers.created + issuers.expires < Date.now() / 1000) throw new Error('an OpenPGP signature that has expired');
  const signed = body.subarray(0, hashedEnd);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(signed.length);
  const values: Buffer[] = [];
  let at = unhashedEnd + 2;
  for (let count = algorithm === 22 ? 2 : 1; count > 0; count -= 1) {
    const read = mpi(body, at);
    values.push(read.value);
    at = read.next;
  }
  if (at !== body.length) throw new Error('an OpenPGP signature with extra data');
  if (algorithm === 22 && values.some((value) => value.length > 32)) throw new Error('an Ed25519 signature value longer than 32 bytes');
  return { algorithm, hash, trailer: Buffer.concat([signed, Buffer.from([0x04, 0xff]), length]), hashStart: body.subarray(unhashedEnd, unhashedEnd + 2), issuers, values };
}

function leftPad(value: Buffer, size: number): Buffer {
  if (value.length > size) throw new Error('an OpenPGP signature value too long for its key');
  return Buffer.concat([Buffer.alloc(size - value.length), value]);
}

function digestValid(signature: Signature, key: PgpKey, digest: Buffer): boolean {
  if (signature.algorithm !== key.algorithm) return false;
  if (key.algorithm === 22) return verify(null, digest, key.key, Buffer.concat(signature.values.map((value) => leftPad(value, 32))));
  let decoded: Buffer;
  try {
    decoded = publicDecrypt({ key: key.key, padding: constants.RSA_PKCS1_PADDING }, leftPad(signature.values[0]!, key.size));
  } catch {
    return false;
  }
  // EMSA-PKCS1-v1_5: the whole DigestInfo must match, not only the digest.
  return decoded.equals(Buffer.concat([Buffer.from(signature.hash.digestInfo, 'hex'), digest]));
}

/** The signature and the keys of `keys` it names as its signer; throws when it is not readable or names none. */
function signers(signature: Buffer, keys: readonly PgpKey[], name: string): { parsed: Signature; candidates: PgpKey[] } {
  let parsed: Signature;
  try {
    parsed = parseSignature(signature);
  } catch (error) {
    throw new Error(`the signature of ${name} is not readable: ${(error as Error).message}`);
  }
  const { fingerprints, keyIds } = parsed.issuers;
  const candidates = keys.filter((key) => fingerprints.includes(key.fingerprint) || keyIds.includes(key.keyId));
  if (candidates.length === 0) {
    const issuer = fingerprints[0] ?? keyIds[0] ?? 'an unnamed key';
    throw new Error(`${name} is signed by ${issuer}, a key this Portler does not know; a newer Portler may know it. Nothing was installed`);
  }
  return { parsed, candidates };
}

/** Throws unless `signature` is readable and names a key of `keys`: worth checking before a large download. */
export function assertKnownSigner(signature: Buffer, keys: readonly PgpKey[], name: string): void {
  signers(signature, keys, name);
}

/** The key of `keys` that made `signature` over `document` (a Buffer, or a file path read as a stream); throws when
 * none did. `name` is how errors name the document. */
export async function verifyDetached(document: Buffer | string, signature: Buffer, keys: readonly PgpKey[], name: string): Promise<PgpKey> {
  const { parsed, candidates } = signers(signature, keys, name);
  const hash = createHash(parsed.hash.name);
  if (Buffer.isBuffer(document)) hash.update(document);
  else for await (const chunk of createReadStream(document)) hash.update(chunk as Buffer);
  hash.update(parsed.trailer);
  const digest = hash.digest();
  const key = digest.subarray(0, 2).equals(parsed.hashStart) ? candidates.find((candidate) => digestValid(parsed, candidate, digest)) : undefined;
  if (!key) throw new Error(`the signature of ${name} does not match it; nothing was installed`);
  return key;
}

const testKeys: string[] = [];

/** For Portler's own tests: a key their fake release servers sign with (test/fixtures/pgp.ts). Portler never calls it. */
export function trustTestKey(body: string): void {
  testKeys.push(body);
}

/** Parses pinned keys: each a base64 public key or subkey packet body. */
export function pinnedKeys(bodies: readonly string[]): PgpKey[] {
  return [...bodies, ...testKeys].map((body) => parsePublicKey(Buffer.from(body, 'base64')));
}
