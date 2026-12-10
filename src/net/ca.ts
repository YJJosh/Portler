/**
 * The certificate authorities Portler's downloads trust: Node's own list, the system's store (where Node can read it),
 * NODE_EXTRA_CA_CERTS, the files in PORTLER_CA_CERTS and the `ca_certs` of the user config and the admin policy. A company proxy or mirror
 * with its own CA then works without turning certificate checks off.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { networkLayers, type NetworkLayer } from './settings.ts';

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

type CertificateSource = 'default' | 'system' | 'bundled' | 'extra';
// tls.getCACertificates exists from Node 22.15; the types may be older.
const getCACertificates = (tls as unknown as { getCACertificates?: (type: CertificateSource) => string[] }).getCACertificates;

/** The CA files of each place that names them: PORTLER_CA_CERTS (separated like PATH) and NODE_EXTRA_CA_CERTS, and
 * the `ca_certs` of the user config and the policy. */
export function caFileLayers(env: NodeJS.ProcessEnv = process.env): NetworkLayer<string[]>[] {
  const listed = (env.PORTLER_CA_CERTS ?? '').split(path.delimiter).map((file) => file.trim()).filter(Boolean);
  const nodeExtra = env.NODE_EXTRA_CA_CERTS?.trim();
  // Node only warns about a missing NODE_EXTRA_CA_CERTS file, and did so at startup: no need to fail every download.
  const useNodeExtra = nodeExtra !== undefined && nodeExtra !== '' && existsSync(nodeExtra);
  return networkLayers('ca_certs', [...listed, ...(useNodeExtra ? [nodeExtra] : [])], (network) => network.caCerts, env);
}

/** Every extra CA file. Every place adds; none removes another's. */
export function extraCaFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(caFileLayers(env).flatMap((layer) => layer.value))];
}

/** The PEM certificates in `file`; throws naming the file when it has none or cannot be read. */
export function readCertificates(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read the CA certificate file ${file}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  const certificates = text.match(PEM_CERTIFICATE) ?? [];
  if (certificates.length === 0) throw new Error(`the CA certificate file ${file} has no PEM certificate`);
  return certificates;
}

/** The certificates of `files` as one PEM bundle, as a generated image build gets them. */
export function caBundle(files: string[]): string {
  return `${files.flatMap(readCertificates).join('\n')}\n`;
}

let cached: { key: string; certificates: string[] } | undefined;

/** Every certificate a download trusts. Read once per process and set of files. */
export function trustedCertificates(env: NodeJS.ProcessEnv = process.env): string[] {
  const files = extraCaFiles(env);
  const key = files.join('\n');
  if (cached?.key === key) return cached.certificates;
  // `bundled` leaves out what Node read from NODE_EXTRA_CA_CERTS at startup, which `files` covers either way.
  const base = getCACertificates?.('bundled') ?? [...tls.rootCertificates];
  let system: string[] = [];
  try {
    system = getCACertificates?.('system') ?? [];
  } catch {
    // A system store Node cannot read leaves the other sources.
  }
  const certificates = [...new Set([...base, ...system, ...files.flatMap(readCertificates)])];
  cached = { key, certificates };
  return certificates;
}
