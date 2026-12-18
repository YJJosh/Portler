/** The admin policy: its file, the order of the network settings, its update settings and `portler policy`. */
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extraCaFiles } from '../src/net/ca.ts';
import { imageRules } from '../src/net/images.ts';
import { mirrorRules } from '../src/net/mirrors.ts';
import { proxyEnv, proxyFor, proxySettings, proxySource } from '../src/net/proxy.ts';
import { currentPolicy, NewerPolicyError, newerPolicy, parsePolicy, resetNetworkSettings, setNewerPolicyAside } from '../src/net/settings.ts';
import { available, backgroundCheckEnv, selfUpdateRefusal } from '../src/update/index.ts';

const cli = fileURLToPath(new URL('../bin/portler.ts', import.meta.url));
const dirs: string[] = [];
// This machine's own settings stay out of the tests, and come back after them.
const OWN_SETTINGS = [
  'PORTLER_CONFIG', 'PORTLER_POLICY_FILE', 'PORTLER_URL_REPLACEMENTS', 'PORTLER_IMAGE_REPLACEMENTS', 'PORTLER_NODE_MIRROR', 'PORTLER_GO_MIRROR',
  'PORTLER_CA_CERTS', 'NODE_EXTRA_CA_CERTS', 'PORTLER_NO_UPDATE_CHECK', 'NO_UPDATE_NOTIFIER', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
];
const previous = Object.fromEntries(OWN_SETTINGS.map((name) => [name, process.env[name]]));

beforeEach(() => {
  for (const name of OWN_SETTINGS) delete process.env[name];
  resetNetworkSettings();
});
afterEach(() => {
  resetNetworkSettings();
  for (const name of OWN_SETTINGS) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'portler-policy-')));
  dirs.push(dir);
  return dir;
}

/** Writes a policy only this user can change, and points PORTLER_POLICY_FILE at it. */
async function policy(lines: string[]): Promise<string> {
  const dir = await tempDir();
  const file = path.join(dir, 'policy.yml');
  await fs.writeFile(file, `${lines.join('\n')}\n`, { mode: 0o644 });
  await fs.chmod(file, 0o644);
  process.env.PORTLER_POLICY_FILE = file;
  return file;
}

async function userConfig(lines: string[]): Promise<void> {
  const file = path.join(await tempDir(), 'config.yml');
  await fs.writeFile(file, `${lines.join('\n')}\n`);
  process.env.PORTLER_CONFIG = file;
}

const FULL = [
  'version: 1',
  'network:',
  '  mirrors:',
  '    urls: { "https://nodejs.org/dist/": "https://policy.example/node/" }',
  '    images: { "docker.io/": "policy.example/docker/" }',
  '  ca_certs: [/etc/ssl/corp.pem]',
  '  proxy: { https: "http://policy-proxy.example:3128", no_proxy: [corp.example] }',
];

describe('the policy file', () => {
  it('reads the network and update settings', () => {
    const parsed = parsePolicy([...FULL, '  locked: [mirrors]', 'updates: { check: false, self_update: false, message: Use the company package }'].join('\n'), '/etc/portler/policy.yml');
    assert.deepEqual(parsed.network.urls, [{ from: 'https://nodejs.org/dist/', to: 'https://policy.example/node/' }]);
    assert.deepEqual(parsed.network.images, [{ from: 'docker.io/', to: 'policy.example/docker/' }]);
    assert.deepEqual(parsed.network.caCerts, ['/etc/ssl/corp.pem']);
    assert.deepEqual(parsed.network.proxy, { https_proxy: 'http://policy-proxy.example:3128', no_proxy: 'corp.example' });
    assert.deepEqual([...parsed.locked], ['mirrors']);
    assert.deepEqual(parsed.updates, { check: false, selfUpdate: false, message: 'Use the company package' });
    assert.deepEqual(parsePolicy('version: 1\n', '/p.yml').updates, {}, 'what a policy leaves out keeps Portler\'s default');
  });

  it('refuses anything it does not know, so a policy never half applies', () => {
    const refused: Array<[string, RegExp]> = [
      ['network: {}', /needs "version: 1"/],
      ['version: 2', /version 2, which needs a newer Portler/],
      ['version: 2.5', /needs "version: 1"/],
      ['version: 1\nexpose: { beyond_this_machine: deny }', /unknown key "expose"/],
      ['version: 1\nnetwork: { mirror: {} }', /network: unknown key "mirror"/],
      ['version: 1\nnetwork: { locked: [ca_certs] }', /network\.locked must be a list of "mirrors", "proxy"/],
      ['version: 1\nupdates: { check: "no" }', /updates\.check must be true or false/],
      ['version: 1\nnetwork: { logins: { a.example: { token_env: T } } }', /a policy holds no logins/],
      ['version: 1\nnetwork: { proxy: { https: "http://user:secret@proxy.example:3128" } }', /carries a login, which every user could read/],
      ['version: 1\nnetwork: { proxy: { https: "user:secret@proxy.example:3128" } }', /carries a login, which every user could read/],
      ['version: 1\nnetwork: { proxy: { http: "http://[not a host" } }', /network\.proxy\.http must be an http or https URL/],
      ['version: 1\nnetwork: { mirrors: { urls: { "https://a.example/": "https://u:p@m.example/" } } }', /carries a login/],
      ['version: 1\nnetwork: { mirrors: { urls: { "a.example/": "u:p@m.example/" } } }', /carries a login/],
      ['version: 1\nnetwork: { mirrors: { urls: { "https://a.example/": "//u:p@m.example/" } } }', /carries a login/],
      ['version: 1\nnetwork: { mirrors: { urls: { "https://a.example/": "https:///u:p@m.example/" } } }', /carries a login/],
      ['version: 1\nnetwork: { mirrors: { urls: { "https://a.example/": "/\\\\u:p@m.example/" } } }', /carries a login/],
      ['version: 1\nnetwork: { proxy: { https: " http://user:secret@proxy.example:3128" } }', /carries a login/],
      ['version: 1\nnetwork: { proxy: { https: "socks5://proxy.example:1080" } }', /network\.proxy\.https must be an http or https URL/],
    ];
    for (const [text, message] of refused) assert.throws(() => parsePolicy(text, '/p.yml'), message, text);
  });

  it('stops when someone else could change the file or its folder', async () => {
    const file = await policy(['version: 1']);
    assert.equal(currentPolicy()?.file, file);

    await fs.chmod(file, 0o664);
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /must belong to root or you and be writable only by its owner; Portler does not run until the admin policy is fixed/);

    await fs.chmod(file, 0o644);
    await fs.chmod(path.dirname(file), 0o777);
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /which must belong to root or you and be writable only by its owner/);
    await fs.chmod(path.dirname(file), 0o700);

    const link = path.join(path.dirname(file), 'link.yml');
    await fs.symlink(file, link);
    process.env.PORTLER_POLICY_FILE = link;
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /link\.yml is a symlink/);

    const folderLink = path.join(await tempDir(), 'folder');
    await fs.symlink(path.dirname(file), folderLink);
    process.env.PORTLER_POLICY_FILE = path.join(folderLink, 'policy.yml');
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /which is a symlink/);

    process.env.PORTLER_POLICY_FILE = path.join(file, 'policy.yml');
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /policy\.yml, which is not a folder/);

    const pipe = path.join(path.dirname(file), 'pipe.yml');
    spawnSync('mkfifo', [pipe]);
    process.env.PORTLER_POLICY_FILE = pipe;
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /pipe\.yml is not a plain file/, 'a named pipe is refused, not waited on');

    process.env.PORTLER_POLICY_FILE = path.join(path.dirname(file), 'missing.yml');
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /cannot be read \(ENOENT\)/, 'a policy named but not there is an error, not no policy');
  });
});

describe('the policy file on macOS', { skip: process.platform !== 'darwin' && 'macOS access control lists' }, () => {
  it('stops when an access control list lets others change the file or its folder', async () => {
    const file = await policy(['version: 1']);
    assert.equal(currentPolicy()?.file, file);
    spawnSync('chmod', ['+a', 'everyone allow write', file]);
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /or its folder has an access control list that lets others change it/);
    spawnSync('chmod', ['-N', file]);
    spawnSync('chmod', ['+a', 'everyone allow add_file,delete_child', path.dirname(file)]);
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), /access control list/);
    spawnSync('chmod', ['-N', path.dirname(file)]);
    spawnSync('chmod', ['+a', 'everyone deny write', file]);
    resetNetworkSettings();
    assert.equal(currentPolicy()?.file, file, 'a list that only takes rights away is fine');
  });
});

describe('the order of the network settings', () => {
  it('puts an unlocked policy after the environment and the user config', async () => {
    await policy(FULL);
    await userConfig(['mirrors:', '  urls: { "https://nodejs.org/dist/": "https://user.example/node/" }', '  images: { "docker.io/": "user.example/docker/" }', 'ca_certs: [/user/ca.pem]']);
    process.env.PORTLER_URL_REPLACEMENTS = '{"https://nodejs.org/dist/": "https://env.example/node/"}';
    process.env.PORTLER_CA_CERTS = '/env/ca.pem';

    assert.deepEqual(mirrorRules().map((rule) => rule.to), ['https://env.example/node/', 'https://user.example/node/', 'https://policy.example/node/']);
    assert.deepEqual(imageRules().map((rule) => rule.to), ['user.example/docker/', 'policy.example/docker/']);
    assert.deepEqual(extraCaFiles(), ['/env/ca.pem', '/user/ca.pem', '/etc/ssl/corp.pem'], 'every CA file is added; the policy\'s too');
  });

  it('puts a locked policy first', async () => {
    await policy([...FULL, '  locked: [mirrors, proxy]']);
    await userConfig(['mirrors:', '  urls: { "https://nodejs.org/dist/": "https://user.example/node/" }', 'proxy: { https: "http://user-proxy.example:1" }']);
    process.env.PORTLER_URL_REPLACEMENTS = '{"https://nodejs.org/dist/": "https://env.example/node/"}';
    process.env.HTTPS_PROXY = 'http://env-proxy.example:2';
    process.env.NO_PROXY = 'env.example';

    assert.deepEqual(mirrorRules().map((rule) => rule.to), ['https://policy.example/node/', 'https://env.example/node/', 'https://user.example/node/']);
    assert.deepEqual(imageRules().map((rule) => rule.to), ['policy.example/docker/']);
    const policyFile = process.env.PORTLER_POLICY_FILE!;
    assert.deepEqual(proxySettings(), {
      https_proxy: { value: 'http://policy-proxy.example:3128', source: 'policy (locked)', where: `network.proxy.https in the admin policy ${policyFile}` },
      no_proxy: { value: 'corp.example', source: 'policy (locked)', where: `network.proxy.no_proxy in the admin policy ${policyFile}` },
    });
    const env = proxyEnv();
    assert.equal(env.https_proxy, 'http://policy-proxy.example:3128');
    assert.equal(env.HTTPS_PROXY, 'http://policy-proxy.example:3128', 'the policy\'s proxy in both spellings, so mise and curl read the same');
    assert.equal(env.NO_PROXY, 'corp.example');
  });

  it('takes all of a locked proxy from the policy, NO_PROXY too', async () => {
    const file = await policy(['version: 1', 'network:', '  proxy: { https: "http://policy-proxy.example:3128" }', '  locked: [proxy]']);
    process.env.NO_PROXY = '*';
    process.env.HTTP_PROXY = 'http://env-proxy.example:2';
    await userConfig(['proxy: { http: "http://user-proxy.example:1", no_proxy: [a.example] }']);
    assert.deepEqual(proxySettings(), { https_proxy: { value: 'http://policy-proxy.example:3128', source: 'policy (locked)', where: `network.proxy.https in the admin policy ${file}` } });
    const env = proxyEnv();
    assert.equal(env.no_proxy ?? env.NO_PROXY, undefined, 'the environment\'s NO_PROXY cannot send downloads around a locked proxy');
    assert.equal(env.http_proxy ?? env.HTTP_PROXY, undefined, 'nor its HTTP_PROXY, nor the user config\'s');
  });

  it('sends a download through a locked proxy whatever the environment and the user config say, and names the policy as its source', async () => {
    const file = await policy(['version: 1', 'network:', '  proxy: { https: "http://policy-proxy.example:3128", no_proxy: [corp.example] }', '  locked: [proxy]']);
    await userConfig(['proxy: { https: "http://user-proxy.example:1", http: "http://user-proxy.example:1" }']);
    process.env.HTTPS_PROXY = 'http://env-proxy.example:2';
    process.env.ALL_PROXY = 'http://env-all.example:3';
    process.env.NO_PROXY = 'nodejs.org';
    const proxy = proxyFor(new URL('https://nodejs.org/dist/index.json'));
    assert.equal(proxy?.host, 'policy-proxy.example:3128', 'the environment\'s NO_PROXY does not bypass it');
    assert.equal(proxySource(proxy!), `network.proxy.https in the admin policy ${file}`);
    assert.equal(proxyFor(new URL('https://repo.corp.example/')), undefined, 'the policy\'s own no_proxy counts');
    assert.equal(proxyFor(new URL('http://deb.example/')), undefined, 'no http proxy in the policy: none, not the environment\'s ALL_PROXY or the user config\'s');
  });

  it('names the policy in the error about a proxy it cannot use', async () => {
    const file = await policy(['version: 1', 'network:', '  proxy: { https: "http://policy-proxy.example:3128" }']);
    assert.equal(proxySource(proxyFor(new URL('https://a.example/'))!), `network.proxy.https in the admin policy ${file}`);
    // A policy's proxy is checked when the policy is read; the message path is the same as for the user config's.
    process.env.HTTPS_PROXY = 'socks5://env:1080';
    assert.throws(() => proxyFor(new URL('https://a.example/')), /\(the proxy from HTTPS_PROXY\)$/, 'an unlocked policy\'s proxy is not used when the environment sets one');
  });

  it('fills each proxy from the first place that sets it, so an unlocked policy fills in what the others leave out', async () => {
    const file = await policy(FULL);
    await userConfig(['proxy: { http: "http://user-proxy.example:1" }']);
    assert.deepEqual(proxySettings(), {
      https_proxy: { value: 'http://policy-proxy.example:3128', source: 'policy', where: `network.proxy.https in the admin policy ${file}` },
      http_proxy: { value: 'http://user-proxy.example:1', source: 'user config', where: `proxy.http in ${process.env.PORTLER_CONFIG}` },
      no_proxy: { value: 'corp.example', source: 'policy', where: `network.proxy.no_proxy in the admin policy ${file}` },
    });

    process.env.HTTPS_PROXY = 'http://env-proxy.example:2';
    resetNetworkSettings();
    assert.equal(proxySettings().https_proxy!.where, 'HTTPS_PROXY', 'the environment comes before an unlocked policy');

    delete process.env.HTTPS_PROXY;
    process.env.ALL_PROXY = 'http://env-proxy.example:2';
    resetNetworkSettings();
    assert.deepEqual(Object.keys(proxySettings()), ['all_proxy', 'no_proxy'], 'ALL_PROXY names both protocols: the places after it set neither');
    assert.equal(proxySettings().all_proxy!.source, 'environment');
    assert.equal(proxyFor(new URL('https://a.example/'))?.host, 'env-proxy.example:2');
  });

  it('is what it was without a policy', async () => {
    await userConfig(['proxy: { https: "http://user-proxy.example:1", no_proxy: [user.example] }']);
    process.env.NO_PROXY = 'env.example';
    assert.deepEqual(proxySettings(), {
      https_proxy: { value: 'http://user-proxy.example:1', source: 'user config', where: `proxy.https in ${process.env.PORTLER_CONFIG}` },
      no_proxy: { value: 'env.example', source: 'environment', where: 'NO_PROXY' },
    });
  });
});

describe('updates', () => {
  it('names the policy\'s message instead of the update command', async () => {
    assert.match(available('9.0.0', 'binary'), /Run: portler update$/);
    await policy(['version: 1', 'updates: { self_update: false, message: Use the company package }']);
    assert.match(available('9.0.0', 'binary'), /\(you have [^)]+\)\. Use the company package$/);
  });
});

describe('the background update check', () => {
  it('names the policy and the user config by absolute path, as it runs in another folder', () => {
    const env = backgroundCheckEnv({ PORTLER_POLICY_FILE: 'policy.yml', PORTLER_CONFIG: './config.yml', OTHER: 'x' });
    assert.equal(env.PORTLER_POLICY_FILE, path.resolve('policy.yml'));
    assert.equal(env.PORTLER_CONFIG, path.resolve('config.yml'));
    assert.equal(env.OTHER, 'x');
    assert.equal(backgroundCheckEnv({}).PORTLER_POLICY_FILE, undefined);
  });
});

describe('a policy newer than this Portler', () => {
  it('reads only what it says about portler update, as version 1 writes it', () => {
    const newer = (text: string): NewerPolicyError => {
      try {
        parsePolicy(`version: 2\n${text}`, '/p.yml');
      } catch (error) {
        assert.ok(error instanceof NewerPolicyError, String(error));
        return error;
      }
      throw new Error('no error');
    };
    assert.equal(newer('trust: { required: true }').selfUpdate, true, 'new keys are not an error of their own; no update setting allows the update');
    assert.deepEqual([newer('updates: { self_update: false, message: Use the package }').selfUpdate, newer('updates: { self_update: false, message: Use the package }').updateMessage], [false, 'Use the package']);
    assert.equal(newer('updates: { self_update: true }').selfUpdate, true);
    assert.equal(newer('updates: { self_update: only-on-fridays }').selfUpdate, 'unreadable');
    assert.equal(newer('updates: [self_update]').selfUpdate, 'unreadable');
    assert.equal(newer('updates: { self_udpate: false }').selfUpdate, 'unreadable', 'a typo, or a key this Portler does not know, in the one part it still reads');
    assert.equal(newer('updates:').selfUpdate, 'unreadable', 'an explicit null is not "not set"');
    assert.equal(newer('updates: { self_update: }').selfUpdate, 'unreadable');
    assert.equal(newer('updates: { check: false }').selfUpdate, true);
  });

  it('applies none of its settings once set aside, but keeps its self_update for portler update', async () => {
    const file = await policy(['version: 2', 'network:', '  mirrors: { urls: { "https://nodejs.org/dist/": "https://policy.example/node/" } }',
      '  proxy: { https: "http://policy-proxy.example:3128" }', '  locked: [mirrors, proxy]', 'updates: { self_update: false, message: Use the package }']);
    assert.throws(() => currentPolicy(), /is version 2, which needs a newer Portler .*until then only update, down, ps, logs and interactive run/);
    assert.throws(() => mirrorRules(), NewerPolicyError, 'every later read stops too, until it is set aside');
    setNewerPolicyAside();
    assert.equal(currentPolicy(), undefined);
    assert.equal(newerPolicy()?.file, file);
    assert.deepEqual(mirrorRules(), [], 'no mirror rule of it');
    assert.deepEqual(proxySettings(), {}, 'no proxy of it');
    assert.equal(selfUpdateRefusal(), 'Use the package', 'a self_update: false it can read still holds');
  });

  it('refuses the update when it cannot read self_update, and allows it when the policy does not turn it off', async () => {
    await policy(['version: 2', 'updates: { self_update: { from: "2027-01-01" } }']);
    assert.throws(() => currentPolicy(), NewerPolicyError);
    setNewerPolicyAside();
    assert.match(selfUpdateRefusal()!, /is newer than this Portler reads, and its "updates" is not as this Portler reads it/);

    await policy(['version: 2', 'updates: { check: false }']);
    resetNetworkSettings();
    assert.throws(() => currentPolicy(), NewerPolicyError);
    setNewerPolicyAside();
    assert.equal(selfUpdateRefusal(), undefined);
  });
});

describe('portler policy and the commands', () => {
  async function run(file: string | undefined, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return runWith(file, {}, ...args);
  }

  async function runWith(file: string | undefined, extra: NodeJS.ProcessEnv, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const dir = await tempDir();
    const env: NodeJS.ProcessEnv = { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global') };
    for (const name of OWN_SETTINGS) delete env[name];
    Object.assign(env, extra);
    env.PORTLER_CONFIG = path.join(dir, 'config.yml');
    await fs.writeFile(env.PORTLER_CONFIG, '\n');
    await fs.writeFile(path.join(dir, 'portler.yml'), 'services:\n  api:\n    command: sleep 1\n');
    if (file) env.PORTLER_POLICY_FILE = file;
    return spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], { cwd: dir, env, encoding: 'utf8' });
  }

  it('shows each setting and where it comes from', async () => {
    const file = await policy([...FULL, '  locked: [mirrors]', 'updates: { self_update: false }']);
    const result = await run(file, 'policy', '--json');
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout) as { policy: { path: string; from: string; locked: string[] }; settings: Array<{ setting: string; value: string; source: string }> };
    assert.deepEqual(output.policy, { path: file, from: 'PORTLER_POLICY_FILE', locked: ['mirrors'] });
    const find = (setting: string): { value: string; source: string } | undefined => output.settings.find((row) => row.setting === setting);
    assert.deepEqual(find('mirrors.urls'), { setting: 'mirrors.urls', value: 'https://nodejs.org/dist/ -> https://policy.example/node/', source: 'policy (locked)' });
    assert.equal(find('ca_certs')?.source, 'policy');
    assert.deepEqual(find('proxy.https_proxy'), { setting: 'proxy.https_proxy', value: 'http://policy-proxy.example:3128', source: 'policy' });
    assert.deepEqual(find('updates.check'), { setting: 'updates.check', value: 'true', source: 'built-in' });
    assert.deepEqual(find('updates.self_update'), { setting: 'updates.self_update', value: 'false', source: 'policy' });

    const locked = await run(await policy(['version: 1', 'network: { locked: [proxy] }']), 'policy', '--json');
    const lockedRows = (JSON.parse(locked.stdout) as { settings: Array<{ setting: string; value: string; source: string }> }).settings;
    assert.deepEqual(lockedRows.filter((row) => row.setting.startsWith('proxy.')).map((row) => `${row.value} ${row.source}`), Array(4).fill('(none) policy (locked)'), 'a locked proxy that sets nothing is no proxy because of the policy');

    const table = await run(file, 'policy');
    assert.match(table.stdout, /^Admin policy: .*policy\.yml \(from PORTLER_POLICY_FILE\); locked: mirrors\n/);
    assert.match(table.stdout, /mirrors\.images +docker\.io\/ -> policy\.example\/docker\/ +policy \(locked\)/);
  });

  it('never shows a proxy login', async () => {
    const result = await runWith(undefined, { HTTPS_PROXY: 'http://user:p@ss@proxy.example:3128', HTTP_PROXY: 'bob:hunter2@other.example:8080' }, 'policy');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /user|p@ss|ss@|bob|hunter2/);
    assert.match(result.stdout, /proxy\.https_proxy +http:\/\/\*\*\*@proxy\.example:3128 +environment/);
    assert.match(result.stdout, /proxy\.http_proxy +http:\/\/\*\*\*@other\.example:8080 +environment/);
  });

  it('shows the update settings as the notice reads them', async () => {
    const file = await policy(['version: 1', 'updates: { check: true, message: Use the company package }']);
    const result = await runWith(file, { PORTLER_NO_UPDATE_CHECK: '1' }, 'policy', '--json');
    const rows = (JSON.parse(result.stdout) as { settings: Array<{ setting: string; value: string; source: string }> }).settings;
    assert.deepEqual(rows.find((row) => row.setting === 'updates.check'), { setting: 'updates.check', value: 'false', source: 'environment' }, 'only a false in the policy holds');
    assert.deepEqual(rows.find((row) => row.setting === 'updates.message'), { setting: 'updates.message', value: 'Use the company package', source: 'policy' });
  });

  it('refuses portler update when the policy turns it off', async () => {
    const file = await policy(['version: 1', 'updates: { self_update: false, message: Use the company package }']);
    const result = await run(file, 'update');
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '[portler] Use the company package\n');
  });

  it('stops every command on a broken policy, but not --version or --help', async () => {
    const file = await policy(['version: 1', 'trust: { required: true }']);
    const ps = await run(file, 'ps');
    assert.equal(ps.status, 1);
    assert.match(ps.stderr, /unknown key "trust".*Portler does not run until the admin policy is fixed/);
    assert.equal((await run(file, '--version')).status, 0);
    assert.equal((await run(file, '--help')).status, 0);
    assert.equal((await run(file, 'help')).status, 0);
  });

  const NEWER_WARNING = /^\[portler\] warning: the admin policy .*policy\.yml is newer than this Portler reads, so its mirror, CA and proxy settings do not apply to this command; update Portler to a version that reads it/m;

  it('runs ps, down and logs with a warning when the policy is only too new, and stops every other command', async () => {
    const file = await policy(['version: 2', 'trust: { required: true }']);
    for (const command of ['ps', 'down', 'logs']) {
      const result = await run(file, command);
      assert.match(result.stderr, NEWER_WARNING, command);
      assert.doesNotMatch(result.stderr, /until then only/, command);
      if (command !== 'logs') assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    }
    for (const command of ['up', 'policy', 'env']) {
      const result = await run(file, command);
      assert.equal(result.status, 1, command);
      assert.match(result.stderr, /is version 2, which needs a newer Portler \(this one reads version 1\); update Portler to a version that reads it, or ask whoever manages this machine; until then only update, down, ps, logs and interactive run/, command);
      assert.doesNotMatch(result.stderr, NEWER_WARNING, command);
    }
  });

  it('still stops ps when a too-new policy has another problem too', async () => {
    const file = await policy(['version: 2']);
    await fs.chmod(file, 0o666);
    const result = await run(file, 'ps');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /writable only by its owner; Portler does not run until the admin policy is fixed/);
  });

  it('looks up and refuses portler update by a too-new policy without its mirrors and proxy, but with its self_update', async () => {
    const server = http.createServer((request, response) => {
      if (request.url !== '/releases/latest') return response.writeHead(404).end();
      response.writeHead(302, { location: `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/tag/v99.0.0` }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      // Were its locked mirror rule applied, the lookup would go to /blocked/ and fail.
      const file = await policy(['version: 2', 'network:', `  mirrors: { urls: { "${base}/releases/": "${base}/blocked/" } }`, '  locked: [mirrors]']);
      const dir = await tempDir();
      const env: NodeJS.ProcessEnv = { ...process.env, PORTLER_GLOBAL_DIR: path.join(dir, 'global'), PORTLER_RELEASES_URL: `${base}/releases`, PORTLER_POLICY_FILE: file };
      const check = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(process.execPath, ['--experimental-strip-types', cli, 'update', '--check'], { cwd: dir, env }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }));
      });
      assert.equal(check.code, 0, check.stderr);
      assert.match(check.stderr, NEWER_WARNING);
      assert.match(check.stdout, /99\.0\.0 is available/);

      const refused = await policy(['version: 2', 'updates: { self_update: false, message: Use the package }']);
      const update = await run(refused, 'update');
      assert.equal(update.status, 1);
      assert.match(update.stderr, NEWER_WARNING);
      assert.match(update.stderr, /^\[portler\] Use the package$/m);
    } finally {
      server.close();
    }
  });
});
