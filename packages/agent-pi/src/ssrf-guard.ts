import dns, { type LookupAddress, type LookupOptions } from 'node:dns';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

export const MAX_SSRF_RESPONSE_BYTES = 2_097_152; // 2 MiB
export const MAX_SSRF_REDIRECTS = 3;
const MAX_LOCATION_BYTES = 4_096;
const ZLIB_CHUNK_SIZE = 16_384;
const ALL_128 = (1n << 128n) - 1n;

export type SsrfGuardErrorCode =
  | 'SSRF_INVALID_URL'
  | 'SSRF_SCHEME_FORBIDDEN'
  | 'SSRF_CREDENTIALS_FORBIDDEN'
  | 'SSRF_DOMAIN_NOT_ALLOWED'
  | 'SSRF_ADDRESS_BLOCKED'
  | 'SSRF_DNS_FAILED'
  | 'SSRF_DNS_EMPTY'
  | 'SSRF_PROXY_CONFIGURED'
  | 'SSRF_REDIRECT_INVALID'
  | 'SSRF_REDIRECT_LOOP'
  | 'SSRF_TOO_MANY_REDIRECTS'
  | 'SSRF_ENCODING_UNSUPPORTED'
  | 'SSRF_RESPONSE_TOO_LARGE'
  | 'SSRF_TIMEOUT'
  | 'SSRF_ABORTED'
  | 'SSRF_NETWORK_ERROR';

export class SsrfGuardError extends Error {
  readonly code: SsrfGuardErrorCode;

  constructor(
    code: SsrfGuardErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'SsrfGuardError';
    this.code = code;
  }
}

export interface IpClassification {
  readonly family: 4 | 6 | null;
  readonly blocked: boolean;
  readonly matchedCidr: string | null;
  readonly embeddedIpv4: string | null;
}

export interface WebFetchPolicy {
  readonly enabled: boolean;
  readonly allowedDomains: readonly string[];
  readonly maxBytes: number;
  readonly maxCallsPerRun: number;
  readonly timeoutSeconds: number;
}

export type GuardedDnsLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    addressOrList?: string | readonly LookupAddress[],
    family?: number,
  ) => void,
) => void;

export interface GuardedHttpsRequestOptions {
  readonly method?: 'GET' | 'POST' | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | Uint8Array | undefined;
  /** When defined, EVERY hop (including hop 0) must match `isAllowedWebDomain`. */
  readonly allowedDomains?: readonly string[] | undefined;
  /** Extra case-insensitive header names stripped on cross-origin redirects. */
  readonly sensitiveHeaders?: readonly string[] | undefined;
  /** Hard byte ceiling on BOTH raw wire bytes and decompressed output bytes (`1..2_097_152`). */
  readonly maxBytes: number;
  /** Maximum redirect hops (`0..3`, default `3`; 4th redirect fails closed). */
  readonly maxRedirects?: number | undefined;
  /** Total wall-clock budget in milliseconds across all hops, DNS, TLS, and body streaming. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  /** Code-only override to ignore env proxy vars while still forcing an isolated non-proxy Agent. */
  readonly ignoreEnvProxy?: boolean | undefined;
  /** Code-only DI seams for hermetic unit tests — NEVER wire to YAML or environment variables. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly execArgv?: readonly string[] | undefined;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly requestImpl?: typeof https.request | undefined;
}

export interface GuardedHttpsResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly contentType: string | null;
  readonly body: Buffer;
  readonly finalUrl: string;
  readonly redirectCount: number;
  readonly pinnedAddresses: readonly string[];
}

export interface WebDomainPattern {
  readonly wildcard: boolean;
  readonly baseDomain: string;
}

interface Ipv4CidrRule {
  readonly cidr: string;
  readonly network: number;
  readonly mask: number;
}

interface Ipv6CidrRule {
  readonly cidr: string;
  readonly network: bigint;
  readonly mask: bigint;
  readonly extractEmbeddedIpv4: ((addr: bigint) => number) | null;
}

const DEFAULT_SENSITIVE_HEADERS: readonly string[] = [
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
];

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const PROXY_ENV_KEYS: readonly string[] = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
];

export function unbracketHostname(raw: string): string {
  if (raw.startsWith('[') && raw.endsWith(']') && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  return raw;
}

export function parseIpv4ToUint32(raw: string): number | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 15) return null;
  const parts = raw.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function formatIpv4Uint32(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

export function parseIpv6ToBigInt(raw: string): bigint | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 45) return null;
  if (raw.includes('[') || raw.includes(']') || raw.includes('%')) return null;

  let working = raw;
  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4ToUint32(working.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  if (
    (working.startsWith(':') && !working.startsWith('::'))
    || (working.endsWith(':') && !working.endsWith('::'))
  ) {
    return null;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0]!.length === 0 ? [] : halves[0]!.split(':');
  const right = halves.length === 2 && halves[1]!.length > 0 ? halves[1]!.split(':') : [];

  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;

  const zeroCount = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  const groups = [...left, ...Array.from({ length: zeroCount }, () => '0'), ...right];
  if (groups.length !== 8) return null;

  let acc = 0n;
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    acc = (acc << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return acc;
}

function makeIpv4Rule(cidr: string): Ipv4CidrRule {
  const [ipText, prefixText] = cidr.split('/');
  const network = parseIpv4ToUint32(ipText ?? '');
  const prefix = Number.parseInt(prefixText ?? '', 10);
  if (network === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid IPv4 CIDR rule: ${cidr}`);
  }
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return Object.freeze({ cidr, network: (network & mask) >>> 0, mask });
}

function makeIpv6Rule(
  cidr: string,
  extractEmbeddedIpv4: ((addr: bigint) => number) | null = null,
): Ipv6CidrRule {
  const [ipText, prefixText] = cidr.split('/');
  const network = parseIpv6ToBigInt(ipText ?? '');
  const prefix = Number.parseInt(prefixText ?? '', 10);
  if (network === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    throw new Error(`Invalid IPv6 CIDR rule: ${cidr}`);
  }
  const mask = prefix === 0 ? 0n : ((ALL_128 << BigInt(128 - prefix)) & ALL_128);
  return Object.freeze({ cidr, network: network & mask, mask, extractEmbeddedIpv4 });
}

const low32 = (addr: bigint): number => Number(addr & 0xffffffffn);
const sixToFourV4 = (addr: bigint): number => Number((addr >> 80n) & 0xffffffffn);

const IPV4_BLOCKED_CIDRS: readonly Ipv4CidrRule[] = Object.freeze([
  makeIpv4Rule('0.0.0.0/8'),
  makeIpv4Rule('10.0.0.0/8'),
  makeIpv4Rule('100.64.0.0/10'), // CGNAT, includes Alibaba Cloud metadata 100.100.100.200
  makeIpv4Rule('127.0.0.0/8'),
  makeIpv4Rule('169.254.0.0/16'), // Link-local / IMDS 169.254.169.254
  makeIpv4Rule('172.16.0.0/12'),
  makeIpv4Rule('192.0.0.0/24'),
  makeIpv4Rule('192.168.0.0/16'),
  makeIpv4Rule('198.18.0.0/15'),
  makeIpv4Rule('224.0.0.0/4'),
  makeIpv4Rule('240.0.0.0/4'),
  makeIpv4Rule('255.255.255.255/32'),
]);

const IPV6_BLOCKED_CIDRS: readonly Ipv6CidrRule[] = Object.freeze([
  makeIpv6Rule('::/128'),
  makeIpv6Rule('::1/128'),
  makeIpv6Rule('::ffff:0:0/96', low32), // RFC 5156 §2.2 IPv4-mapped IPv6
  makeIpv6Rule('::/96', low32), // Deprecated IPv4-compatible IPv6
  makeIpv6Rule('::ffff:0:0:0/96', low32), // RFC 2765 SIIT IPv4-translated IPv6
  makeIpv6Rule('64:ff9b::/96', low32), // RFC 6052 well-known NAT64
  makeIpv6Rule('64:ff9b:1::/48'), // RFC 8215 local-use NAT64
  makeIpv6Rule('2001::/32'), // RFC 4380 Teredo
  makeIpv6Rule('2002::/16', sixToFourV4), // RFC 3056 6to4
  makeIpv6Rule('fc00::/7'), // RFC 4193 ULA, includes AWS IPv6 IMDS fd00:ec2::254
  makeIpv6Rule('fe80::/10'), // RFC 4291 link-local
  makeIpv6Rule('ff00::/8'), // Multicast
]);

function classifyIpv4Uint32(addr: number): IpClassification {
  for (const rule of IPV4_BLOCKED_CIDRS) {
    if (((addr & rule.mask) >>> 0) === rule.network) {
      return Object.freeze({
        family: 4,
        blocked: true,
        matchedCidr: rule.cidr,
        embeddedIpv4: null,
      });
    }
  }
  return Object.freeze({ family: 4, blocked: false, matchedCidr: null, embeddedIpv4: null });
}

export function classifyIpAddress(rawIp: string): IpClassification {
  if (typeof rawIp !== 'string' || rawIp.length === 0) {
    return Object.freeze({
      family: null,
      blocked: true,
      matchedCidr: 'invalid',
      embeddedIpv4: null,
    });
  }
  const v4 = parseIpv4ToUint32(rawIp);
  if (v4 !== null) {
    return classifyIpv4Uint32(v4);
  }
  const v6 = parseIpv6ToBigInt(rawIp);
  if (v6 !== null) {
    for (const rule of IPV6_BLOCKED_CIDRS) {
      if ((v6 & rule.mask) === rule.network) {
        let embeddedIpv4: string | null = null;
        let matchedCidr = rule.cidr;
        if (rule.extractEmbeddedIpv4 !== null) {
          const embedded = rule.extractEmbeddedIpv4(v6);
          embeddedIpv4 = formatIpv4Uint32(embedded);
          const embeddedClass = classifyIpv4Uint32(embedded);
          if (embeddedClass.matchedCidr !== null) {
            matchedCidr = `${rule.cidr}(${embeddedClass.matchedCidr})`;
          }
        }
        return Object.freeze({
          family: 6,
          blocked: true,
          matchedCidr,
          embeddedIpv4,
        });
      }
    }
    return Object.freeze({ family: 6, blocked: false, matchedCidr: null, embeddedIpv4: null });
  }
  return Object.freeze({
    family: null,
    blocked: true,
    matchedCidr: 'invalid',
    embeddedIpv4: null,
  });
}

export function isBlockedIpAddress(rawIp: string): boolean {
  return classifyIpAddress(rawIp).blocked;
}

export function isIpLiteral(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const host = unbracketHostname(raw);
  if (host.length === 0) return false;
  return (
    net.isIP(host) !== 0
    || parseIpv4ToUint32(host) !== null
    || parseIpv6ToBigInt(host) !== null
    || /^\d+$/.test(host)
  );
}

export function normalizeDnsHostname(rawHostname: string): string | null {
  if (typeof rawHostname !== 'string' || rawHostname.length === 0 || rawHostname.length > 253) {
    return null;
  }
  if (/[\\/?#@:[\]%\s]/.test(rawHostname) || rawHostname.includes('..')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${rawHostname}`);
  } catch {
    return null;
  }
  if (
    parsed.pathname !== '/'
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    return null;
  }
  const normalized = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (normalized.length === 0 || normalized.length > 253 || !normalized.includes('.')) {
    return null;
  }
  if (isIpLiteral(normalized)) {
    return null;
  }
  const labels = normalized.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  }
  const tld = labels.at(-1)!;
  if (/^\d+$/.test(tld) || !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    return null;
  }
  return normalized;
}

export function validateWebDomainPattern(rawPattern: string): WebDomainPattern | null {
  if (typeof rawPattern !== 'string') return null;
  const trimmed = rawPattern.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.includes('..')) return null;
  const stripped = trimmed.replace(/\.$/, '');
  if (stripped.startsWith('*.')) {
    const rawBase = stripped.slice(2);
    if (rawBase.includes('*')) return null;
    const baseDomain = normalizeDnsHostname(rawBase);
    if (baseDomain === null) return null;
    return Object.freeze({ wildcard: true, baseDomain });
  }
  if (stripped.includes('*')) return null;
  const baseDomain = normalizeDnsHostname(stripped);
  if (baseDomain === null) return null;
  return Object.freeze({ wildcard: false, baseDomain });
}

export function isAllowedWebDomain(
  rawHostname: string,
  allowedDomains: readonly string[],
): boolean {
  if (typeof rawHostname !== 'string' || rawHostname.startsWith('[')) return false;
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) return false;
  const host = normalizeDnsHostname(rawHostname);
  if (host === null) return false;
  for (const rawPattern of allowedDomains) {
    const pattern = validateWebDomainPattern(rawPattern);
    if (pattern === null) continue;
    if (pattern.wildcard) {
      const suffix = `.${pattern.baseDomain}`;
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === pattern.baseDomain) {
      return true;
    }
  }
  return false;
}

export function assertNoEnvProxyBypass(options?: {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly execArgv?: readonly string[] | undefined;
  readonly ignoreEnvProxy?: boolean | undefined;
}): void {
  if (options?.ignoreEnvProxy === true) return;
  const env = options?.env ?? process.env;
  const execArgv = options?.execArgv ?? process.execArgv;
  const useEnvProxyFlag = ['1', 'true', 'yes'].includes(
    (env['NODE_USE_ENV_PROXY'] ?? '').trim().toLowerCase(),
  );
  const nodeOptions = env['NODE_OPTIONS'] ?? '';
  const hasUseEnvProxy =
    useEnvProxyFlag
    || execArgv.includes('--use-env-proxy')
    || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(nodeOptions);
  const hasProxyVar = PROXY_ENV_KEYS.some((key) => (env[key] ?? '').trim().length > 0);
  if (hasUseEnvProxy && hasProxyVar) {
    throw new SsrfGuardError(
      'SSRF_PROXY_CONFIGURED',
      'outbound web fetch refused because HTTP(S)_PROXY/ALL_PROXY with NODE_USE_ENV_PROXY would bypass connection-time DNS SSRF pinning',
    );
  }
}

export function createGuardedLookup(
  lookupImpl: GuardedDnsLookupFn | undefined,
  onPinned?: (addresses: readonly string[]) => void,
  signal?: AbortSignal,
): (
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    addressOrList: string | LookupAddress[],
    family?: number,
  ) => void,
) => void {
  const resolver: GuardedDnsLookupFn =
    lookupImpl ?? (dns.lookup as unknown as GuardedDnsLookupFn);

  return (hostname, rawOptions, callback) => {
    let settled = false;
    const finishError = (err: NodeJS.ErrnoException): void => {
      if (settled) return;
      settled = true;
      callback(err, '', 0);
    };

    if (signal?.aborted) {
      finishError(new SsrfGuardError('SSRF_ABORTED', 'DNS lookup aborted'));
      return;
    }

    const callerWantsAll =
      typeof rawOptions === 'object' && rawOptions !== null && rawOptions.all === true;
    const numericFamily = typeof rawOptions === 'number' ? rawOptions : undefined;
    const queryOptions: LookupOptions = {
      ...(typeof rawOptions === 'object' && rawOptions !== null ? rawOptions : {}),
      ...(numericFamily !== undefined ? { family: numericFamily } : {}),
      all: true,
      verbatim: true,
    };

    resolver(hostname, queryOptions, (err, addressOrList, family) => {
      if (settled || signal?.aborted) return;
      if (err !== null && err !== undefined) {
        finishError(
          new SsrfGuardError(
            'SSRF_DNS_FAILED',
            `DNS lookup failed for "${hostname}": ${err.message}`,
            { cause: err },
          ),
        );
        return;
      }

      const rawList: LookupAddress[] = [];
      if (Array.isArray(addressOrList)) {
        for (const entry of addressOrList) {
          if (
            typeof entry !== 'object'
            || entry === null
            || typeof entry.address !== 'string'
            || (entry.family !== 4 && entry.family !== 6)
          ) {
            finishError(
              new SsrfGuardError(
                'SSRF_ADDRESS_BLOCKED',
                `DNS lookup returned malformed address entry for "${hostname}"`,
              ),
            );
            return;
          }
          rawList.push({ address: entry.address, family: entry.family });
        }
      } else if (typeof addressOrList === 'string') {
        const normalizedFamily = family === 6 ? 6 : 4;
        rawList.push({ address: addressOrList, family: normalizedFamily });
      }

      if (rawList.length === 0) {
        finishError(
          new SsrfGuardError(
            'SSRF_DNS_EMPTY',
            `DNS lookup returned zero addresses for "${hostname}"`,
          ),
        );
        return;
      }

      // Fail closed if ANY returned record is non-public or mismatches its family.
      for (const entry of rawList) {
        const classification = classifyIpAddress(entry.address);
        if (
          classification.family === null
          || classification.family !== entry.family
          || classification.blocked
        ) {
          finishError(
            new SsrfGuardError(
              'SSRF_ADDRESS_BLOCKED',
              `blocked non-public IP address "${entry.address}" (${classification.matchedCidr ?? 'invalid'}) resolved for "${hostname}"`,
            ),
          );
          return;
        }
      }

      onPinned?.(rawList.map((entry) => entry.address));
      settled = true;
      if (callerWantsAll) {
        callback(null, rawList);
      } else {
        callback(null, rawList[0]!.address, rawList[0]!.family);
      }
    });
  };
}

function cloneSafeHeaders(
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (input === undefined) return out;
  const proto: unknown = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw new SsrfGuardError('SSRF_INVALID_URL', 'request headers must be a plain or null-prototype object');
  }
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string') continue;
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc || !desc.enumerable || !('value' in desc) || typeof desc.value !== 'string') {
      continue;
    }
    if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(desc.value)) {
      throw new SsrfGuardError('SSRF_INVALID_URL', `header "${key}" contains control characters`);
    }
    out[key] = desc.value;
  }
  return out;
}

function deleteHeadersCaseInsensitive(
  headers: Record<string, string>,
  namesLower: ReadonlySet<string>,
): void {
  for (const key of Object.keys(headers)) {
    if (namesLower.has(key.toLowerCase())) {
      delete headers[key];
    }
  }
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, targetLower: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === targetLower);
}

function normalizeResponseHeaders(res: IncomingMessage): Readonly<Record<string, string>> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return Object.freeze(out);
}

function countRawLocationHeaders(rawHeaders: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? '').toLowerCase() === 'location') {
      count += 1;
    }
  }
  return count;
}

function isZlibDeflateHeader(b0: number, b1: number): boolean {
  return (b0 & 0x0f) === 0x08 && (b0 & 0x80) === 0 && (((b0 << 8) | b1) % 31 === 0);
}

function createBodyDecoder(
  encoding: string,
  maxBytes: number,
  deflateFirstTwoBytes?: readonly [number, number] | readonly [number],
): zlib.Gunzip | zlib.BrotliDecompress | zlib.Inflate | zlib.InflateRaw | null {
  if (encoding === '' || encoding === 'identity') return null;
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return zlib.createGunzip({ chunkSize: ZLIB_CHUNK_SIZE, maxOutputLength: maxBytes });
  }
  if (encoding === 'br') {
    return zlib.createBrotliDecompress({ chunkSize: ZLIB_CHUNK_SIZE, maxOutputLength: maxBytes });
  }
  if (encoding === 'deflate') {
    if (
      deflateFirstTwoBytes !== undefined
      && deflateFirstTwoBytes.length === 2
      && isZlibDeflateHeader(deflateFirstTwoBytes[0], deflateFirstTwoBytes[1])
    ) {
      return zlib.createInflate({ chunkSize: ZLIB_CHUNK_SIZE, maxOutputLength: maxBytes });
    }
    return zlib.createInflateRaw({ chunkSize: ZLIB_CHUNK_SIZE, maxOutputLength: maxBytes });
  }
  throw new SsrfGuardError(
    'SSRF_ENCODING_UNSUPPORTED',
    `unsupported or stacked Content-Encoding "${encoding}"`,
  );
}

function readBoundedResponseBody(
  res: IncomingMessage,
  maxBytes: number,
  abortAll: () => void,
  onSettleError: (err: SsrfGuardError) => void,
  onSettleOk: (body: Buffer) => void,
): () => void {
  const rawContentLength = res.headers['content-length'];
  if (typeof rawContentLength === 'string' && /^\d+$/.test(rawContentLength.trim())) {
    if (BigInt(rawContentLength.trim()) > BigInt(maxBytes)) {
      onSettleError(
        new SsrfGuardError(
          'SSRF_RESPONSE_TOO_LARGE',
          `Content-Length ${rawContentLength} exceeds maxBytes=${maxBytes}`,
        ),
      );
      return () => {};
    }
  }

  const rawEncoding = typeof res.headers['content-encoding'] === 'string'
    ? res.headers['content-encoding'].trim().toLowerCase()
    : '';
  if (
    rawEncoding !== ''
    && rawEncoding !== 'identity'
    && rawEncoding !== 'gzip'
    && rawEncoding !== 'x-gzip'
    && rawEncoding !== 'br'
    && rawEncoding !== 'deflate'
  ) {
    onSettleError(
      new SsrfGuardError(
        'SSRF_ENCODING_UNSUPPORTED',
        `unsupported or stacked Content-Encoding "${rawEncoding}"`,
      ),
    );
    return () => {};
  }

  let finished = false;
  let wireBytes = 0;
  let outBytes = 0;
  const chunks: Buffer[] = [];
  let decoder: ReturnType<typeof createBodyDecoder> = null;
  let deflateHeaderBuf = Buffer.alloc(0);

  const destroyDecoder = (): void => {
    if (decoder !== null && !decoder.destroyed) {
      decoder.destroy();
    }
  };

  const fail = (err: SsrfGuardError): void => {
    if (finished) return;
    finished = true;
    destroyDecoder();
    abortAll();
    onSettleError(err);
  };

  const succeed = (): void => {
    if (finished) return;
    finished = true;
    onSettleOk(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, outBytes));
  };

  const attachDecoder = (dec: NonNullable<ReturnType<typeof createBodyDecoder>>): void => {
    decoder = dec;
    dec.on('data', (chunk: Buffer) => {
      if (finished) return;
      outBytes += chunk.byteLength;
      if (outBytes > maxBytes) {
        fail(
          new SsrfGuardError(
            'SSRF_RESPONSE_TOO_LARGE',
            `decompressed response exceeded maxBytes=${maxBytes}`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    dec.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ERR_BUFFER_TOO_LARGE') {
        fail(
          new SsrfGuardError(
            'SSRF_RESPONSE_TOO_LARGE',
            `decompressed response exceeded maxBytes=${maxBytes}`,
            { cause: err },
          ),
        );
        return;
      }
      fail(
        new SsrfGuardError(
          'SSRF_NETWORK_ERROR',
          `response decompression failed: ${err.message}`,
          { cause: err },
        ),
      );
    });
    dec.on('end', succeed);
  };

  if (rawEncoding !== '' && rawEncoding !== 'identity' && rawEncoding !== 'deflate') {
    const dec = createBodyDecoder(rawEncoding, maxBytes);
    if (dec !== null) attachDecoder(dec);
  }

  const writeToDecoder = (chunk: Buffer): void => {
    if (decoder === null || finished) return;
    const canContinue = decoder.write(chunk);
    if (!canContinue && !res.destroyed) {
      res.pause();
      decoder.once('drain', () => {
        if (!finished && !res.destroyed) res.resume();
      });
    }
  };

  res.on('data', (rawChunk: Buffer | string) => {
    if (finished) return;
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
    wireBytes += chunk.byteLength;
    if (wireBytes > maxBytes) {
      fail(
        new SsrfGuardError(
          'SSRF_RESPONSE_TOO_LARGE',
          `wire response exceeded maxBytes=${maxBytes}`,
        ),
      );
      return;
    }

    if (rawEncoding === '' || rawEncoding === 'identity') {
      outBytes += chunk.byteLength;
      if (outBytes > maxBytes) {
        fail(
          new SsrfGuardError(
            'SSRF_RESPONSE_TOO_LARGE',
            `response exceeded maxBytes=${maxBytes}`,
          ),
        );
        return;
      }
      chunks.push(chunk);
      return;
    }

    if (rawEncoding === 'deflate' && decoder === null) {
      deflateHeaderBuf = Buffer.concat([deflateHeaderBuf, chunk]);
      if (deflateHeaderBuf.byteLength < 2) return;
      const dec = createBodyDecoder(
        'deflate',
        maxBytes,
        [deflateHeaderBuf[0]!, deflateHeaderBuf[1]!],
      );
      const pending = deflateHeaderBuf;
      deflateHeaderBuf = Buffer.alloc(0);
      if (dec !== null) {
        attachDecoder(dec);
        writeToDecoder(pending);
      }
      return;
    }

    writeToDecoder(chunk);
  });

  res.on('end', () => {
    if (finished) return;
    if (rawEncoding === '' || rawEncoding === 'identity') {
      succeed();
      return;
    }
    if (wireBytes === 0) {
      succeed();
      return;
    }
    if (rawEncoding === 'deflate' && decoder === null && deflateHeaderBuf.byteLength > 0) {
      const dec = createBodyDecoder('deflate', maxBytes, [deflateHeaderBuf[0]!]);
      const pending = deflateHeaderBuf;
      deflateHeaderBuf = Buffer.alloc(0);
      if (dec !== null) {
        attachDecoder(dec);
        dec.end(pending);
      }
      return;
    }
    decoder?.end();
  });

  res.on('error', (err: Error) => {
    fail(new SsrfGuardError('SSRF_NETWORK_ERROR', `response stream error: ${err.message}`, { cause: err }));
  });

  return destroyDecoder;
}

function validateHopUrl(
  rawUrl: string,
  allowedDomains: readonly string[] | undefined,
): { readonly url: URL; readonly unbracketedHost: string; readonly hostIsIp: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new SsrfGuardError('SSRF_INVALID_URL', `invalid URL "${rawUrl}"`, { cause: err });
  }
  parsed.hash = '';
  if (parsed.protocol !== 'https:') {
    throw new SsrfGuardError(
      'SSRF_SCHEME_FORBIDDEN',
      `only https:// URLs are permitted (got "${parsed.protocol}")`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfGuardError(
      'SSRF_CREDENTIALS_FORBIDDEN',
      'URL userinfo credentials are forbidden',
    );
  }
  const unbracketedHost = unbracketHostname(parsed.hostname);
  if (unbracketedHost.length === 0) {
    throw new SsrfGuardError('SSRF_INVALID_URL', `URL has empty hostname: "${rawUrl}"`);
  }
  const hostIsIp = isIpLiteral(unbracketedHost);
  if (hostIsIp) {
    // Node 26 https.request skips options.lookup for IP literals — check synchronously here.
    const classification = classifyIpAddress(unbracketedHost);
    if (classification.blocked) {
      throw new SsrfGuardError(
        'SSRF_ADDRESS_BLOCKED',
        `blocked non-public IP literal "${unbracketedHost}" (${classification.matchedCidr ?? 'invalid'})`,
      );
    }
  }
  if (allowedDomains !== undefined && !isAllowedWebDomain(parsed.hostname, allowedDomains)) {
    throw new SsrfGuardError(
      'SSRF_DOMAIN_NOT_ALLOWED',
      `hostname "${parsed.hostname}" is not permitted by allowedDomains`,
    );
  }
  return { url: parsed, unbracketedHost, hostIsIp };
}

export async function fetchGuardedHttps(
  rawUrl: string,
  options: GuardedHttpsRequestOptions,
): Promise<GuardedHttpsResponse> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    throw new SsrfGuardError('SSRF_INVALID_URL', 'URL must be a non-empty string');
  }
  if (
    !Number.isSafeInteger(options.maxBytes)
    || options.maxBytes < 1
    || options.maxBytes > MAX_SSRF_RESPONSE_BYTES
  ) {
    throw new SsrfGuardError(
      'SSRF_INVALID_URL',
      `maxBytes must be an integer between 1 and ${MAX_SSRF_RESPONSE_BYTES}`,
    );
  }
  const maxRedirects = options.maxRedirects ?? MAX_SSRF_REDIRECTS;
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > MAX_SSRF_REDIRECTS) {
    throw new SsrfGuardError(
      'SSRF_INVALID_URL',
      `maxRedirects must be an integer between 0 and ${MAX_SSRF_REDIRECTS}`,
    );
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new SsrfGuardError('SSRF_INVALID_URL', 'timeoutMs must be a positive safe integer');
  }
  if (options.signal?.aborted) {
    throw new SsrfGuardError('SSRF_ABORTED', 'request aborted before start');
  }

  // Fail closed on env proxy configuration before any DNS lookup or socket creation.
  assertNoEnvProxyBypass({
    env: options.env,
    execArgv: options.execArgv,
    ignoreEnvProxy: options.ignoreEnvProxy,
  });

  const sensitiveLower = new Set<string>(DEFAULT_SENSITIVE_HEADERS);
  for (const name of options.sensitiveHeaders ?? []) {
    if (typeof name === 'string' && name.trim().length > 0) {
      sensitiveLower.add(name.trim().toLowerCase());
    }
  }

  const requestFn = options.requestImpl ?? https.request;
  const currentHeaders = cloneSafeHeaders(options.headers);
  if (!hasHeaderCaseInsensitive(currentHeaders, 'accept-encoding')) {
    currentHeaders['Accept-Encoding'] = 'gzip, deflate, br';
  }
  let currentMethod: 'GET' | 'POST' = options.method ?? 'GET';
  let currentBody: Buffer | undefined =
    options.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? Buffer.from(options.body, 'utf8')
        : Buffer.from(options.body.buffer, options.body.byteOffset, options.body.byteLength);

  if (currentBody !== undefined && !hasHeaderCaseInsensitive(currentHeaders, 'content-length')) {
    currentHeaders['Content-Length'] = String(currentBody.byteLength);
  }

  const visited = new Set<string>();
  const pinnedAddresses: string[] = [];
  let currentUrlStr = rawUrl;

  const deadlineMs = performance.now() + options.timeoutMs;
  const wallController = new AbortController();
  let wallTimedOut = false;
  let callerAborted = false;

  const onCallerAbort = (): void => {
    callerAborted = true;
    wallController.abort(new SsrfGuardError('SSRF_ABORTED', 'request aborted by caller'));
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const wallTimer = setTimeout(() => {
    wallTimedOut = true;
    wallController.abort(
      new SsrfGuardError('SSRF_TIMEOUT', `request exceeded timeoutMs=${options.timeoutMs}`),
    );
  }, options.timeoutMs);

  const mapAbortReason = (fallback: unknown): SsrfGuardError => {
    if (wallTimedOut) {
      return new SsrfGuardError('SSRF_TIMEOUT', `request exceeded timeoutMs=${options.timeoutMs}`);
    }
    if (callerAborted || options.signal?.aborted) {
      return new SsrfGuardError('SSRF_ABORTED', 'request aborted by caller');
    }
    if (fallback instanceof SsrfGuardError) return fallback;
    const message = fallback instanceof Error ? fallback.message : String(fallback);
    return new SsrfGuardError('SSRF_NETWORK_ERROR', message, { cause: fallback });
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      if (performance.now() >= deadlineMs) {
        wallTimedOut = true;
        throw new SsrfGuardError('SSRF_TIMEOUT', `request exceeded timeoutMs=${options.timeoutMs}`);
      }
      if (options.signal?.aborted) {
        throw new SsrfGuardError('SSRF_ABORTED', 'request aborted by caller');
      }

      const { url, unbracketedHost, hostIsIp } = validateHopUrl(
        currentUrlStr,
        options.allowedDomains,
      );
      if (hop === 0) {
        visited.add(url.href);
      }

      const hopResult = await new Promise<
        | { readonly kind: 'redirect'; readonly status: number; readonly location: string }
        | { readonly kind: 'response'; readonly response: GuardedHttpsResponse }
      >((resolve, reject) => {
        let settled = false;
        let destroyDecoder: (() => void) | null = null;
        let activeRes: IncomingMessage | null = null;
        const agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
        let req: ReturnType<typeof https.request> | null = null;

        const destroyAll = (): void => {
          destroyDecoder?.();
          if (activeRes !== null && !activeRes.destroyed) activeRes.destroy();
          if (req !== null && !req.destroyed) req.destroy();
          agent.destroy();
        };

        const finishError = (err: unknown): void => {
          if (settled) return;
          settled = true;
          wallController.signal.removeEventListener('abort', onHopAbort);
          destroyAll();
          reject(mapAbortReason(err));
        };

        const onHopAbort = (): void => {
          finishError(wallController.signal.reason);
        };
        wallController.signal.addEventListener('abort', onHopAbort, { once: true });

        const guardedLookup = createGuardedLookup(
          options.lookupImpl,
          (addrs) => {
            pinnedAddresses.push(...addrs);
          },
          wallController.signal,
        );

        const port = url.port !== '' ? Number.parseInt(url.port, 10) : 443;
        const requestOptions: https.RequestOptions = {
          protocol: 'https:',
          hostname: unbracketedHost,
          ...(hostIsIp ? {} : { servername: unbracketedHost.toLowerCase().replace(/\.$/, '') }),
          port,
          path: `${url.pathname}${url.search}`,
          method: currentMethod,
          headers: { ...currentHeaders },
          agent,
          lookup: guardedLookup,
          signal: wallController.signal,
        };

        try {
          req = requestFn(requestOptions, (res) => {
            activeRes = res;
            const status = res.statusCode ?? 0;
            if (REDIRECT_STATUSES.has(status)) {
              const dupCount = countRawLocationHeaders(res.rawHeaders ?? []);
              const rawLocation = res.headers['location'];
              res.resume();
              destroyAll();
              if (dupCount > 1 || typeof rawLocation !== 'string' || rawLocation.length === 0) {
                finishError(
                  new SsrfGuardError(
                    'SSRF_REDIRECT_INVALID',
                    `redirect HTTP ${status} had missing or duplicate Location header`,
                  ),
                );
                return;
              }
              if (
                Buffer.byteLength(rawLocation, 'utf8') > MAX_LOCATION_BYTES
                || /[\r\n\0]/.test(rawLocation)
              ) {
                finishError(
                  new SsrfGuardError(
                    'SSRF_REDIRECT_INVALID',
                    'redirect Location header exceeded size bound or contained control characters',
                  ),
                );
                return;
              }
              if (settled) return;
              settled = true;
              wallController.signal.removeEventListener('abort', onHopAbort);
              resolve({ kind: 'redirect', status, location: rawLocation });
              return;
            }

            const normalizedHeaders = normalizeResponseHeaders(res);
            const contentType = normalizedHeaders['content-type'] ?? null;
            destroyDecoder = readBoundedResponseBody(
              res,
              options.maxBytes,
              destroyAll,
              (err) => finishError(err),
              (body) => {
                if (settled) return;
                settled = true;
                wallController.signal.removeEventListener('abort', onHopAbort);
                agent.destroy();
                resolve({
                  kind: 'response',
                  response: Object.freeze({
                    status,
                    headers: normalizedHeaders,
                    contentType,
                    body,
                    finalUrl: url.href,
                    redirectCount: hop,
                    pinnedAddresses: Object.freeze([...pinnedAddresses]),
                  }),
                });
              },
            );
          });
        } catch (err) {
          finishError(err);
          return;
        }

        req.on('error', (err: Error) => {
          finishError(err);
        });

        if (currentBody !== undefined && currentBody.byteLength > 0) {
          req.end(currentBody);
        } else {
          req.end();
        }
      });

      if (hopResult.kind === 'response') {
        return hopResult.response;
      }

      if (hop >= maxRedirects) {
        throw new SsrfGuardError(
          'SSRF_TOO_MANY_REDIRECTS',
          `exceeded maximum of ${maxRedirects} redirects`,
        );
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(hopResult.location, url);
      } catch (err) {
        throw new SsrfGuardError(
          'SSRF_REDIRECT_INVALID',
          `invalid redirect target "${hopResult.location}"`,
          { cause: err },
        );
      }
      nextUrl.hash = '';
      if (visited.has(nextUrl.href)) {
        throw new SsrfGuardError(
          'SSRF_REDIRECT_LOOP',
          `redirect loop detected targeting "${nextUrl.href}"`,
        );
      }
      visited.add(nextUrl.href);

      if (nextUrl.origin !== url.origin) {
        deleteHeadersCaseInsensitive(currentHeaders, sensitiveLower);
      }
      if (
        hopResult.status === 303
        || ((hopResult.status === 301 || hopResult.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        deleteHeadersCaseInsensitive(currentHeaders, new Set(['content-length', 'content-type']));
      }
      currentUrlStr = nextUrl.href;
    }

    throw new SsrfGuardError(
      'SSRF_TOO_MANY_REDIRECTS',
      `exceeded maximum of ${maxRedirects} redirects`,
    );
  } finally {
    clearTimeout(wallTimer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
