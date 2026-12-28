import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { assertCleanArtifact, SecretScrubber } from '@loopwright/taskpack';
import {
  DEFAULT_TOKEN_REFRESH_MARGIN_MS,
  GitHubAppError,
  INSTALLATION_TOKEN_TTL_LIMIT_MS,
  type CreateGitHubAppJwtInput,
  type InstallationTokenGrant,
  type InstallationTokenPermissions,
  type InstallationTokenProfile,
  type InstallationTokenRequest,
  type InstallationTokenTransport,
  type TenantIdentity,
} from './types.js';

export { assertCleanArtifact, SecretScrubber };

function parsePrivateKey(privateKeyPem: string): KeyObject {
  try {
    return createPrivateKey(privateKeyPem);
  } catch {
    throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'privateKeyPem is not a parseable PEM private key');
  }
}

/**
 * Sign a GitHub App JWT (`alg: 'RS256'`, `iat: nowSeconds - 60`, `exp: nowSeconds + 540`) with
 * `node:crypto`; invalid PEM keys or non-positive app ids are refused.
 */
export function createGitHubAppJwt({ appId, privateKeyPem, nowSeconds }: CreateGitHubAppJwtInput): string {
  if (typeof appId !== 'number' || !Number.isSafeInteger(appId) || appId <= 0) {
    throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'appId must be a positive integer');
  }
  const key = parsePrivateKey(privateKeyPem);
  const encode = (value: object): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const payload = encode({ iss: String(appId), iat: nowSeconds - 60, exp: nowSeconds + 540 });
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(key).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

/** Fixed least-privilege permission profiles, keyed by the four supported broker profiles. */
export const INSTALLATION_TOKEN_PROFILES: Readonly<Record<InstallationTokenProfile, InstallationTokenPermissions>> = Object.freeze({
  read_only: Object.freeze({ contents: 'read', metadata: 'read' }),
  publish_pull_request: Object.freeze({ contents: 'write', pull_requests: 'write', metadata: 'read' }),
  read_actions: Object.freeze({ actions: 'read', metadata: 'read' }),
  dispatch_workflow: Object.freeze({ actions: 'write', metadata: 'read' }),
});

function isPlainOrNullProtoRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Fail-closed scope guard for a raw installation-token request: exactly one positive repository id and no
 * permission outside the four fixed profiles. Wildcard, multi-repository, broad, or mixed actions+write
 * requests are refused.
 */
export function assertTokenScope(request: InstallationTokenRequest): void {
  if (!isPlainOrNullProtoRecord(request)) {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'installation token request must be an object');
  }
  if (
    !Array.isArray(request.repositoryIds)
    || request.repositoryIds.length !== 1
    || typeof request.repositoryIds[0] !== 'number'
    || !Number.isSafeInteger(request.repositoryIds[0])
    || request.repositoryIds[0] <= 0
  ) {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'installation tokens must bind exactly one positive repository id');
  }
  if (!isPlainOrNullProtoRecord(request.permissions)) {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'installation token permissions must be a plain object');
  }
  const allowed: Readonly<Record<string, readonly string[]>> = {
    contents: ['read', 'write'],
    metadata: ['read'],
    pull_requests: ['write', 'read'],
    actions: ['read', 'write'],
  };
  for (const [permission, value] of Object.entries(request.permissions)) {
    if (!Object.hasOwn(allowed, permission)) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', `permission "${permission}" exceeds the broker profiles`);
    }
    const accepted = allowed[permission]!;
    if (typeof value !== 'string' || !accepted.includes(value)) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', `permission "${permission}" value "${String(value)}" exceeds the broker profiles`);
    }
  }
  if (request.permissions['metadata'] !== 'read') {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'metadata permission must stay read-only');
  }
  const hasActions = Object.hasOwn(request.permissions, 'actions');
  const hasContents = Object.hasOwn(request.permissions, 'contents');
  const hasPullRequests = Object.hasOwn(request.permissions, 'pull_requests');
  if (
    request.permissions['actions'] === 'write'
    && (request.permissions['contents'] === 'write' || request.permissions['pull_requests'] === 'write')
  ) {
    throw new GitHubAppError(
      'TOKEN_SCOPE_VIOLATION',
      'actions write must never be combined with contents write or pull_requests write',
    );
  }
  if (hasActions) {
    if (hasContents || hasPullRequests) {
      throw new GitHubAppError(
        'TOKEN_SCOPE_VIOLATION',
        'actions permissions are only valid with the fixed read_actions or dispatch_workflow profiles',
      );
    }
    return;
  }
  if (!hasContents) {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'installation token permissions must match a fixed broker profile');
  }
  if (request.permissions['contents'] === 'write' && request.permissions['pull_requests'] !== 'write') {
    throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'contents write is only valid with the publish_pull_request profile');
  }
}

export interface InstallationTokenBrokerOptions {
  readonly appId: number;
  readonly privateKeyPem: string;
  readonly transport: InstallationTokenTransport;
  readonly refreshMarginMs?: number;
  readonly maxTtlMs?: number | undefined;
  readonly nowSeconds?: () => number;
  readonly scrubber?: SecretScrubber;
}

interface CachedToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly profile: InstallationTokenProfile;
  readonly repositoryId: number;
}

/** Short-lived, single-repository installation token broker with TTL rotation and secret scrubbing. */
export class InstallationTokenBroker {
  readonly #appId: number;
  readonly #jwtPrivateKey: KeyObject;
  readonly #transport: InstallationTokenTransport;
  readonly #refreshMarginMs: number;
  readonly #maxTtlMs: number | undefined;
  readonly #nowSeconds: () => number;
  readonly #scrubber: SecretScrubber;
  readonly #cache = new Map<string, CachedToken>();

  constructor(options: InstallationTokenBrokerOptions) {
    if (typeof options.appId !== 'number' || !Number.isSafeInteger(options.appId) || options.appId <= 0) {
      throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'appId must be a positive integer');
    }
    this.#appId = options.appId;
    this.#jwtPrivateKey = parsePrivateKey(options.privateKeyPem);
    this.#transport = options.transport;
    this.#refreshMarginMs = options.refreshMarginMs ?? DEFAULT_TOKEN_REFRESH_MARGIN_MS;
    if (!Number.isSafeInteger(this.#refreshMarginMs) || this.#refreshMarginMs < 0 || this.#refreshMarginMs > INSTALLATION_TOKEN_TTL_LIMIT_MS) {
      throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', `refreshMarginMs must be within 0..${INSTALLATION_TOKEN_TTL_LIMIT_MS}`);
    }
    if (options.maxTtlMs !== undefined) {
      if (typeof options.maxTtlMs !== 'number' || !Number.isSafeInteger(options.maxTtlMs) || options.maxTtlMs < 1_000 || options.maxTtlMs > INSTALLATION_TOKEN_TTL_LIMIT_MS) {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', `maxTtlMs must be within 1000..${INSTALLATION_TOKEN_TTL_LIMIT_MS}`);
      }
      this.#maxTtlMs = options.maxTtlMs;
    }
    this.#nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.#scrubber = options.scrubber ?? new SecretScrubber();
    this.#scrubber.register(options.privateKeyPem.split('\n')[0] ?? '');
    this.#scrubber.register(options.privateKeyPem);
  }

  get scrubber(): SecretScrubber {
    return this.#scrubber;
  }

  async mint(tenant: TenantIdentity, profile: InstallationTokenProfile): Promise<InstallationTokenGrant> {
    if (
      profile !== 'read_only'
      && profile !== 'publish_pull_request'
      && profile !== 'read_actions'
      && profile !== 'dispatch_workflow'
    ) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', `unsupported token profile ${String(profile)}`);
    }
    if (
      typeof tenant.repositoryId !== 'number'
      || !Number.isSafeInteger(tenant.repositoryId)
      || tenant.repositoryId <= 0
      || typeof tenant.installationId !== 'number'
      || !Number.isSafeInteger(tenant.installationId)
      || tenant.installationId <= 0
    ) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'mint requires a tenant with positive installation and repository ids');
    }
    const nowMs = this.#nowSeconds() * 1000;
    const cacheKey = `${tenant.installationId}:${tenant.repositoryId}:${profile}`;
    const cached = this.#cache.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs - nowMs > this.#refreshMarginMs) {
      return { token: cached.token, expiresAtMs: cached.expiresAtMs, profile, installationId: tenant.installationId, repositoryId: tenant.repositoryId };
    }
    const permissions: InstallationTokenPermissions = INSTALLATION_TOKEN_PROFILES[profile];
    const request: InstallationTokenRequest = {
      installationId: tenant.installationId,
      repositoryIds: [tenant.repositoryId],
      permissions: { ...permissions },
    };
    assertTokenScope(request);
    const response = await this.#transport.createInstallationToken(request);
    if (typeof response.token !== 'string' || response.token.length === 0) {
      throw new GitHubAppError('TOKEN_SCOPE_VIOLATION', 'transport returned an empty installation token');
    }
    const completedNowMs = this.#nowSeconds() * 1000;
    const ttlMs = response.expiresAtMs - completedNowMs;
    const maxAcceptedTtlMs = INSTALLATION_TOKEN_TTL_LIMIT_MS + INSTALLATION_TOKEN_CLOCK_SKEW_TOLERANCE_MS;
    if (!Number.isSafeInteger(response.expiresAtMs) || ttlMs <= 0 || ttlMs > maxAcceptedTtlMs) {
      throw new GitHubAppError(
        'TOKEN_TTL_EXCEEDED',
        `installation token TTL ${ttlMs}ms must be positive and at most ${maxAcceptedTtlMs}ms`,
      );
    }
    const maxLocalExpiresAtMs = completedNowMs + (this.#maxTtlMs ?? INSTALLATION_TOKEN_TTL_LIMIT_MS);
    const effectiveExpiresAtMs = Math.min(response.expiresAtMs, maxLocalExpiresAtMs);
    this.#scrubber.register(response.token);
    this.#cache.set(cacheKey, { token: response.token, expiresAtMs: effectiveExpiresAtMs, profile, repositoryId: tenant.repositoryId });
    return { token: response.token, expiresAtMs: effectiveExpiresAtMs, profile, installationId: tenant.installationId, repositoryId: tenant.repositoryId };
  }

  revokeInstallationTokens(installationId: number): number {
    let evicted = 0;
    for (const key of [...this.#cache.keys()]) {
      if (key.startsWith(`${installationId}:`)) {
        this.#cache.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** Evict cached tokens for the given repositories of one installation; siblings stay cached. */
  revokeRepositoryTokens(installationId: number, repositoryIds: readonly number[]): number {
    const removed = new Set(repositoryIds);
    let evicted = 0;
    for (const key of [...this.#cache.keys()]) {
      const [cachedInstallation, cachedRepository] = key.split(':');
      if (cachedInstallation === String(installationId) && cachedRepository !== undefined && removed.has(Number(cachedRepository))) {
        this.#cache.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  /** Sign an App JWT bound to this broker's credentials (offline tests verify it with the public key). */
  createAppJwt(nowSeconds = this.#nowSeconds()): string {
    const signer = createSign('RSA-SHA256');
    const encode = (value: object): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    const header = encode({ alg: 'RS256', typ: 'JWT' });
    const payload = encode({ iss: String(this.#appId), iat: nowSeconds - 60, exp: nowSeconds + 540 });
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(this.#jwtPrivateKey).toString('base64url')}`;
  }

  scrub(text: string): string {
    return this.#scrubber.scrub(text);
  }

  assertCleanArtifact(value: string | Uint8Array | object, path?: string): void {
    this.#scrubber.assertClean(value, path);
  }
}

const INSTALLATION_TOKEN_CLOCK_SKEW_TOLERANCE_MS = 60_000;
const MAX_TOKEN_ERROR_BODY_BYTES = 4_096;
const MAX_TOKEN_ERROR_DETAIL_CHARS = 512;

export interface GitHubRestTokenTransportOptions {
  readonly appId: number;
  readonly privateKeyPem: string;
  readonly apiBaseUrl?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly nowSeconds?: (() => number) | undefined;
  readonly scrubber?: SecretScrubber | undefined;
}

function formatRequestedPermissions(permissions: InstallationTokenPermissions): string {
  return Object.entries(permissions)
    .filter(([, value]) => typeof value === 'string' && value.length > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(', ');
}

async function readBoundedTokenErrorDetail(response: Response): Promise<string> {
  const body = response.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < MAX_TOKEN_ERROR_BODY_BYTES) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      const remaining = MAX_TOKEN_ERROR_BODY_BYTES - totalBytes;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
        break;
      }
      chunks.push(chunk);
      totalBytes += chunk.byteLength;
    }
  } catch {
    // Ignore body read error after status was already received.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (totalBytes === 0) return '';
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  if (text.length === 0) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainOrNullProtoRecord(parsed) && typeof parsed['message'] === 'string') {
      return parsed['message'].replace(/\s+/g, ' ').trim();
    }
  } catch {
    // Fall back to compact text.
  }
  return text.replace(/\s+/g, ' ').trim();
}

function boundAndScrubTokenErrorDetail(text: string, scrub: (value: string) => string): string {
  const scrubbed = scrub(text).replace(/\s+/g, ' ').trim();
  if (scrubbed.length <= MAX_TOKEN_ERROR_DETAIL_CHARS) return scrubbed;
  return `${scrubbed.slice(0, MAX_TOKEN_ERROR_DETAIL_CHARS - 3)}...`;
}

/**
 * Create a GitHub REST API `InstallationTokenTransport` that signs an RS256 App JWT and calls
 * `POST ${baseUrl}/app/installations/${installationId}/access_tokens`.
 */
export function createGitHubRestTokenTransport(options: GitHubRestTokenTransportOptions): InstallationTokenTransport {
  if (typeof options.appId !== 'number' || !Number.isSafeInteger(options.appId) || options.appId <= 0) {
    throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'appId must be a positive integer');
  }
  parsePrivateKey(options.privateKeyPem);
  const rawBaseUrl = options.apiBaseUrl ?? 'https://api.github.com';
  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'apiBaseUrl must be a valid URL');
  }
  const isLoopback = parsedBaseUrl.hostname === '127.0.0.1'
    || parsedBaseUrl.hostname === 'localhost'
    || parsedBaseUrl.hostname === '[::1]'
    || parsedBaseUrl.hostname === '::1';
  if (parsedBaseUrl.protocol !== 'https:' && !(parsedBaseUrl.protocol === 'http:' && isLoopback)) {
    throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'apiBaseUrl must use https:// (or loopback http:// for local tests)');
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const localScrubber = new SecretScrubber();
  localScrubber.register(options.privateKeyPem.split('\n')[0] ?? '');
  localScrubber.register(options.privateKeyPem);
  const scrubText = (value: string): string => {
    const locallyScrubbed = localScrubber.scrub(value);
    return options.scrubber !== undefined ? options.scrubber.scrub(locallyScrubbed) : locallyScrubbed;
  };

  return {
    async createInstallationToken(request: InstallationTokenRequest) {
      const jwt = createGitHubAppJwt({
        appId: options.appId,
        privateKeyPem: options.privateKeyPem,
        nowSeconds: nowSeconds(),
      });
      let response: Response;
      try {
        response = await fetchFn(`${baseUrl}/app/installations/${request.installationId}/access_tokens`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repository_ids: [...request.repositoryIds],
            permissions: request.permissions,
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', `failed to reach GitHub installation token endpoint for installation ${request.installationId}`);
      }
      if (!response.ok) {
        const requestedPermissions = formatRequestedPermissions(request.permissions);
        const permissionsSuffix = requestedPermissions.length > 0 ? ` (permissions: ${requestedPermissions})` : '';
        const rawDetail = await readBoundedTokenErrorDetail(response);
        let detail = '';
        if (rawDetail.length > 0) {
          const jwtScrubber = new SecretScrubber();
          jwtScrubber.register(jwt);
          detail = boundAndScrubTokenErrorDetail(rawDetail, (value) => jwtScrubber.scrub(scrubText(value)));
        }
        const detailSuffix = detail.length > 0 ? `: ${detail}` : '';
        throw new GitHubAppError(
          'TOKEN_BROKER_CONFIG_INVALID',
          `GitHub installation token endpoint returned HTTP ${response.status} for installation ${request.installationId}${permissionsSuffix}${detailSuffix}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'GitHub installation token response was not valid JSON');
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'GitHub installation token response must be a JSON object');
      }
      const record = parsed as Record<string, unknown>;
      const token = record['token'];
      const expiresAtRaw = record['expires_at'];
      if (typeof token !== 'string' || token.length === 0 || typeof expiresAtRaw !== 'string' || expiresAtRaw.length === 0) {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'GitHub installation token response missing token or expires_at');
      }
      const expiresAtMs = Date.parse(expiresAtRaw);
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) {
        throw new GitHubAppError('TOKEN_BROKER_CONFIG_INVALID', 'GitHub installation token response contains invalid expires_at timestamp');
      }
      return { token, expiresAtMs };
    },
  };
}
