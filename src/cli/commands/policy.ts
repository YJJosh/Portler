import { caFileLayers } from '../../net/ca.ts';
import { imageRuleLayers } from '../../net/images.ts';
import { mirrorRuleLayers } from '../../net/mirrors.ts';
import { proxySettings } from '../../net/proxy.ts';
import { currentPolicy, parseProxyUrl, systemPolicyPath, type NetworkLayer, type NetworkSource } from '../../net/settings.ts';
import { noticeOffByEnv } from '../../update/index.ts';
import type { ParsedArgs } from '../args.ts';
import { printJson, printTable } from '../table.ts';
import { printable } from '../../util/terminal.ts';

type Source = NetworkSource | 'built-in';

interface Row {
  setting: string;
  value: string;
  source: Source;
}

// A proxy URL may carry a login; it never shows. Read as the downloads read it.
function withoutLogin(value: string): string {
  const url = parseProxyUrl(value);
  if (!url) return '(not a URL)';
  return url.username === '' && url.password === '' ? value : `${url.protocol}//***@${url.host}`;
}

function listRows<T>(setting: string, layers: NetworkLayer<T[]>[], show: (item: T) => string): Row[] {
  const rows = layers.flatMap((layer) => layer.value.map((item) => ({ setting, value: show(item), source: layer.source })));
  return rows.length > 0 ? rows : [{ setting, value: '(none)', source: 'built-in' }];
}

/** `portler policy [--json]`: the admin policy file, and each network and update setting with where it comes from. */
export async function commandPolicy(args: ParsedArgs): Promise<number> {
  const policy = currentPolicy();
  const system = systemPolicyPath();
  const rule = (item: { from: string; to: string }): string => `${item.from} -> ${item.to}`;
  const rows: Row[] = [
    ...listRows('mirrors.urls', mirrorRuleLayers(), rule),
    ...listRows('mirrors.images', imageRuleLayers(), rule),
    ...listRows('ca_certs', caFileLayers(), (file) => file),
  ];
  const proxy = proxySettings();
  // A locked proxy is the whole setting: what it leaves out is none because of the policy.
  const unset: Source = policy?.locked.has('proxy') ? 'policy (locked)' : 'built-in';
  for (const name of ['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
    const setting = proxy[name];
    const value = name === 'no_proxy' ? setting?.value : setting && withoutLogin(setting.value);
    rows.push(setting ? { setting: `proxy.${name}`, value: value || '(none)', source: setting.source } : { setting: `proxy.${name}`, value: '(none)', source: unset });
  }
  const updates = policy?.updates ?? {};
  // As the notice decides: the policy's `false` holds; otherwise the environment can still turn it off.
  let check: Row = { setting: 'updates.check', value: 'true', source: updates.check === undefined ? 'built-in' : 'policy' };
  if (updates.check === false) check = { ...check, value: 'false', source: 'policy' };
  else if (noticeOffByEnv(process.env)) check = { ...check, value: 'false', source: 'environment' };
  rows.push(check, { setting: 'updates.self_update', value: String(updates.selfUpdate ?? true), source: updates.selfUpdate === undefined ? 'built-in' : 'policy' });
  if (updates.message !== undefined) rows.push({ setting: 'updates.message', value: updates.message, source: 'policy' });

  const file = policy ? { path: policy.file, from: policy.file === system ? 'system' : 'PORTLER_POLICY_FILE' } : null;
  if (args.json) {
    printJson({ policy: file && { ...file, locked: [...policy!.locked] }, systemPath: system, settings: rows });
    return 0;
  }
  if (!policy) process.stdout.write(`No admin policy (${system} does not exist).\n\n`);
  else {
    const locked = policy.locked.size > 0 ? `; locked: ${[...policy.locked].join(', ')}` : '';
    process.stdout.write(`Admin policy: ${printable(policy.file)}${file!.from === 'system' ? '' : ' (from PORTLER_POLICY_FILE)'}${locked}\n\n`);
  }
  printTable(['SETTING', 'VALUE', 'SOURCE'], rows.map((row) => [row.setting, printable(row.value), row.source]));
  return 0;
}
