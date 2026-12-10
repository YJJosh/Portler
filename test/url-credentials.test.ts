import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { maskUrlCredentials, urlCredentials } from '../src/util/url-credentials.ts';

describe('URL credentials', () => {
  it('finds passwords, also with a slash, and https user tokens', () => {
    assert.deepEqual(urlCredentials('postgres://app:s3cret@db:5432/app'), ['s3cret']);
    assert.deepEqual(urlCredentials('redis://:pa/ss@cache:6379'), ['pa/ss']);
    assert.deepEqual(urlCredentials('https://ghp_token@github.com/org/repo.git'), ['ghp_token']);
    assert.deepEqual(urlCredentials('https://user:123,abc@example.com/'), ['123,abc']);
    assert.deepEqual(urlCredentials('postgres://app:p@ss-word@db/app'), ['p@ss-word'], 'an unencoded @ stays in the password');
    assert.deepEqual(urlCredentials('postgres://app:p@ss,wo;rd@db/app'), ['p@ss,wo;rd']);
    assert.deepEqual(urlCredentials('postgres://u:p@h1:5432,h2:5432/db'), ['p'], 'a list of hosts');
    assert.equal(maskUrlCredentials('postgres://a:b@h1/x postgres://c:d@e@h2'), 'postgres://a:***@h1/x postgres://c:***@h2');
    assert.equal(maskUrlCredentials('redis://:pa/ss@cache:6379 and https://ghp_token@github.com/x'), 'redis://:***@cache:6379 and https://***@github.com/x');
  });

  it('leaves a port and an @ in the path alone', () => {
    for (const plain of [
      'http://localhost:4873/@scope/pkg',
      'https://unpkg.com/@scope/pkg',
      'https://example.com/a:b@c',
      'ssh://git@github.com/org/repo',
      'http://localhost:8080?email=alice@example.com',
      'https://api.example.com:8443#user@host',
      'https://example.com?to=a@b.c',
      'http://a:3000,http://b:3000/x@y',
      'http://[::1]:3000/@scope/pkg',
      'https://a.com,alice@example.com',
    ]) {
      assert.deepEqual(urlCredentials(plain), [], plain);
      assert.equal(maskUrlCredentials(plain), plain);
    }
  });
});
