import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import type * as https from 'node:https';
import { dirname } from 'node:path';
import type { PageCursor } from '@loopwright/state';
import { canonical, type Json } from './boundary.js';
import { parseBoundedJson } from './context.js';
import { refuse } from './errors.js';
import type {
  CallExternalMcpToolOptions,
  InProcessMcpServer,
  InProcessMcpToolDefinition,
  WebOperationLedgerReader,
  WebOperationLedgerRecord,
} from './external-mcp.js';
import { decodeDocumentBytes, HtmlExtractError, htmlToMarkdown } from './html-extract.js';
import {
  fetchGuardedHttps,
  isAllowedWebDomain,
  MAX_SSRF_RESPONSE_BYTES,
  normalizeDnsHostname,
  SsrfGuardError,
  type GuardedDnsLookupFn,
} from './ssrf-guard.js';
import type { ToolResult } from './tools.js';

export const DEFAULT_WEB_FETCH_MAX_BYTES = 262_144;
export const DEFAULT_WEB_FETCH_MAX_CALLS = 16;
export const DEFAULT_WEB_FETCH_TIMEOUT_SECONDS = 15;
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 5;
export const DEFAULT_WEB_SEARCH_MAX_CALLS = 8;
export const DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS = 15;

export const MAX_WEB_LEDGER_SCAN_PAGES = 10_000;
export const WEB_LEDGER_SCAN_PAGE_SIZE = 100;
export const MAX_WEB_FETCH_CALLS_PER_RUN = 128;
export const MAX_WEB_SEARCH_CALLS_PER_RUN = 64;
export const MIN_WEB_FETCH_MAX_BYTES = 1_024;
export const MAX_WEB_SEARCH_QUERY_CHARS = 1_024;
export const MAX_WEB_USAGE_RECEIPT_BYTES = 4_096;
export const FRAMING_ENVELOPE_RESERVE_BYTES = 4_096;

const NONCE_HEX_RE = /^[0-9a-f]{32}$/;
const MIN_FRAMED_RESULT_BYTES = 256;
const FRAMING_ENVELOPE_LARGE_THRESHOLD_BYTES = FRAMING_ENVELOPE_RESERVE_BYTES + 512;
const FRAMING_ENVELOPE_RESERVE_SMALL_BYTES = 128;
const RECEIPT_JSON_MAX_NODES = 64;
const RECEIPT_JSON_MAX_ARRAY = 8;
const RECEIPT_JSON_MAX_PROPERTIES = 16;
const SEARCH_JSON_MAX_NODES = 65_536;
const SEARCH_JSON_MAX_ARRAY = 1_024;
const SEARCH_JSON_MAX_PROPERTIES = 256;
const MAX_BODY_TEMPLATE_DEPTH = 16;
const MIN_ENCODED_SECRET_LENGTH = 4;
const MIN_WEB_TIMEOUT_SECONDS = 1;
const MAX_WEB_TIMEOUT_SECONDS = 60;
const WEB_MAX_REDIRECTS = 3;
const MIN_WEB_SEARCH_MAX_RESULTS = 1;
const MAX_WEB_SEARCH_MAX_RESULTS = 20;
const FORBIDDEN_POINTER_SEGMENTS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface WebFetchToolConfig {
  readonly enabled: boolean;
  readonly allowedDomains: readonly string[];
  readonly maxBytes?: number | undefined;
  readonly maxCallsPerRun?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
}

export interface WebSearchToolConfig {
  readonly enabled: boolean;
  readonly provider: 'custom-http';
  readonly endpointUrl: string;
  readonly method?: 'GET' | 'POST' | undefined;
  readonly queryParam?: string | undefined;
  readonly bodyTemplate?: Readonly<Record<string, Json>> | undefined;
  readonly resultPointer: string;
  readonly apiKeyEnv?: string | undefined;
  readonly authHeader?: string | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly maxResults?: number | undefined;
  readonly maxCallsPerRun?: number | undefined;
  readonly timeoutSeconds?: number | undefined;
}

export interface WebToolsConfig {
  readonly fetch?: WebFetchToolConfig | undefined;
  readonly search?: WebSearchToolConfig | undefined;
}

export interface CreateWebMcpServerOptions {
  readonly config: WebToolsConfig;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
  readonly scrub?: ((text: string) => string) | undefined;
  readonly store?: WebOperationLedgerReader | undefined;
  readonly usageReceiptPath?: string | undefined;
  readonly ignoreEnvProxy?: boolean | undefined;
  readonly lookupImpl?: GuardedDnsLookupFn | undefined;
  readonly requestImpl?: typeof https.request | undefined;
  readonly nonceGenerator?: (() => string) | undefined;
}

export interface PersistedWebCallCounts {
  readonly fetchCalls: number;
  readonly searchCalls: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function isPlainArgsRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function stripGuidanceSentinels(text: string): string {
  return text.replace(/===[^\r\n]*?===/g, '[stripped-sentinel]');
}

export function escapeUntrustedDelimiters(text: string, tagName: string): string {
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`<(\\/?)\\s*${escapedTag}\\b`, 'gi'), `&lt;$1${tagName}`);
}

export function escapeUntrustedWebDelimiters(text: string): string {
  return escapeUntrustedDelimiters(text, 'untrusted_web_content');
}

export function frameUntrustedWebContent(
  rawText: string,
  options: {
    readonly source: string;
    readonly maxResultBytes: number;
    readonly scrub: (text: string) => string;
    readonly nonce?: string | undefined;
  },
): string {
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  if (!NONCE_HEX_RE.test(nonce)) {
    throw new Error('Invalid web framing nonce');
  }
  const maxResultBytes = Math.max(MIN_FRAMED_RESULT_BYTES, Math.floor(options.maxResultBytes));
  const envelopeMax = maxResultBytes > FRAMING_ENVELOPE_LARGE_THRESHOLD_BYTES
    ? maxResultBytes - FRAMING_ENVELOPE_RESERVE_BYTES
    : Math.max(0, maxResultBytes - FRAMING_ENVELOPE_RESERVE_SMALL_BYTES);

  const scrubbedBody = options.scrub(rawText);
  const sentinelFree = stripGuidanceSentinels(scrubbedBody);
  const escapedBody = escapeUntrustedWebDelimiters(sentinelFree);
  const safeSource = escapeUntrustedWebDelimiters(
    stripGuidanceSentinels(options.scrub(options.source)),
  ).replace(/["\r\n<>]/g, '');

  const openTag = `<untrusted_web_content nonce="${nonce}" source="${safeSource}">\n`;
  const closeTag = '\n</untrusted_web_content>';
  const truncNotice = '\n[Web content truncated to fit tool result byte limit.]';

  const fits = (body: string): boolean => {
    const candidate = options.scrub(`${openTag}${body}${closeTag}`);
    const shaped: ToolResult = { content: [{ type: 'text', text: candidate }], details: null };
    return Buffer.byteLength(canonical(shaped), 'utf8') <= envelopeMax;
  };

  if (fits(escapedBody)) {
    return options.scrub(`${openTag}${escapedBody}${closeTag}`);
  }

  const lines = escapedBody.split('\n');
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = `${lines.slice(0, mid).join('\n')}${truncNotice}`;
    if (fits(slice)) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0) {
    return options.scrub(`${openTag}${lines.slice(0, low).join('\n')}${truncNotice}${closeTag}`);
  }

  const codepoints = Array.from(escapedBody);
  let cpLow = 0;
  let cpHigh = codepoints.length;
  while (cpLow < cpHigh) {
    const mid = Math.ceil((cpLow + cpHigh) / 2);
    const slice = `${codepoints.slice(0, mid).join('')}${truncNotice}`;
    if (fits(slice)) {
      cpLow = mid;
    } else {
      cpHigh = mid - 1;
    }
  }
  if (cpLow > 0 || fits(truncNotice)) {
    return options.scrub(`${openTag}${codepoints.slice(0, cpLow).join('')}${truncNotice}${closeTag}`);
  }
  return options.scrub(`${openTag}${closeTag}`);
}

function isCountableWebLedgerRecord(record: WebOperationLedgerRecord): boolean {
  if (record.state === 'confirmed') {
    const outcome = (record.reconciliation ?? record.initialReceipt)?.outcome;
    return outcome !== 'not_executed';
  }
  if (record.state === 'unresolved') {
    return record.reconciliation?.outcome !== 'not_executed';
  }
  return false;
}

export function countPersistedWebCalls(
  store: WebOperationLedgerReader | null | undefined,
): PersistedWebCallCounts {
  if (store === undefined || store === null) {
    return { fetchCalls: 0, searchCalls: 0 };
  }
  let fetchCalls = 0;
  let searchCalls = 0;
  let cursor: PageCursor | null = null;
  for (let pageIdx = 0; pageIdx < MAX_WEB_LEDGER_SCAN_PAGES; pageIdx += 1) {
    const res = store.listOperations({ limit: WEB_LEDGER_SCAN_PAGE_SIZE, cursor });
    if (!res.ok) {
      throw new Error(`Failed to read web operation ledger: ${String(res.error)}`);
    }
    for (const item of res.value.items) {
      if (!isCountableWebLedgerRecord(item)) continue;
      if (item.intent.targetIdentity === 'mcp:web:fetch') {
        fetchCalls += 1;
      } else if (item.intent.targetIdentity === 'mcp:web:search') {
        searchCalls += 1;
      }
    }
    cursor = res.value.next;
    if (cursor === null) {
      return { fetchCalls, searchCalls };
    }
  }
  throw new Error(`Web operation ledger scan exceeded ${MAX_WEB_LEDGER_SCAN_PAGES} pages`);
}

async function readWebUsageReceipt(receiptPath: string): Promise<PersistedWebCallCounts> {
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(receiptPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { fetchCalls: 0, searchCalls: 0 };
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_WEB_USAGE_RECEIPT_BYTES) {
    throw new Error('Invalid web usage receipt file');
  }
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const fh = await open(receiptPath, fsConstants.O_RDONLY | noFollow);
  let raw: string;
  try {
    raw = await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
  const parsed = parseBoundedJson(raw, {
    nodes: RECEIPT_JSON_MAX_NODES,
    array: RECEIPT_JSON_MAX_ARRAY,
    properties: RECEIPT_JSON_MAX_PROPERTIES,
    schemaReferences: false,
  });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed web usage receipt JSON');
  }
  const rec = parsed as Record<string, Json>;
  if (
    rec['version'] !== 1
    || typeof rec['fetchCalls'] !== 'number'
    || !Number.isSafeInteger(rec['fetchCalls'])
    || rec['fetchCalls'] < 0
    || typeof rec['searchCalls'] !== 'number'
    || !Number.isSafeInteger(rec['searchCalls'])
    || rec['searchCalls'] < 0
  ) {
    throw new Error('Malformed web usage receipt counters');
  }
  return {
    fetchCalls: rec['fetchCalls'],
    searchCalls: rec['searchCalls'],
  };
}

async function writeWebUsageReceipt(receiptPath: string, counts: PersistedWebCallCounts): Promise<void> {
  await mkdir(dirname(receiptPath), { recursive: true, mode: 0o700 });
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const tmpPath = `${receiptPath}.${randomBytes(8).toString('hex')}.tmp`;
  const payload = Buffer.from(
    `${JSON.stringify({
      version: 1,
      fetchCalls: counts.fetchCalls,
      searchCalls: counts.searchCalls,
    })}\n`,
    'utf8',
  );
  const fh = await open(
    tmpPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
    0o600,
  );
  let closed = false;
  try {
    await fh.writeFile(payload);
    await fh.sync();
    await fh.close();
    closed = true;
    await rename(tmpPath, receiptPath);
  } catch (err) {
    if (!closed) {
      await fh.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function resolveRfc6901Pointer(root: Json, pointer: string): Json | undefined {
  if (pointer === '') return root;
  if (!pointer.startsWith('/')) return undefined;
  const segments = pointer.slice(1).split('/');
  let current: Json = root;
  for (const rawSeg of segments) {
    const token = rawSeg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (FORBIDDEN_POINTER_SEGMENTS.has(token)) return undefined;
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token)) return undefined;
      const idx = Number.parseInt(token, 10);
      if (idx < 0 || idx >= current.length) return undefined;
      current = current[idx]!;
    } else if (current !== null && typeof current === 'object') {
      const obj = current as Record<string, Json>;
      if (!Object.hasOwn(obj, token)) return undefined;
      current = obj[token]!;
    } else {
      return undefined;
    }
  }
  return current;
}

export function renderSearchBodyTemplate(
  template: Readonly<Record<string, Json>>,
  query: string,
  maxResults: number,
): Record<string, Json> {
  const cloneNode = (node: Json, depth: number): Json => {
    if (depth > MAX_BODY_TEMPLATE_DEPTH) {
      throw new Error(`bodyTemplate exceeded nesting depth ${MAX_BODY_TEMPLATE_DEPTH}`);
    }
    if (typeof node === 'string') {
      if (node === '{{query}}') return query;
      if (node === '{{maxResults}}') return maxResults;
      return node
        .replaceAll('{{query}}', query)
        .replaceAll('{{maxResults}}', String(maxResults));
    }
    if (Array.isArray(node)) {
      return node.map(item => cloneNode(item, depth + 1));
    }
    if (node !== null && typeof node === 'object') {
      const out: Record<string, Json> = Object.create(null) as Record<string, Json>;
      for (const [k, v] of Object.entries(node)) {
        if (FORBIDDEN_POINTER_SEGMENTS.has(k)) continue;
        out[k] = cloneNode(v, depth + 1);
      }
      return out;
    }
    return node;
  };
  return cloneNode(template as Json, 0) as Record<string, Json>;
}

function createApiKeyScrubber(
  baseScrub: (text: string) => string,
  apiKey: string | undefined,
): (text: string) => string {
  if (apiKey === undefined || apiKey.length === 0) {
    return baseScrub;
  }
  const variants = new Set<string>([apiKey]);
  if (apiKey.length >= MIN_ENCODED_SECRET_LENGTH) {
    variants.add(encodeURIComponent(apiKey));
    variants.add(Buffer.from(apiKey, 'utf8').toString('base64'));
    variants.add(JSON.stringify(apiKey).slice(1, -1));
  }
  const ordered = [...variants].filter(v => v.length > 0).sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = baseScrub(text);
    for (const secret of ordered) {
      if (out.includes(secret)) {
        out = out.replaceAll(secret, '[scrubbed]');
      }
    }
    return out;
  };
}

function isHtmlResponse(contentType: string | null, decodedText: string): boolean {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/xhtml+xml')) {
    return true;
  }
  if (ct === '') {
    const trimmed = decodedText.trimStart().slice(0, 64).toLowerCase();
    return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
  }
  return false;
}

function extractSearchResultUrl(item: Json): string | null {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = item as Record<string, Json>;
  for (const key of ['url', 'link', 'href']) {
    if (Object.hasOwn(obj, key) && typeof obj[key] === 'string') {
      return obj[key];
    }
  }
  return null;
}

function softError(message: string): ToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    details: null,
  };
}

export function createWebMcpServer(options: CreateWebMcpServerOptions): InProcessMcpServer {
  const fetchCfg = options.config.fetch;
  const searchCfg = options.config.search;
  const fetchEnabled = fetchCfg?.enabled === true;
  const searchEnabled = searchCfg?.enabled === true;
  const baseScrub = options.scrub ?? ((text: string) => text);
  const runtimeEnv = options.runtimeEnv ?? process.env;

  const rawSearchApiKey = searchEnabled && searchCfg?.apiKeyEnv !== undefined
    ? (Object.hasOwn(runtimeEnv, searchCfg.apiKeyEnv) ? runtimeEnv[searchCfg.apiKeyEnv]?.trim() : undefined)
    : undefined;
  const searchApiKey = rawSearchApiKey !== undefined && rawSearchApiKey.length > 0 ? rawSearchApiKey : undefined;
  const scrub = createApiKeyScrubber(baseScrub, searchApiKey);

  let validatedSearchEndpointHost: string | null = null;
  if (searchEnabled && searchCfg !== undefined) {
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(searchCfg.endpointUrl);
    } catch {
      throw new Error('Invalid spec.web.search.endpointUrl');
    }
    if (parsedEndpoint.protocol !== 'https:' || parsedEndpoint.username !== '' || parsedEndpoint.password !== '') {
      throw new Error('spec.web.search.endpointUrl must be a credential-free https:// URL');
    }
    const host = normalizeDnsHostname(parsedEndpoint.hostname);
    if (host === null) {
      throw new Error('spec.web.search.endpointUrl must target a valid DNS hostname');
    }
    validatedSearchEndpointHost = host;
  }

  const tools: InProcessMcpToolDefinition[] = [];
  if (fetchEnabled) {
    tools.push(Object.freeze({
      upstreamName: 'fetch',
      description: 'Read-only HTTPS web page fetch restricted to configured allowedDomains; returns untrusted content wrapped in nonce delimiters.',
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          url: { type: 'string', description: 'HTTPS URL to fetch (must match configured allowedDomains).' },
        },
        required: ['url'],
        additionalProperties: false,
      }),
    }));
  }
  if (searchEnabled) {
    tools.push(Object.freeze({
      upstreamName: 'search',
      description: 'Read-only web search via configured custom-http endpoint; returns untrusted search results wrapped in nonce delimiters.',
      inputSchema: Object.freeze({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query text.' },
          maxResults: { type: 'integer', minimum: 1, maximum: 20, description: 'Optional maximum number of results to return.' },
        },
        required: ['query'],
        additionalProperties: false,
      }),
    }));
  }

  let boundStore: WebOperationLedgerReader | null = options.store ?? null;
  let cachedLedgerStore: WebOperationLedgerReader | null = null;
  let cachedLedgerCounts: PersistedWebCallCounts | null = null;
  let inMemoryFetchCalls = 0;
  let inMemorySearchCalls = 0;
  let budgetMutex: Promise<void> = Promise.resolve();

  const withBudgetLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = budgetMutex;
    let release!: () => void;
    budgetMutex = new Promise<void>(resolveLock => {
      release = resolveLock;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  /**
   * Admit a web tool attempt up front before network dispatch.
   * `maxCallsPerRun` intentionally charges all admitted attempts—including calls later
   * blocked by SSRF/domain guards or returning HTTP errors—as an anti-probing defense.
   */
  const admitCall = async (kind: 'fetch' | 'search', maxCallsPerRun: number): Promise<boolean> =>
    withBudgetLock(async () => {
      let ledgerCounts: PersistedWebCallCounts;
      if (boundStore === null) {
        ledgerCounts = { fetchCalls: 0, searchCalls: 0 };
      } else if (cachedLedgerCounts !== null && cachedLedgerStore === boundStore) {
        ledgerCounts = cachedLedgerCounts;
      } else {
        ledgerCounts = countPersistedWebCalls(boundStore);
        cachedLedgerCounts = ledgerCounts;
        cachedLedgerStore = boundStore;
      }
      const receiptCounts = options.usageReceiptPath !== undefined
        ? await readWebUsageReceipt(options.usageReceiptPath)
        : { fetchCalls: 0, searchCalls: 0 };

      const used = kind === 'fetch'
        ? Math.max(inMemoryFetchCalls, receiptCounts.fetchCalls, ledgerCounts.fetchCalls)
        : Math.max(inMemorySearchCalls, receiptCounts.searchCalls, ledgerCounts.searchCalls);

      if (used >= maxCallsPerRun) {
        return false;
      }

      if (kind === 'fetch') {
        inMemoryFetchCalls = used + 1;
        inMemorySearchCalls = Math.max(inMemorySearchCalls, receiptCounts.searchCalls, ledgerCounts.searchCalls);
      } else {
        inMemorySearchCalls = used + 1;
        inMemoryFetchCalls = Math.max(inMemoryFetchCalls, receiptCounts.fetchCalls, ledgerCounts.fetchCalls);
      }

      if (cachedLedgerCounts !== null && cachedLedgerStore === boundStore) {
        cachedLedgerCounts = {
          fetchCalls: kind === 'fetch' ? cachedLedgerCounts.fetchCalls + 1 : cachedLedgerCounts.fetchCalls,
          searchCalls: kind === 'search' ? cachedLedgerCounts.searchCalls + 1 : cachedLedgerCounts.searchCalls,
        };
      }

      if (options.usageReceiptPath !== undefined) {
        await writeWebUsageReceipt(options.usageReceiptPath, {
          fetchCalls: inMemoryFetchCalls,
          searchCalls: inMemorySearchCalls,
        });
      }
      return true;
    });

  const handleFetch = async (
    args: Readonly<Record<string, unknown>>,
    callOptions: CallExternalMcpToolOptions,
  ): Promise<ToolResult> => {
    if (!fetchEnabled || fetchCfg === undefined) {
      refuse('TOOL_DENIED', '/mcp/mcp__web__fetch', { phase: 'tool' });
    }
    const keys = Object.keys(args);
    if (keys.some(k => k !== 'url') || typeof args['url'] !== 'string' || args['url'].trim().length === 0) {
      return softError('Invalid arguments for mcp__web__fetch: expected {"url": "https://..."}.');
    }
    const rawUrl = args['url'].trim();
    const maxBytes = clampInt(fetchCfg.maxBytes, DEFAULT_WEB_FETCH_MAX_BYTES, MIN_WEB_FETCH_MAX_BYTES, MAX_SSRF_RESPONSE_BYTES);
    const maxCallsPerRun = clampInt(fetchCfg.maxCallsPerRun, DEFAULT_WEB_FETCH_MAX_CALLS, 1, MAX_WEB_FETCH_CALLS_PER_RUN);
    const timeoutSeconds = clampInt(
      fetchCfg.timeoutSeconds,
      DEFAULT_WEB_FETCH_TIMEOUT_SECONDS,
      MIN_WEB_TIMEOUT_SECONDS,
      MAX_WEB_TIMEOUT_SECONDS,
    );

    const admitted = await admitCall('fetch', maxCallsPerRun);
    if (!admitted) {
      return softError(
        `Web fetch call limit reached for this run (maxCallsPerRun=${maxCallsPerRun}; all admitted attempts including blocked or failed calls count toward this limit).`,
      );
    }

    try {
      const res = await fetchGuardedHttps(rawUrl, {
        method: 'GET',
        allowedDomains: fetchCfg.allowedDomains,
        maxBytes,
        maxRedirects: WEB_MAX_REDIRECTS,
        timeoutMs: timeoutSeconds * 1000,
        signal: callOptions.signal,
        ignoreEnvProxy: options.ignoreEnvProxy,
        lookupImpl: options.lookupImpl,
        requestImpl: options.requestImpl,
      });

      if (res.status >= 400) {
        return softError(scrub(`Web fetch failed with HTTP ${res.status} for ${res.finalUrl}.`));
      }

      const decoded = decodeDocumentBytes(res.body, res.contentType, { maxBytes });
      const rendered = isHtmlResponse(res.contentType, decoded.text)
        ? htmlToMarkdown(decoded.text, { maxBytes: callOptions.maxResultBytes })
        : decoded.text;

      const framed = frameUntrustedWebContent(rendered, {
        source: res.finalUrl,
        maxResultBytes: callOptions.maxResultBytes,
        scrub,
        nonce: options.nonceGenerator?.(),
      });
      return { content: [{ type: 'text', text: framed }], details: null };
    } catch (error) {
      if (error instanceof SsrfGuardError) {
        if (error.code === 'SSRF_ABORTED' && callOptions.signal?.aborted) {
          throw error;
        }
        return softError(scrub(`Web fetch blocked (${error.code}): ${error.message}`));
      }
      if (error instanceof HtmlExtractError) {
        return softError(scrub(`Web fetch decode failed (${error.code}): ${error.message}`));
      }
      const detail = scrub(error instanceof Error ? error.message : String(error));
      return softError(`Web fetch failed: ${detail}`);
    }
  };

  const handleSearch = async (
    args: Readonly<Record<string, unknown>>,
    callOptions: CallExternalMcpToolOptions,
  ): Promise<ToolResult> => {
    if (!searchEnabled || searchCfg === undefined || validatedSearchEndpointHost === null) {
      refuse('TOOL_DENIED', '/mcp/mcp__web__search', { phase: 'tool' });
    }
    const keys = Object.keys(args);
    if (keys.some(k => k !== 'query' && k !== 'maxResults')) {
      return softError('Invalid arguments for mcp__web__search: expected {"query": "...", "maxResults"?: integer}.');
    }
    if (typeof args['query'] !== 'string' || args['query'].trim().length === 0 || args['query'].length > MAX_WEB_SEARCH_QUERY_CHARS) {
      return softError(`Invalid arguments for mcp__web__search: "query" must be a non-empty string of at most ${MAX_WEB_SEARCH_QUERY_CHARS} characters.`);
    }
    const query = args['query'].trim();
    const configMaxResults = clampInt(
      searchCfg.maxResults,
      DEFAULT_WEB_SEARCH_MAX_RESULTS,
      MIN_WEB_SEARCH_MAX_RESULTS,
      MAX_WEB_SEARCH_MAX_RESULTS,
    );
    let requestedMaxResults = configMaxResults;
    if (args['maxResults'] !== undefined) {
      if (
        typeof args['maxResults'] !== 'number'
        || !Number.isSafeInteger(args['maxResults'])
        || args['maxResults'] < MIN_WEB_SEARCH_MAX_RESULTS
        || args['maxResults'] > MAX_WEB_SEARCH_MAX_RESULTS
      ) {
        return softError(
          `Invalid arguments for mcp__web__search: "maxResults" must be an integer in ${MIN_WEB_SEARCH_MAX_RESULTS}..${MAX_WEB_SEARCH_MAX_RESULTS}.`,
        );
      }
      requestedMaxResults = Math.min(configMaxResults, args['maxResults']);
    }

    const maxCallsPerRun = clampInt(searchCfg.maxCallsPerRun, DEFAULT_WEB_SEARCH_MAX_CALLS, 1, MAX_WEB_SEARCH_CALLS_PER_RUN);
    const timeoutSeconds = clampInt(
      searchCfg.timeoutSeconds,
      DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
      MIN_WEB_TIMEOUT_SECONDS,
      MAX_WEB_TIMEOUT_SECONDS,
    );

    const admitted = await admitCall('search', maxCallsPerRun);
    if (!admitted) {
      return softError(
        `Web search call limit reached for this run (maxCallsPerRun=${maxCallsPerRun}; all admitted attempts including blocked or failed calls count toward this limit).`,
      );
    }

    const method = searchCfg.method ?? 'GET';
    const queryParam = searchCfg.queryParam ?? 'q';
    const authHeader = searchCfg.authHeader ?? 'Authorization';
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (searchApiKey !== undefined) {
      headers[authHeader] = authHeader.toLowerCase() === 'authorization'
        ? `Bearer ${searchApiKey}`
        : searchApiKey;
    }

    let targetUrl = searchCfg.endpointUrl;
    let body: string | undefined;
    if (method === 'GET') {
      const urlObj = new URL(searchCfg.endpointUrl);
      urlObj.searchParams.set(queryParam, query);
      targetUrl = urlObj.href;
    } else {
      headers['Content-Type'] = 'application/json';
      const payload = searchCfg.bodyTemplate !== undefined
        ? renderSearchBodyTemplate(searchCfg.bodyTemplate, query, requestedMaxResults)
        : { [queryParam]: query, maxResults: requestedMaxResults };
      body = JSON.stringify(payload);
    }

    try {
      const res = await fetchGuardedHttps(targetUrl, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        allowedDomains: [validatedSearchEndpointHost],
        sensitiveHeaders: [authHeader],
        maxBytes: MAX_SSRF_RESPONSE_BYTES,
        maxRedirects: WEB_MAX_REDIRECTS,
        timeoutMs: timeoutSeconds * 1000,
        signal: callOptions.signal,
        ignoreEnvProxy: options.ignoreEnvProxy,
        lookupImpl: options.lookupImpl,
        requestImpl: options.requestImpl,
      });

      if (res.status === 401 || res.status === 403) {
        return softError(`Web search failed with HTTP ${res.status} (authentication rejected by search endpoint).`);
      }
      if (res.status === 429) {
        return softError('Web search rate-limited with HTTP 429 (too many requests).');
      }
      if (res.status < 200 || res.status >= 300) {
        return softError(`Web search failed with HTTP ${res.status}.`);
      }

      const decoded = decodeDocumentBytes(res.body, res.contentType, { maxBytes: MAX_SSRF_RESPONSE_BYTES });
      let parsed: Json;
      try {
        parsed = parseBoundedJson(decoded.text, {
          nodes: SEARCH_JSON_MAX_NODES,
          array: SEARCH_JSON_MAX_ARRAY,
          properties: SEARCH_JSON_MAX_PROPERTIES,
          schemaReferences: false,
        });
      } catch {
        return softError('Web search endpoint returned malformed or oversized JSON.');
      }

      const targetList = resolveRfc6901Pointer(parsed, searchCfg.resultPointer);
      if (!Array.isArray(targetList)) {
        return softError(`Web search response at resultPointer "${searchCfg.resultPointer}" was not an array.`);
      }

      const domainFilter = searchCfg.allowedDomains !== undefined && searchCfg.allowedDomains.length > 0
        ? searchCfg.allowedDomains
        : null;

      const filtered: Json[] = [];
      for (const item of targetList) {
        if (domainFilter !== null) {
          const itemUrlStr = extractSearchResultUrl(item);
          if (itemUrlStr === null) continue;
          let parsedItemUrl: URL;
          try {
            parsedItemUrl = new URL(itemUrlStr);
          } catch {
            continue;
          }
          if (parsedItemUrl.protocol !== 'https:' || !isAllowedWebDomain(parsedItemUrl.hostname, domainFilter)) {
            continue;
          }
        }
        filtered.push(item);
        if (filtered.length >= requestedMaxResults) break;
      }

      const summaryText = JSON.stringify({ query, results: filtered }, null, 2);
      const framed = frameUntrustedWebContent(summaryText, {
        source: res.finalUrl,
        maxResultBytes: callOptions.maxResultBytes,
        scrub,
        nonce: options.nonceGenerator?.(),
      });
      return { content: [{ type: 'text', text: framed }], details: null };
    } catch (error) {
      if (error instanceof SsrfGuardError) {
        if (error.code === 'SSRF_ABORTED' && callOptions.signal?.aborted) {
          throw error;
        }
        return softError(scrub(`Web search blocked (${error.code}): ${error.message}`));
      }
      if (error instanceof HtmlExtractError) {
        return softError(scrub(`Web search decode failed (${error.code}): ${error.message}`));
      }
      const detail = scrub(error instanceof Error ? error.message : String(error));
      return softError(`Web search failed: ${detail}`);
    }
  };

  return Object.freeze<InProcessMcpServer>({
    id: 'web',
    tools: Object.freeze(tools),
    bindRunStore(store: WebOperationLedgerReader | null): void {
      boundStore = store;
      cachedLedgerStore = null;
      cachedLedgerCounts = null;
    },
    async callTool(
      upstreamName: string,
      args: Readonly<Record<string, unknown>>,
      callOptions: CallExternalMcpToolOptions,
    ): Promise<ToolResult> {
      if (!isPlainArgsRecord(args)) {
        return softError(`Invalid arguments for mcp__web__${upstreamName}: expected a plain JSON object.`);
      }
      if (upstreamName === 'fetch') {
        return handleFetch(args, callOptions);
      }
      if (upstreamName === 'search') {
        return handleSearch(args, callOptions);
      }
      refuse('TOOL_DENIED', `/mcp/mcp__web__${upstreamName}`, { phase: 'tool' });
    },
  });
}
