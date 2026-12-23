import { constants as fsConstants } from 'node:fs';
import { access, lstat, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  type McpFetch,
  type McpTransport,
  type Tool,
} from '@earendil-works/pi-mcp';
import type { PageCursor } from '@loopwright/state';
import { list } from './boundary.js';
import { PiFailure, refuse } from './errors.js';
import type { ExternalMcpExecutorPort } from './execution.js';
import { clampToolResultBytes, type ToolResult } from './tools.js';
import { SsrfGuardError } from './ssrf-guard.js';

export type { ExternalMcpExecutorPort, ToolResult };

export const RESERVED_MCP_SERVER_IDS: ReadonlySet<string> = new Set(['workspace', 'web']);

export const EXTERNAL_MCP_TOOL_NAME_PATTERN = /^mcp__([a-z][a-z0-9]*(?:[_-][a-z0-9]+)*)__([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)$/;
const MCP_SERVER_ID_PATTERN = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;
const MAX_MCP_SERVER_ID_LENGTH = 24;
const MAX_PROVIDER_TOOL_NAME_LENGTH = 64;
const BARE_EXECUTABLE_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/;
const DEFAULT_TRUSTED_PATH = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const MAX_MCP_MESSAGE_BYTES = 16_777_216;
const MAX_MCP_STDERR_BYTES = 65_536;
const MAX_TOOLS_PER_SERVER = 64;
const MAX_TOTAL_EXTERNAL_MCP_TOOLS = 120;

export interface ExternalMcpStdioServerConfig {
  readonly id: string;
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly includeTools?: readonly string[] | undefined;
  readonly required?: boolean | undefined;
}

export interface ExternalMcpHttpServerConfig {
  readonly id: string;
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly fetchImpl?: McpFetch | undefined;
  readonly allowInsecureHttp?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly includeTools?: readonly string[] | undefined;
  readonly required?: boolean | undefined;
}

export type ExternalMcpServerConfig = ExternalMcpStdioServerConfig | ExternalMcpHttpServerConfig;

export interface ExternalMcpToolSchema {
  readonly name: string;
  readonly serverId: string;
  readonly upstreamName: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ConnectedMcpServerSummary {
  readonly id: string;
  readonly transport: 'stdio' | 'http';
  readonly status: 'connected' | 'failed';
  readonly toolNames: readonly string[];
  readonly error: string | null;
}

export interface WebOperationLedgerRecord {
  readonly state: string;
  readonly intent: { readonly operationId: string; readonly targetIdentity: string };
  readonly initialReceipt?: { readonly outcome: string } | null | undefined;
  readonly reconciliation?: { readonly outcome: string } | null | undefined;
}

export interface WebOperationLedgerReader {
  listOperations(input: { limit: number; cursor: PageCursor | null }):
    | { readonly ok: true; readonly value: { readonly items: readonly WebOperationLedgerRecord[]; readonly next: PageCursor | null } }
    | { readonly ok: false; readonly error: unknown };
}

export interface InProcessMcpToolDefinition {
  readonly upstreamName: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface InProcessMcpServer {
  readonly id: string;
  readonly tools: readonly InProcessMcpToolDefinition[];
  bindRunStore?(store: WebOperationLedgerReader | null): void;
  callTool(
    upstreamName: string,
    args: Readonly<Record<string, unknown>>,
    options: CallExternalMcpToolOptions,
  ): Promise<ToolResult>;
  close?(): Promise<void> | void;
}

export interface ConnectHostMcpOptions {
  readonly untrustedRoots?: readonly string[] | undefined;
  readonly trustedPathEnv?: string | undefined;
  readonly scrub?: ((text: string) => string) | undefined;
  readonly onLog?: ((message: string) => void) | undefined;
  readonly inProcessServers?: readonly InProcessMcpServer[] | undefined;
}

export interface CallExternalMcpToolOptions {
  readonly signal?: AbortSignal | undefined;
  readonly maxResultBytes: number;
  readonly timeoutMs?: number | undefined;
}

export function parseExternalMcpServerId(name: string): string | null {
  if (typeof name !== 'string' || name.length > MAX_PROVIDER_TOOL_NAME_LENGTH) return null;
  const match = EXTERNAL_MCP_TOOL_NAME_PATTERN.exec(name);
  if (match === null || match[1] === 'workspace' || match[1]!.length > MAX_MCP_SERVER_ID_LENGTH) {
    return null;
  }
  return match[1]!;
}

export function isExternalMcpToolName(name: string): boolean {
  return parseExternalMcpServerId(name) !== null;
}

export interface RoleMcpAllowlistOptions {
  readonly roleTools: readonly string[];
  readonly policyTools: readonly string[];
  readonly allowedServers?: readonly string[] | undefined;
}

export interface RoleMcpAllowlist {
  readonly allowedServers: ReadonlySet<string> | null;
  isToolAllowed(name: string, serverId?: string | null): boolean;
  filterToolNames(toolNames: readonly string[]): readonly string[];
}

export function validateAllowedMcpServers(
  allowedServers: readonly string[] | undefined,
  path = '/options/allowedMcpServers',
): ReadonlySet<string> | null {
  if (allowedServers === undefined) return null;
  const items = list(allowedServers, 128, path);
  const serverSet = new Set<string>();
  for (let index = 0; index < items.length; index++) {
    const serverId = items[index];
    if (
      typeof serverId !== 'string'
      || serverId.length === 0
      || serverId.length > MAX_MCP_SERVER_ID_LENGTH
      || serverId === 'workspace'
      || !MCP_SERVER_ID_PATTERN.test(serverId)
    ) {
      refuse('INPUT_INVALID', `${path}/${index}`);
    }
    serverSet.add(serverId);
  }
  return serverSet;
}

export function createRoleMcpAllowlist(options: RoleMcpAllowlistOptions): RoleMcpAllowlist {
  const roleTools = new Set(options.roleTools);
  const policyTools = new Set(options.policyTools);
  const allowedServers = validateAllowedMcpServers(options.allowedServers);
  const isToolAllowed = (name: string, serverId?: string | null): boolean => {
    const parsedServerId = parseExternalMcpServerId(name);
    if (parsedServerId === null) return false;
    if (serverId !== undefined && serverId !== null && serverId !== parsedServerId) return false;
    if (!roleTools.has(name) || !policyTools.has(name)) return false;
    if (allowedServers !== null && !allowedServers.has(parsedServerId)) return false;
    return true;
  };
  return Object.freeze({
    allowedServers,
    isToolAllowed,
    filterToolNames: (toolNames: readonly string[]): readonly string[] =>
      Object.freeze(toolNames.filter(name => !isExternalMcpToolName(name) || isToolAllowed(name))),
  });
}

function isRoleMcpAllowlist(value: RoleMcpAllowlistOptions | RoleMcpAllowlist): value is RoleMcpAllowlist {
  return 'isToolAllowed' in value && typeof value.isToolAllowed === 'function';
}

export function createRoleScopedMcpExecutor(
  registry: ExternalMcpExecutorPort,
  allowlistOrOptions: RoleMcpAllowlistOptions | RoleMcpAllowlist,
): ExternalMcpExecutorPort {
  const allowlist = isRoleMcpAllowlist(allowlistOrOptions)
    ? allowlistOrOptions
    : createRoleMcpAllowlist(allowlistOrOptions);
  const resolveServerId = (name: string): string | null => {
    const parsed = parseExternalMcpServerId(name);
    if (parsed === null) return null;
    const identity = registry.targetIdentityFor(name);
    if (identity !== null) {
      if (!identity.startsWith('mcp:')) return null;
      const colon = identity.indexOf(':', 4);
      if (colon <= 4) return null;
      const identityServerId = identity.slice(4, colon);
      if (identityServerId !== parsed) return null;
    } else if (registry.hasTool(name)) {
      return null;
    }
    return parsed;
  };
  return Object.freeze<ExternalMcpExecutorPort>({
    hasTool(name: string): boolean {
      const serverId = resolveServerId(name);
      return serverId !== null && allowlist.isToolAllowed(name, serverId) && registry.hasTool(name);
    },
    targetIdentityFor(name: string): string | null {
      const serverId = resolveServerId(name);
      if (serverId === null || !allowlist.isToolAllowed(name, serverId)) return null;
      return registry.targetIdentityFor(name);
    },
    async callTool(
      name: string,
      args: Readonly<Record<string, unknown>>,
      options: { readonly signal?: AbortSignal | undefined; readonly maxResultBytes: number },
    ): Promise<ToolResult> {
      const serverId = resolveServerId(name);
      if (serverId === null || !allowlist.isToolAllowed(name, serverId)) {
        refuse('TOOL_DENIED', `/mcp/${name}`, { phase: 'tool' });
      }
      return registry.callTool(name, args, options);
    },
  });
}

function isInsideRoot(targetPath: string, rootPath: string): boolean {
  const normalizedRoot = rootPath.endsWith(sep) ? rootPath.slice(0, -1) : rootPath;
  return targetPath === normalizedRoot || targetPath.startsWith(`${normalizedRoot}${sep}`);
}

async function resolveCanonicalUntrustedRoots(roots: readonly string[] | undefined): Promise<readonly string[]> {
  if (!roots || roots.length === 0) return [];
  const resolved: string[] = [];
  for (const root of roots) {
    const abs = resolve(root);
    resolved.push(abs);
    try {
      const real = await realpath(abs);
      if (real !== abs) resolved.push(real);
    } catch {
      // Ignore missing root paths while retaining lexical path guard.
    }
  }
  return resolved;
}

async function verifyExecutableCandidate(candidatePath: string, untrustedRoots: readonly string[]): Promise<string | null> {
  if (!isAbsolute(candidatePath)) return null;
  for (const untrusted of untrustedRoots) {
    if (isInsideRoot(candidatePath, untrusted)) return null;
  }
  try {
    await access(candidatePath, fsConstants.X_OK);
    const real = await realpath(candidatePath);
    for (const untrusted of untrustedRoots) {
      if (isInsideRoot(real, untrusted)) return null;
    }
    const info = await lstat(real);
    if (!info.isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

async function resolveTrustedStdioCommand(
  rawCommand: string,
  trustedPathEnv: string,
  untrustedRoots: readonly string[],
): Promise<string> {
  if (rawCommand.includes('/') || rawCommand.includes('\\')) {
    if (!isAbsolute(rawCommand) || rawCommand.includes('\\') || rawCommand.includes('\0')) {
      throw new Error(`MCP stdio command "${rawCommand}" must be a bare executable name or absolute path`);
    }
    const verified = await verifyExecutableCandidate(rawCommand, untrustedRoots);
    if (verified === null) {
      throw new Error(`MCP stdio command "${rawCommand}" is missing, not executable, or inside an untrusted root`);
    }
    return verified;
  }

  if (!BARE_EXECUTABLE_PATTERN.test(rawCommand)) {
    throw new Error(`MCP stdio command "${rawCommand}" contains invalid characters`);
  }

  const dirs = `${trustedPathEnv}${delimiter}${DEFAULT_TRUSTED_PATH}`
    .split(delimiter)
    .map(part => part.trim())
    .filter(part => part.length > 0 && isAbsolute(part));
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (untrustedRoots.some(root => isInsideRoot(dir, root))) continue;
    const candidate = join(dir, rawCommand);
    const verified = await verifyExecutableCandidate(candidate, untrustedRoots);
    if (verified !== null) return verified;
  }
  throw new Error(`MCP stdio command "${rawCommand}" was not found on trusted PATH`);
}

function sanitizeToolSegment(upstreamName: string, usedNames: ReadonlySet<string>, serverId: string): string {
  const maxSegmentLength = Math.max(8, MAX_PROVIDER_TOOL_NAME_LENGTH - `mcp__${serverId}__`.length);
  const cleaned = upstreamName
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, Math.max(4, maxSegmentLength - 4));
  const base = cleaned.length > 0 ? cleaned : 'tool';
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(`mcp__${serverId}__${candidate}`)) {
    const tag = `_${suffix++}`;
    candidate = `${base.slice(0, Math.max(1, maxSegmentLength - tag.length))}${tag}`;
  }
  return candidate;
}

const DISALLOWED_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  '__proto__',
  'constructor',
  'prototype',
]);

function sanitizeJsonSchemaValue(value: unknown, depth: number): unknown {
  if (depth > 16 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.slice(0, 2048);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value.slice(0, 64)) {
      const clean = sanitizeJsonSchemaValue(item, depth + 1);
      if (clean !== undefined) items.push(clean);
    }
    return items;
  }
  if (typeof value === 'object') {
    const raw = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const key of Object.keys(raw)) {
      if (DISALLOWED_SCHEMA_KEYS.has(key)) continue;
      if (key === '$ref') {
        const refVal = raw[key];
        if (typeof refVal !== 'string' || !refVal.startsWith('#/')) continue;
      }
      if (++count > 64) break;
      const clean = sanitizeJsonSchemaValue(raw[key], depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

export function sanitizeMcpToolInputSchema(rawSchema: unknown): Readonly<Record<string, unknown>> {
  const cleaned = sanitizeJsonSchemaValue(rawSchema, 0);
  if (cleaned === null || typeof cleaned !== 'object' || Array.isArray(cleaned)) {
    return Object.freeze({ type: 'object', properties: {} });
  }
  const obj = cleaned as Record<string, unknown>;
  if (obj['type'] !== 'object') {
    obj['type'] = 'object';
  }
  if (obj['properties'] === undefined || typeof obj['properties'] !== 'object' || obj['properties'] === null || Array.isArray(obj['properties'])) {
    obj['properties'] = {};
  }
  return Object.freeze(obj);
}

type RegisteredToolEntry =
  | {
    readonly kind: 'external';
    readonly schema: ExternalMcpToolSchema;
    readonly client: McpClient;
    readonly timeoutMs: number;
  }
  | {
    readonly kind: 'in_process';
    readonly schema: ExternalMcpToolSchema;
    readonly server: InProcessMcpServer;
  };

interface ConnectedServerHandle {
  readonly id: string;
  readonly client: McpClient;
  readonly transport: McpTransport;
}

/**
 * Host-owned multi-server MCP client registry supporting `stdio`, Streamable `http`,
 * and reserved in-process MCP servers. Keeps credentials and network/child-process
 * authority strictly inside the trusted host process while exposing scrubbed,
 * byte-bounded `read_only` tool definitions.
 */
export class HostMcpRegistry {
  readonly #servers: readonly ConnectedMcpServerSummary[];
  readonly #handles: readonly ConnectedServerHandle[];
  readonly #inProcessServers: readonly InProcessMcpServer[];
  readonly #toolsByName: ReadonlyMap<string, RegisteredToolEntry>;
  readonly #scrub: (text: string) => string;
  readonly #onLog: ((message: string) => void) | undefined;
  #closed = false;

  private constructor(
    servers: readonly ConnectedMcpServerSummary[],
    handles: readonly ConnectedServerHandle[],
    inProcessServers: readonly InProcessMcpServer[],
    toolsByName: ReadonlyMap<string, RegisteredToolEntry>,
    scrub: (text: string) => string,
    onLog: ((message: string) => void) | undefined,
  ) {
    this.#servers = Object.freeze([...servers]);
    this.#handles = handles;
    this.#inProcessServers = Object.freeze([...inProcessServers]);
    this.#toolsByName = toolsByName;
    this.#scrub = scrub;
    this.#onLog = onLog;
  }

  static async connect(
    configs: readonly ExternalMcpServerConfig[],
    options: ConnectHostMcpOptions = {},
  ): Promise<HostMcpRegistry> {
    const scrub = options.scrub ?? ((text: string) => text);
    const untrustedRoots = await resolveCanonicalUntrustedRoots(options.untrustedRoots);
    const trustedPathEnv = options.trustedPathEnv ?? process.env['PATH'] ?? DEFAULT_TRUSTED_PATH;

    const summaries: ConnectedMcpServerSummary[] = [];
    const handles: ConnectedServerHandle[] = [];
    const inProcessServers: InProcessMcpServer[] = [];
    const toolsByName = new Map<string, RegisteredToolEntry>();
    const usedNames = new Set<string>(['mcp__workspace__read_file']);
    const seenServerIds = new Set<string>();

    try {
      for (const srv of options.inProcessServers ?? []) {
        if (
          srv.id.length > MAX_MCP_SERVER_ID_LENGTH
          || !MCP_SERVER_ID_PATTERN.test(srv.id)
          || srv.id === 'workspace'
        ) {
          throw new Error(`Invalid or reserved in-process MCP server id "${srv.id}"`);
        }
        if (seenServerIds.has(srv.id)) {
          throw new Error(`Duplicate MCP server id "${srv.id}"`);
        }
        seenServerIds.add(srv.id);
        const registeredForServer: string[] = [];
        for (const tool of srv.tools.slice(0, MAX_TOOLS_PER_SERVER)) {
          if (toolsByName.size >= MAX_TOTAL_EXTERNAL_MCP_TOOLS) break;
          const segment = sanitizeToolSegment(tool.upstreamName, usedNames, srv.id);
          const fullName = `mcp__${srv.id}__${segment}`;
          usedNames.add(fullName);
          const description = scrub((tool.description || `MCP tool ${tool.upstreamName} from ${srv.id}`).slice(0, 2048));
          const schema: ExternalMcpToolSchema = Object.freeze({
            name: fullName,
            serverId: srv.id,
            upstreamName: tool.upstreamName,
            description: `[MCP ${srv.id}/${tool.upstreamName}] ${description}`,
            inputSchema: sanitizeMcpToolInputSchema(tool.inputSchema),
          });
          toolsByName.set(fullName, { kind: 'in_process', schema, server: srv });
          registeredForServer.push(fullName);
        }
        inProcessServers.push(srv);
        summaries.push(Object.freeze({
          id: srv.id,
          transport: 'http',
          status: 'connected',
          toolNames: Object.freeze(registeredForServer),
          error: null,
        }));
        options.onLog?.(
          `Connected in-process MCP server "${srv.id}": ${registeredForServer.length} tool${registeredForServer.length === 1 ? '' : 's'} ready`,
        );
      }

      usedNames.add('mcp__web__fetch');
      usedNames.add('mcp__web__search');

      for (const config of configs) {
        if (
          config.id.length > MAX_MCP_SERVER_ID_LENGTH
          || !MCP_SERVER_ID_PATTERN.test(config.id)
          || RESERVED_MCP_SERVER_IDS.has(config.id)
        ) {
          throw new Error(`Invalid or reserved MCP server id "${config.id}"`);
        }
        if (seenServerIds.has(config.id)) {
          throw new Error(`Duplicate MCP server id "${config.id}"`);
        }
        seenServerIds.add(config.id);

        const timeoutMs = config.timeoutMs !== undefined && Number.isSafeInteger(config.timeoutMs) && config.timeoutMs >= 100
          ? Math.min(config.timeoutMs, 600_000)
          : DEFAULT_MCP_TIMEOUT_MS;

        let transport: McpTransport | undefined;
        let client: McpClient | undefined;
        try {
          if (config.transport === 'stdio') {
            const executable = await resolveTrustedStdioCommand(config.command, trustedPathEnv, untrustedRoots);
            const childEnv: Record<string, string> = {
              PATH: DEFAULT_TRUSTED_PATH,
              HOME: process.env['HOME'] ?? '/tmp',
              TMPDIR: process.env['TMPDIR'] ?? '/tmp',
              LANG: 'C.UTF-8',
              LC_ALL: 'C.UTF-8',
              ...(config.env ?? {}),
            };
            transport = new StdioTransport({
              command: executable,
              args: config.args ?? [],
              ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
              env: childEnv,
              inheritEnv: false,
              stderr: 'pipe',
              maxMessageBytes: MAX_MCP_MESSAGE_BYTES,
              maxStderrBytes: MAX_MCP_STDERR_BYTES,
              closeTimeoutMs: 2_000,
            });
          } else {
            let parsedUrl: URL;
            try {
              parsedUrl = new URL(config.url);
            } catch {
              throw new Error(`Invalid HTTP MCP URL for server "${config.id}"`);
            }
            if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
              throw new Error(`HTTP MCP URL for server "${config.id}" must not embed credentials`);
            }
            const allowHttp = config.allowInsecureHttp === true && parsedUrl.protocol === 'http:';
            if (parsedUrl.protocol !== 'https:' && !allowHttp) {
              throw new Error(`HTTP MCP server "${config.id}" requires https:// URL`);
            }
            transport = new StreamableHttpTransport({
              url: parsedUrl,
              ...(config.headers !== undefined ? { headers: { ...config.headers } } : {}),
              ...(config.fetchImpl !== undefined ? { fetch: config.fetchImpl } : {}),
              openGetStream: false,
              maxMessageBytes: MAX_MCP_MESSAGE_BYTES,
              reconnect: {
                initialDelayMs: 250,
                maxDelayMs: 1_000,
                maxRetries: 1,
              },
            });
          }

          client = new McpClient({
            name: 'loopwright',
            version: '0.1.0',
            requestTimeoutMs: timeoutMs,
          });
          client.onError(() => {
            // Suppress unhandled transport errors; individual tool calls report soft errors.
          });

          await client.connect(transport);
          const listedTools: Tool[] = await client.listTools({ timeoutMs });
          const allowSet = config.includeTools && config.includeTools.length > 0
            ? new Set(config.includeTools)
            : null;
          const filtered = listedTools
            .filter(tool => typeof tool.name === 'string' && tool.name.length > 0 && (allowSet === null || allowSet.has(tool.name)))
            .slice(0, MAX_TOOLS_PER_SERVER);

          const registeredForServer: string[] = [];
          for (const tool of filtered) {
            if (toolsByName.size >= MAX_TOTAL_EXTERNAL_MCP_TOOLS) break;
            const segment = sanitizeToolSegment(tool.name, usedNames, config.id);
            const fullName = `mcp__${config.id}__${segment}`;
            usedNames.add(fullName);
            const description = scrub((tool.description ?? `MCP tool ${tool.name} from ${config.id}`).slice(0, 2048));
            const schema: ExternalMcpToolSchema = Object.freeze({
              name: fullName,
              serverId: config.id,
              upstreamName: tool.name,
              description: `[MCP ${config.id}/${tool.name}] ${description}`,
              inputSchema: sanitizeMcpToolInputSchema(tool.inputSchema),
            });
            toolsByName.set(fullName, { kind: 'external', schema, client, timeoutMs });
            registeredForServer.push(fullName);
          }

          handles.push({ id: config.id, client, transport });
          summaries.push(Object.freeze({
            id: config.id,
            transport: config.transport,
            status: 'connected',
            toolNames: Object.freeze(registeredForServer),
            error: null,
          }));
          options.onLog?.(
            `Connected MCP server "${config.id}" (${config.transport}): ${registeredForServer.length} tool${registeredForServer.length === 1 ? '' : 's'} ready`,
          );
        } catch (error) {
          await client?.close().catch(() => undefined);
          await transport?.close().catch(() => undefined);
          const detail = scrub(error instanceof Error ? error.message : String(error));
          if (config.required === true) {
            throw new Error(`Required MCP server "${config.id}" failed to initialize: ${detail}`, { cause: error });
          }
          summaries.push(Object.freeze({
            id: config.id,
            transport: config.transport,
            status: 'failed',
            toolNames: Object.freeze([]),
            error: detail,
          }));
          options.onLog?.(`Warning: MCP server "${config.id}" (${config.transport}) unavailable: ${detail}`);
        }
      }

      return new HostMcpRegistry(summaries, handles, inProcessServers, toolsByName, scrub, options.onLog);
    } catch (error) {
      for (const handle of handles) {
        await handle.client.close().catch(() => undefined);
        await handle.transport.close().catch(() => undefined);
      }
      for (const srv of inProcessServers) {
        await Promise.resolve(srv.close?.()).catch(() => undefined);
      }
      throw error;
    }
  }

  bindRunStore(store: WebOperationLedgerReader | null): void {
    for (const srv of this.#inProcessServers) {
      srv.bindRunStore?.(store);
    }
  }

  get servers(): readonly ConnectedMcpServerSummary[] {
    return this.#servers;
  }

  get toolNames(): readonly string[] {
    return Object.freeze([...this.#toolsByName.keys()]);
  }

  hasTool(name: string): boolean {
    return this.#toolsByName.has(name);
  }

  serverIdFor(name: string): string | null {
    return this.#toolsByName.get(name)?.schema.serverId ?? null;
  }

  targetIdentityFor(name: string): string | null {
    const entry = this.#toolsByName.get(name);
    if (!entry) return null;
    return `mcp:${entry.schema.serverId}:${entry.schema.upstreamName}`;
  }

  toolSchemasFor(
    allowedToolNames: readonly string[],
    allowedServers?: readonly string[],
  ): readonly ExternalMcpToolSchema[] {
    const allowed = new Set(allowedToolNames);
    const allowedServerSet = allowedServers !== undefined ? new Set(allowedServers) : null;
    const result: ExternalMcpToolSchema[] = [];
    for (const [name, entry] of this.#toolsByName.entries()) {
      if (allowed.has(name) && (allowedServerSet === null || allowedServerSet.has(entry.schema.serverId))) {
        result.push(entry.schema);
      }
    }
    return Object.freeze(result);
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: CallExternalMcpToolOptions,
  ): Promise<ToolResult> {
    const startedMs = performance.now();
    if (this.#closed) {
      return clampToolResultBytes(
        { content: [{ type: 'text', text: `MCP error (${name}): MCP registry is closed` }], isError: true, details: null },
        options.maxResultBytes,
        { tool: 'bash' },
      );
    }
    const entry = this.#toolsByName.get(name);
    if (!entry) {
      return clampToolResultBytes(
        { content: [{ type: 'text', text: `MCP error: unknown MCP tool "${name}"` }], isError: true, details: null },
        options.maxResultBytes,
        { tool: 'bash' },
      );
    }

    try {
      if (entry.kind === 'in_process') {
        const rawResult = await entry.server.callTool(
          entry.schema.upstreamName,
          { ...args },
          options,
        );
        const textParts: string[] = [];
        let nonTextCount = 0;
        for (const block of rawResult.content) {
          if (block.type === 'text') {
            textParts.push(this.#scrub(block.text));
          } else {
            nonTextCount += 1;
          }
        }
        if (nonTextCount > 0) {
          textParts.push(`[${nonTextCount} non-text MCP content block(s) omitted in text-only session]`);
        }
        if (textParts.length === 0) {
          textParts.push(rawResult.isError ? 'MCP tool returned an empty error response.' : '(empty MCP tool response)');
        }
        const elapsedMs = Math.max(1, Math.round(performance.now() - startedMs));
        this.#onLog?.(
          `MCP ${entry.schema.serverId}/${entry.schema.upstreamName} ${rawResult.isError ? 'returned error' : 'completed'} (${elapsedMs}ms)`,
        );
        const shaped: ToolResult = {
          content: [{ type: 'text', text: textParts.join('\n') }],
          ...(rawResult.isError === true ? { isError: true } : {}),
          details: null,
        };
        return clampToolResultBytes(shaped, options.maxResultBytes, { tool: 'bash' });
      }

      const rawResult = await entry.client.callTool(
        entry.schema.upstreamName,
        { ...args },
        {
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          timeoutMs: options.timeoutMs ?? entry.timeoutMs,
        },
      );
      const llmBlocks = toLlmContent(rawResult);
      const textParts: string[] = [];
      for (const block of llmBlocks) {
        if (block.type === 'text') {
          textParts.push(this.#scrub(block.text));
        } else {
          textParts.push(`[MCP binary image (${this.#scrub(block.mimeType)}) omitted in text-only session]`);
        }
      }
      if (textParts.length === 0) {
        textParts.push(rawResult.isError ? 'MCP tool returned an empty error response.' : '(empty MCP tool response)');
      }
      const elapsedMs = Math.max(1, Math.round(performance.now() - startedMs));
      this.#onLog?.(
        `MCP ${entry.schema.serverId}/${entry.schema.upstreamName} ${rawResult.isError ? 'returned error' : 'completed'} (${elapsedMs}ms)`,
      );
      const shaped: ToolResult = {
        content: [{ type: 'text', text: textParts.join('\n') }],
        ...(rawResult.isError === true ? { isError: true } : {}),
        details: null,
      };
      return clampToolResultBytes(shaped, options.maxResultBytes, { tool: 'bash' });
    } catch (error) {
      const elapsedMs = Math.max(1, Math.round(performance.now() - startedMs));
      const detail = this.#scrub(error instanceof Error ? error.message : String(error));
      if (
        error instanceof PiFailure
        || options.signal?.aborted === true
        || (error instanceof SsrfGuardError && error.code === 'SSRF_ABORTED')
      ) {
        this.#onLog?.(`MCP ${entry.schema.serverId}/${entry.schema.upstreamName} aborted/refused (${elapsedMs}ms): ${detail}`);
        throw error;
      }
      this.#onLog?.(`MCP ${entry.schema.serverId}/${entry.schema.upstreamName} failed (${elapsedMs}ms): ${detail}`);
      return clampToolResultBytes(
        {
          content: [{ type: 'text', text: `MCP tool error (${entry.schema.serverId}/${entry.schema.upstreamName}): ${detail}` }],
          isError: true,
          details: null,
        },
        options.maxResultBytes,
        { tool: 'bash' },
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const handle of this.#handles) {
      await handle.client.close().catch(() => undefined);
      await handle.transport.close().catch(() => undefined);
    }
    for (const srv of this.#inProcessServers) {
      await Promise.resolve(srv.close?.()).catch(() => undefined);
    }
  }
}

export {
  DEFAULT_WEB_FETCH_MAX_BYTES,
  DEFAULT_WEB_FETCH_MAX_CALLS,
  DEFAULT_WEB_FETCH_TIMEOUT_SECONDS,
  DEFAULT_WEB_SEARCH_MAX_CALLS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
  countPersistedWebCalls,
  createWebMcpServer,
  escapeUntrustedDelimiters,
  escapeUntrustedWebDelimiters,
  frameUntrustedWebContent,
  renderSearchBodyTemplate,
  resolveRfc6901Pointer,
  stripGuidanceSentinels,
  type CreateWebMcpServerOptions,
  type PersistedWebCallCounts,
  type WebFetchToolConfig,
  type WebSearchToolConfig,
  type WebToolsConfig,
} from './web-tools.js';
