/** OpenPGP signatures (src/runtime/pgp.ts): real Node.js signatures against the pinned keys, and ones made wrong. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parsePublicKey, pinnedKeys, verifyDetached } from '../src/runtime/pgp.ts';
import { NODE_RELEASE_KEYS, SWIFT_RELEASE_KEYS } from '../src/runtime/pgp-keys.ts';
import { signDetached, TEST_KEY } from './fixtures/pgp.ts';

const fixture = (name: string) => fs.readFile(path.join(import.meta.dirname, 'fixtures', 'pgp', name));
const test = pinnedKeys([TEST_KEY]);
const swiftKeys = pinnedKeys(Object.values(SWIFT_RELEASE_KEYS).flat());
const data = Buffer.from('a  node-v1.0.0-linux-x64.tar.gz\n');

describe('OpenPGP signatures', () => {
  it('accepts a Node.js checksum list signed with a pinned RSA or Ed25519 key, and nothing changed in it', async () => {
    const keys = pinnedKeys(NODE_RELEASE_KEYS);
    for (const [version, fingerprint] of [['v24.11.0', 'C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C'], ['v26.10.0', '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356']]) {
      const sums = await fixture(`node-${version}-SHASUMS256.txt`);
      const signature = await fixture(`node-${version}-SHASUMS256.txt.sig`);
      assert.equal((await verifyDetached(sums, signature, keys, version)).fingerprint, fingerprint);
      const changed = Buffer.from(sums);
      changed[0] ^= 1;
      await assert.rejects(verifyDetached(changed, signature, keys, version), /the signature of v\S+ does not match it; nothing was installed/);
      await assert.rejects(verifyDetached(sums, signature, swiftKeys, version), new RegExp(`signed by ${fingerprint}, a key this Portler does not know`));
    }
  });

  it('reads every pinned key, and a file by stream', async () => {
    assert.ok(pinnedKeys(NODE_RELEASE_KEYS).length > 20);
    assert.ok(pinnedKeys(SWIFT_RELEASE_KEYS['6']!).some((key) => key.fingerprint === '52BB7E3DE28A71BE22EC05FFEF80A866B47A981F'));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'portler-pgp-'));
    try {
      await fs.writeFile(path.join(dir, 'file'), data);
      assert.equal((await verifyDetached(path.join(dir, 'file'), signDetached(data), test, 'file')).keyId, '344CEB09244D4208');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses SHA-1, SHA-224 with Ed25519, a text signature, an unknown critical subpacket, an expired signature and a cut one', async () => {
    assert.equal((await verifyDetached(data, signDetached(data, { hash: 10 }), test, 'x')).algorithm, 22);
    await assert.rejects(verifyDetached(data, signDetached(data, { hash: 2 }), test, 'x'), /uses hash 2, which Portler does not accept/);
    await assert.rejects(verifyDetached(data, signDetached(data, { hash: 11 }), test, 'x'), /uses hash 11, which Portler does not accept/);
    await assert.rejects(verifyDetached(data, signDetached(data, { type: 0x01 }), test, 'x'), /not an OpenPGP signature of a binary document/);
    await assert.rejects(verifyDetached(data, signDetached(data, { extra: Buffer.from([2, 0x80 | 40, 0]) }), test, 'x'), /critical subpacket \(40\)/);
    // Made in 2023, valid for a day.
    await assert.rejects(verifyDetached(data, signDetached(data, { extra: Buffer.from([5, 3, 0, 1, 0x51, 0x80]) }), test, 'x'), /has expired/);
    await assert.rejects(verifyDetached(data, signDetached(data).subarray(0, 40), test, 'x'), /the signature of x is not readable: a cut OpenPGP packet/);
    await assert.rejects(verifyDetached(data, Buffer.from('<html>not found</html>'), test, 'x'), /not an OpenPGP packet/);
    await assert.rejects(verifyDetached(data, Buffer.from([0xc2, 4, 4, 0, 1, 8]), test, 'x'), /a cut OpenPGP signature$/);
    await assert.rejects(verifyDetached(data, signDetached(data, { extra: Buffer.from([0xc0]) }), test, 'x'), /a cut OpenPGP signature subpacket/);
    await assert.rejects(verifyDetached(data, Buffer.concat([signDetached(data), Buffer.alloc(16 * 1024)]), test, 'x'), /larger than 16 KiB/);
  });

  it('refuses keys it cannot check: RSA under 2048 bits, another curve, other algorithms', () => {
    const rsa = (bits: number) => Buffer.concat([Buffer.from([4, 0, 0, 0, 0, 1, bits >> 8, bits & 0xff]), Buffer.alloc(bits / 8, 0xff), Buffer.from([0, 17, 1, 0, 1])]);
    assert.throws(() => parsePublicKey(rsa(1024)), /RSA of under 2048 bits/);
    assert.equal(parsePublicKey(rsa(2048)).size, 256);
    assert.throws(() => parsePublicKey(Buffer.from([4, 0, 0, 0, 0, 17, 0, 0])), /uses algorithm 17/);
    const edOther = Buffer.from(Buffer.from(TEST_KEY, 'base64'));
    edOther[8] ^= 1;
    assert.throws(() => parsePublicKey(edOther), /a curve other than Ed25519/);
  });
});
