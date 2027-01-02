import { SecretScrubber } from './scrubber.js';

export const MAX_TOKEN_POOL_SIZE = 64 as const;
export const MAX_TOKEN_BYTES = 4096 as const;
export const DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_RATE_LIMITED_TOKEN_COOLDOWN_MS = 60_000;
export const DEFAULT_AUTH_FAILED_TOKEN_COOLDOWN_MS = 60_000;
export const DEFAULT_TRANSIENT_PROBE_COOLDOWN_MS = 10_000;
export const DEFAULT_TOKEN_PROBE_TOTAL_TIMEOUT_MS = 30_000;
export const DEFAULT_TOKEN_PROBE_SLOT_TIMEOUT_MS = 15_000;
export const DEFAULT_TOKEN_FAILOVER_WALL_BUDGET_MARGIN_MS = 2_000;
export const MIN_TOKEN_FAILOVER_USABLE_BUDGET_MS = 100;

const MAX_ERROR_INSPECTION_CHARS = 65_536;
const VAULT_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;

/** Structural scrubber interface compatible with `@loopwright/core` and `@loopwright/taskpack` scrubbers. */
export interface TokenSecretScrubber {
  register(secret: string): void;
  scrub(text: string): string;
}

export interface ParseTokenPoolOptions {
  readonly delimiter?: 'comma-or-newline' | 'comma' | undefined;
  readonly maxTokens?: number | undefined;
  readonly maxTokenBytes?: number | undefined;
  readonly strictVaultCharacters?: boolean | undefined;
  readonly scrubber?: TokenSecretScrubber | undefined;
  readonly validateToken?: ((token: string) => void) | undefined;
  readonly envName?: string | undefined;
}

export type TokenFailoverSeverity = 'none' | 'rate_limited' | 'auth_failed' | 'quota_exhausted';

export interface TokenFailoverClassification {
  readonly shouldRotate: boolean;
  readonly exhausted: boolean;
  readonly severity: TokenFailoverSeverity;
  readonly reasonCode: string;
  readonly retryAfterMs?: number | undefined;
}

export interface TokenFailoverResponseInput {
  readonly status: number;
  readonly bodyText?: string | undefined;
  readonly retryAfterHeader?: string | null | undefined;
  readonly nowMs?: number | undefined;
}

export interface TokenSlotSelection {
  readonly token: string;
  readonly slot: number;
  readonly poolSize: number;
  readonly allCoolingDown: boolean;
  readonly earliestExpiryMs: number;
}

export interface TokenPoolRotationOptions {
  readonly reason?: string | undefined;
  readonly exhausted?: boolean | undefined;
  readonly severity?: TokenFailoverSeverity | undefined;
  readonly cooldownMs?: number | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly excludeTokens?: ReadonlySet<string> | undefined;
  readonly nowMs?: number | undefined;
}

export interface TokenPoolRotationResult {
  readonly rotated: boolean;
  readonly nextToken: string | null;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly poolSize: number;
  readonly cooldownUntilMs: number;
  readonly reasonCode: string;
}

export interface TokenSlotStatus {
  readonly slot: number;
  readonly healthy: boolean;
  readonly cooldownUntilMs: number;
  readonly remainingCooldownMs: number;
  readonly failureCount: number;
  readonly lastReasonCode: string | null;
}

export interface ProviderTokenPoolSnapshot {
  readonly provider: string;
  readonly poolSize: number;
  readonly activeSlot: number;
  readonly healthyCount: number;
  readonly slots: readonly TokenSlotStatus[];
}

export interface ProviderTokenPoolOptions {
  readonly provider?: string | undefined;
  readonly scrubber?: TokenSecretScrubber | undefined;
  readonly clock?: (() => number) | undefined;
  readonly exhaustedCooldownMs?: number | undefined;
  readonly rateLimitedCooldownMs?: number | undefined;
  readonly authFailedCooldownMs?: number | undefined;
  readonly transientProbeCooldownMs?: number | undefined;
}

export interface TokenSlotProbeOutcome {
  readonly ok: boolean;
  readonly status?: number | null | undefined;
  readonly bodyText?: string | undefined;
  readonly reason?: string | undefined;
  readonly retryAfterHeader?: string | null | undefined;
}

export interface TokenSlotProbeAttempt {
  readonly slot: number;
  readonly ok: boolean;
  readonly status: number | null;
  readonly reason: string;
  readonly exhausted: boolean;
}

export interface ProbeTokenPoolOptions {
  readonly totalTimeoutMs?: number | undefined;
  readonly perSlotTimeoutMs?: number | undefined;
  readonly forceProbe?: boolean | undefined;
}

export interface ProbeTokenPoolResult {
  readonly ok: boolean;
  readonly slot: number;
  readonly token: string | null;
  readonly probed: boolean;
  readonly attempts: readonly TokenSlotProbeAttempt[];
}

export interface TokenFailoverEvent {
  readonly provider: string;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly poolSize: number;
  readonly exhausted: boolean;
  readonly severity: TokenFailoverSeverity;
  readonly reasonCode: string;
}

export interface ExecuteWithTokenFailoverOptions<T> {
  readonly pool: ProviderTokenPool;
  readonly executeAttempt: (
    token: string,
    context: {
      readonly slot: number;
      readonly attempt: number;
      readonly poolSize: number;
    },
  ) => Promise<T>;
  readonly classifyError?: ((err: unknown) => TokenFailoverClassification) | undefined;
  readonly maxAttempts?: number | undefined;
  readonly remainingWallBudgetMs?: number | (() => number | undefined) | undefined;
  readonly wallBudgetMarginMs?: number | undefined;
  readonly minUsableBudgetMs?: number | undefined;
  readonly onAttemptError?:
    | ((err: unknown, context: { readonly slot: number; readonly attempt: number }) => void)
    | undefined;
  readonly onFailover?: ((event: TokenFailoverEvent) => void) | undefined;
}

export interface ExecuteWithTokenFailoverResult<T> {
  readonly value: T;
  readonly slot: number;
  readonly attempts: number;
  readonly failovers: number;
}

export const QUOTA_OR_BALANCE_ERROR_CODES: ReadonlySet<string> = new Set([
  '1113',
  '1308',
  '1309',
  '1310',
  'insufficient_quota',
  'insufficient_balance',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'credit_balance_too_low',
  'resource_package_exhausted',
]);

const QUOTA_OR_BALANCE_EXHAUSTED_RE =
  /(?:insufficient[_\s-]?(?:quota|balance|credit|fund)|quota[_\s-]?(?:exceeded|exhausted|limit)|credit\s+balance\s+is\s+too\s+low|billing\s+hard\s+limit|account\s+balance|out\s+of\s+credits?|payment\s+required|usage\s+limit\s+(?:reached|exceeded)|plan\s+limit|resource\s+pack(?:age)?\s+(?:exhausted|depleted)|余额不足|无可用资源包|配额已用完|额度已用完|额度不足|用量已达上限|次数已用完|已达到使用上限|套餐已到期)/i;

const NON_ROTATABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'LLM_WALL_BUDGET_EXHAUSTED',
  'DEADLINE',
  'CANCELLED',
  'CONTEXT_LIMIT',
  'OUTPUT_LIMIT',
]);

const NO_ROTATION: TokenFailoverClassification = Object.freeze({
  shouldRotate: false,
  exhausted: false,
  severity: 'none',
  reasonCode: '',
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function positiveIntOr(value: number | undefined, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const truncated = Math.trunc(value);
  if (truncated < min) return min;
  if (truncated > max) return max;
  return truncated;
}

/**
 * Parse a comma- and/or newline-delimited token pool string or array into an immutable,
 * deduplicated priority-ordered list while registering every parsed token into `scrubber`.
 */
export function parseTokenPoolInput(
  raw: string | readonly string[] | undefined,
  options: ParseTokenPoolOptions = {},
): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  const delimiter = options.delimiter ?? 'comma-or-newline';
  const maxTokens = positiveIntOr(options.maxTokens, MAX_TOKEN_POOL_SIZE, 1, MAX_TOKEN_POOL_SIZE);
  const maxTokenBytes = positiveIntOr(options.maxTokenBytes, MAX_TOKEN_BYTES, 1, 16_384);
  const parts: string[] = typeof raw === 'string'
    ? (raw.trim().length === 0 ? [] : raw.split(delimiter === 'comma' ? ',' : /[,\r\n]+/))
    : [...raw];

  const seen = new Set<string>();
  const tokens: string[] = [];
  const label = options.envName ? `"${options.envName}"` : 'token pool';

  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    // Register immediately BEFORE validation so rejected secrets never leak in diagnostics.
    options.scrubber?.register(trimmed);
    if (Buffer.byteLength(trimmed, 'utf8') > maxTokenBytes) {
      throw new RangeError(`provider token in ${label} exceeds ${maxTokenBytes} bytes`);
    }
    if (options.strictVaultCharacters === true && !VAULT_TOKEN_PATTERN.test(trimmed)) {
      throw new RangeError(`provider token in ${label} contains invalid characters`);
    }
    options.validateToken?.(trimmed);
    if (!seen.has(trimmed)) {
      if (tokens.length >= maxTokens) {
        throw new RangeError(`provider token pool in ${label} exceeds maximum of ${maxTokens} tokens`);
      }
      seen.add(trimmed);
      tokens.push(trimmed);
    }
  }
  return Object.freeze(tokens);
}

interface ExtractedErrorFields {
  readonly parsedJson: boolean;
  readonly isCompletionPayload: boolean;
  readonly codes: readonly string[];
  readonly messages: readonly string[];
}

function tryParseJsonRecord(slice: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(slice);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractProviderErrorFields(text: string): ExtractedErrorFields {
  const bounded = text.length > MAX_ERROR_INSPECTION_CHARS ? text.slice(0, MAX_ERROR_INSPECTION_CHARS) : text;
  const trimmed = bounded.trim();
  let parsed: Record<string, unknown> | null = null;

  if (trimmed.startsWith('{')) {
    parsed = tryParseJsonRecord(trimmed);
  }
  if (parsed === null) {
    const jsonStart = bounded.indexOf('{');
    const jsonEnd = bounded.lastIndexOf('}');
    if (jsonStart >= 0 && jsonEnd > jsonStart) {
      parsed = tryParseJsonRecord(bounded.slice(jsonStart, jsonEnd + 1));
    }
  }

  if (parsed === null) {
    return { parsedJson: false, isCompletionPayload: false, codes: [], messages: [] };
  }

  const rawError = parsed['error'];
  const hasExplicitError = rawError !== undefined && rawError !== null;
  if (
    !hasExplicitError
    && (
      Array.isArray(parsed['choices'])
      || Array.isArray(parsed['content'])
      || Array.isArray(parsed['output'])
      || typeof parsed['output_text'] === 'string'
    )
  ) {
    // Non-error completion payload: never scan echoed prompt/assistant content as provider quota errors.
    return { parsedJson: true, isCompletionPayload: true, codes: [], messages: [] };
  }

  const codes: string[] = [];
  const messages: string[] = [];
  const collect = (obj: Record<string, unknown>): void => {
    const code = obj['code'];
    if (typeof code === 'string' || typeof code === 'number') {
      const normalized = String(code).trim().toLowerCase();
      if (normalized.length > 0) codes.push(normalized);
    }
    const typeVal = obj['type'];
    if (typeof typeVal === 'string') {
      const normalized = typeVal.trim().toLowerCase();
      if (normalized.length > 0) codes.push(normalized);
    }
    const msg = obj['message'];
    if (typeof msg === 'string' && msg.length > 0) {
      messages.push(msg);
    }
  };

  if (isPlainRecord(rawError)) {
    collect(rawError);
  } else if (typeof rawError === 'string' && rawError.length > 0) {
    messages.push(rawError);
  }
  collect(parsed);

  return { parsedJson: true, isCompletionPayload: false, codes, messages };
}

/**
 * Return true when a provider error body or error message indicates quota, credit, or balance
 * exhaustion (e.g. Z.AI `1113`/`1308`/`1309`/`1310`, `insufficient_quota`, multilingual balance messages).
 * Strictly ignores non-error completion JSON payloads and bare numbers in non-error text.
 */
export function isQuotaOrBalanceExhaustedMessage(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const bounded = text.length > MAX_ERROR_INSPECTION_CHARS ? text.slice(0, MAX_ERROR_INSPECTION_CHARS) : text;
  const fields = extractProviderErrorFields(bounded);
  if (fields.isCompletionPayload) {
    return false;
  }
  if (fields.parsedJson) {
    if (fields.codes.some(code => QUOTA_OR_BALANCE_ERROR_CODES.has(code))) {
      return true;
    }
    return fields.messages.some(msg => QUOTA_OR_BALANCE_EXHAUSTED_RE.test(msg));
  }
  if (/"code"\s*:\s*"?(?:1113|1308|1309|1310)"?/i.test(bounded)) {
    return true;
  }
  return QUOTA_OR_BALANCE_EXHAUSTED_RE.test(bounded);
}

/** Parse a numeric-seconds or HTTP-date `Retry-After` header into bounded milliseconds. */
export function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  options: { readonly maxMs?: number | undefined; readonly nowMs?: number | undefined } = {},
): number | undefined {
  const raw = rawHeader?.trim();
  if (!raw || raw.length === 0) return undefined;
  const maxMs = positiveIntOr(options.maxMs, DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS, 1, DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS);
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxMs, Math.round(secs * 1000));
    }
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - (options.nowMs ?? Date.now());
    if (delta >= 0) {
      return Math.min(maxMs, Math.round(delta));
    }
    return 0;
  }
  return undefined;
}

/** Classify a provider HTTP response for mid-run token rotation vs. non-rotatable errors. */
export function classifyTokenFailoverResponse(input: TokenFailoverResponseInput): TokenFailoverClassification {
  const status = input.status;
  const bodyText = input.bodyText ?? '';
  if (!Number.isSafeInteger(status) || status === 200) {
    return NO_ROTATION;
  }
  if (status === 402) {
    return Object.freeze({
      shouldRotate: true,
      exhausted: true,
      severity: 'quota_exhausted',
      reasonCode: 'HTTP_402_QUOTA_EXHAUSTED',
    });
  }
  if (status === 401 || status === 403) {
    return Object.freeze({
      shouldRotate: true,
      exhausted: false,
      severity: 'auth_failed',
      reasonCode: status === 401 ? 'HTTP_401_AUTH_FAILED' : 'HTTP_403_AUTH_FAILED',
    });
  }
  if (status === 429) {
    const quotaExhausted = isQuotaOrBalanceExhaustedMessage(bodyText);
    if (quotaExhausted) {
      return Object.freeze({
        shouldRotate: true,
        exhausted: true,
        severity: 'quota_exhausted',
        reasonCode: 'HTTP_429_QUOTA_EXHAUSTED',
      });
    }
    const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader, { nowMs: input.nowMs });
    return Object.freeze({
      shouldRotate: true,
      exhausted: false,
      severity: 'rate_limited',
      reasonCode: 'HTTP_429_RATE_LIMITED',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
  if (status === 400 && isQuotaOrBalanceExhaustedMessage(bodyText)) {
    return Object.freeze({
      shouldRotate: true,
      exhausted: true,
      severity: 'quota_exhausted',
      reasonCode: 'HTTP_400_QUOTA_EXHAUSTED',
    });
  }
  return NO_ROTATION;
}

function readHttpStatusFromError(err: Record<string, unknown>, code: string): number | undefined {
  const direct = err['httpStatus'] ?? err['status'];
  if (typeof direct === 'number' && Number.isSafeInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }
  const match = /^(?:LLM_)?HTTP_(\d{3})(?:_|$)/.exec(code);
  if (match !== null) {
    const parsed = Number.parseInt(match[1]!, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 599) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * Classify a thrown error (including downstream `LlmCompletionFailureError`-shaped errors)
 * for mid-run token failover.
 */
export function classifyTokenFailoverError(err: unknown): TokenFailoverClassification {
  if (err === null || typeof err !== 'object') {
    return NO_ROTATION;
  }
  const record = err as Record<string, unknown>;
  const code = typeof record['code'] === 'string' ? record['code'].trim() : '';
  if (code.length > 0 && NON_ROTATABLE_ERROR_CODES.has(code)) {
    return NO_ROTATION;
  }

  const message = typeof record['message'] === 'string'
    ? record['message']
    : typeof record['bodyText'] === 'string'
      ? record['bodyText']
      : '';
  const retryAfterHeader = typeof record['retryAfterHeader'] === 'string' ? record['retryAfterHeader'] : null;
  const explicitRetryAfterMs = typeof record['retryAfterMs'] === 'number' && Number.isFinite(record['retryAfterMs']) && record['retryAfterMs'] >= 0
    ? Math.min(DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS, Math.trunc(record['retryAfterMs']))
    : undefined;

  const status = readHttpStatusFromError(record, code);
  if (status !== undefined) {
    const classified = classifyTokenFailoverResponse({
      status,
      bodyText: message,
      retryAfterHeader,
    });
    if (classified.shouldRotate && explicitRetryAfterMs !== undefined && classified.retryAfterMs === undefined && !classified.exhausted) {
      return Object.freeze({ ...classified, retryAfterMs: explicitRetryAfterMs });
    }
    return classified;
  }

  if ((code === 'LLM_STREAM_ERROR' || code === 'STREAM_ERROR') && isQuotaOrBalanceExhaustedMessage(message)) {
    return Object.freeze({
      shouldRotate: true,
      exhausted: true,
      severity: 'quota_exhausted',
      reasonCode: 'STREAM_QUOTA_EXHAUSTED',
    });
  }

  return NO_ROTATION;
}

/**
 * Return true when a caller should skip same-token HTTP 429 retry backoff because either an
 * alternate healthy token is available or the 429 payload signals quota/balance exhaustion.
 */
export function shouldSkipRateLimitRetry(
  status: number,
  rawText: string,
  hasAlternateToken: boolean,
): boolean {
  return status === 429 && (hasAlternateToken || isQuotaOrBalanceExhaustedMessage(rawText));
}

interface InternalSlotMeta {
  cooldownUntilMs: number;
  failureCount: number;
  lastReasonCode: string | null;
}

const PREVALIDATED_TOKENS = Symbol('loopwright.tokenPool.prevalidated');

interface InternalProviderTokenPoolOptions extends ProviderTokenPoolOptions {
  readonly [PREVALIDATED_TOKENS]?: boolean | undefined;
}

/**
 * Unified sticky multi-token credential pool supporting startup readiness probing,
 * severity-tiered cooldowns, cooldown expiry, earliest-expiry fallback, unknown-token guards,
 * and automatic `SecretScrubber` registration across every slot.
 */
export class ProviderTokenPool {
  readonly #provider: string;
  readonly #tokens: readonly string[];
  readonly #scrubber: TokenSecretScrubber;
  readonly #clock: () => number;
  readonly #exhaustedCooldownMs: number;
  readonly #rateLimitedCooldownMs: number;
  readonly #authFailedCooldownMs: number;
  readonly #transientProbeCooldownMs: number;
  readonly #slotMetaByToken = new Map<string, InternalSlotMeta>();
  #activeSlot = 0;

  constructor(tokens: readonly string[], options: ProviderTokenPoolOptions = {}) {
    const internalOptions = options as InternalProviderTokenPoolOptions;
    this.#provider = options.provider?.trim() || 'default';
    this.#scrubber = options.scrubber ?? new SecretScrubber();
    this.#clock = options.clock ?? ((): number => Date.now());
    this.#exhaustedCooldownMs = positiveIntOr(
      options.exhaustedCooldownMs,
      DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS,
      1,
      24 * 60 * 60_000,
    );
    this.#rateLimitedCooldownMs = positiveIntOr(
      options.rateLimitedCooldownMs,
      DEFAULT_RATE_LIMITED_TOKEN_COOLDOWN_MS,
      1,
      24 * 60 * 60_000,
    );
    this.#authFailedCooldownMs = positiveIntOr(
      options.authFailedCooldownMs,
      DEFAULT_AUTH_FAILED_TOKEN_COOLDOWN_MS,
      1,
      24 * 60 * 60_000,
    );
    this.#transientProbeCooldownMs = positiveIntOr(
      options.transientProbeCooldownMs,
      DEFAULT_TRANSIENT_PROBE_COOLDOWN_MS,
      1,
      24 * 60 * 60_000,
    );
    if (internalOptions[PREVALIDATED_TOKENS] === true) {
      this.#tokens = Object.freeze([...tokens]);
      for (const token of this.#tokens) {
        this.#scrubber.register(token);
      }
    } else {
      this.#tokens = parseTokenPoolInput(tokens, {
        scrubber: this.#scrubber,
        maxTokens: MAX_TOKEN_POOL_SIZE,
      });
    }
    for (const token of this.#tokens) {
      this.#slotMetaByToken.set(token, { cooldownUntilMs: 0, failureCount: 0, lastReasonCode: null });
    }
  }

  static fromRaw(
    raw: string | readonly string[] | undefined,
    options: ProviderTokenPoolOptions & ParseTokenPoolOptions = {},
  ): ProviderTokenPool {
    const scrubber = options.scrubber ?? new SecretScrubber();
    const tokens = parseTokenPoolInput(raw, {
      delimiter: options.delimiter,
      maxTokens: options.maxTokens,
      maxTokenBytes: options.maxTokenBytes,
      strictVaultCharacters: options.strictVaultCharacters,
      scrubber,
      validateToken: options.validateToken,
      envName: options.envName,
    });
    const internalOptions: InternalProviderTokenPoolOptions = {
      provider: options.provider,
      scrubber,
      clock: options.clock,
      exhaustedCooldownMs: options.exhaustedCooldownMs,
      rateLimitedCooldownMs: options.rateLimitedCooldownMs,
      authFailedCooldownMs: options.authFailedCooldownMs,
      transientProbeCooldownMs: options.transientProbeCooldownMs,
      [PREVALIDATED_TOKENS]: true,
    };
    return new ProviderTokenPool(tokens, internalOptions);
  }

  get provider(): string {
    return this.#provider;
  }

  get size(): number {
    return this.#tokens.length;
  }

  get activeSlot(): number {
    return this.#activeSlot;
  }

  get tokens(): readonly string[] {
    return this.#tokens;
  }

  get scrubber(): TokenSecretScrubber {
    return this.#scrubber;
  }

  #resolveSlotIndex(tokenOrSlot: string | number): number {
    if (typeof tokenOrSlot === 'number') {
      return Number.isSafeInteger(tokenOrSlot) && tokenOrSlot >= 0 && tokenOrSlot < this.#tokens.length
        ? tokenOrSlot
        : -1;
    }
    return this.#tokens.indexOf(tokenOrSlot);
  }

  #computeCooldownMs(opts?: TokenPoolRotationOptions): number {
    if (typeof opts?.cooldownMs === 'number' && Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0) {
      return Math.trunc(opts.cooldownMs);
    }
    if (opts?.severity === 'quota_exhausted' || opts?.exhausted === true) {
      return this.#exhaustedCooldownMs;
    }
    if (opts?.severity === 'auth_failed') {
      return this.#authFailedCooldownMs;
    }
    const base = this.#rateLimitedCooldownMs;
    if (typeof opts?.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) {
      return Math.min(this.#exhaustedCooldownMs, Math.max(base, Math.trunc(opts.retryAfterMs)));
    }
    return base;
  }

  /** Pin the sticky active slot (e.g. after startup readiness selection). */
  selectSlot(slot: number): boolean {
    if (!Number.isSafeInteger(slot) || slot < 0 || slot >= this.#tokens.length) {
      return false;
    }
    this.#activeSlot = slot;
    return true;
  }

  /** Clear cooldown state and consecutive failure count for a token or slot index after recovery. */
  markHealthy(tokenOrSlot: string | number): boolean {
    const idx = this.#resolveSlotIndex(tokenOrSlot);
    if (idx < 0) return false;
    const token = this.#tokens[idx]!;
    const meta = this.#slotMetaByToken.get(token);
    if (meta !== undefined) {
      meta.cooldownUntilMs = 0;
      meta.failureCount = 0;
      meta.lastReasonCode = null;
    }
    return true;
  }

  /** Place a token or slot index onto cooldown without rotating `activeSlot`. */
  markCooldown(tokenOrSlot: string | number, opts: TokenPoolRotationOptions = {}): number {
    const idx = this.#resolveSlotIndex(tokenOrSlot);
    if (idx < 0) return 0;
    const nowMs = opts.nowMs ?? this.#clock();
    const cooldownMs = this.#computeCooldownMs(opts);
    const token = this.#tokens[idx]!;
    const meta = this.#slotMetaByToken.get(token) ?? { cooldownUntilMs: 0, failureCount: 0, lastReasonCode: null };
    meta.cooldownUntilMs = Math.max(meta.cooldownUntilMs, nowMs + cooldownMs);
    meta.failureCount += 1;
    if (opts.reason !== undefined && opts.reason.length > 0) {
      meta.lastReasonCode = this.#scrubber.scrub(opts.reason).slice(0, 160);
    }
    this.#slotMetaByToken.set(token, meta);
    return meta.cooldownUntilMs;
  }

  /**
   * Resolve the sticky active token:
   * 1. Scans circularly from `activeSlot` for the first healthy slot (`cooldownUntilMs <= nowMs`).
   * 2. If all slots are cooling down, selects the slot with the earliest cooldown expiry.
   */
  getActiveToken(nowMs = this.#clock()): TokenSlotSelection {
    const n = this.#tokens.length;
    if (n === 0) {
      throw new Error(`ProviderTokenPool("${this.#provider}") contains no tokens`);
    }
    if (n === 1) {
      this.#activeSlot = 0;
      const meta = this.#slotMetaByToken.get(this.#tokens[0]!)!;
      const cooling = meta.cooldownUntilMs > nowMs;
      return Object.freeze({
        token: this.#tokens[0]!,
        slot: 0,
        poolSize: 1,
        allCoolingDown: cooling,
        earliestExpiryMs: cooling ? meta.cooldownUntilMs : 0,
      });
    }

    const start = ((this.#activeSlot % n) + n) % n;
    for (let offset = 0; offset < n; offset += 1) {
      const idx = (start + offset) % n;
      const tok = this.#tokens[idx]!;
      const until = this.#slotMetaByToken.get(tok)?.cooldownUntilMs ?? 0;
      if (until <= nowMs) {
        this.#activeSlot = idx;
        return Object.freeze({
          token: tok,
          slot: idx,
          poolSize: n,
          allCoolingDown: false,
          earliestExpiryMs: 0,
        });
      }
    }

    let bestIdx = start;
    let bestUntil = this.#slotMetaByToken.get(this.#tokens[start]!)?.cooldownUntilMs ?? 0;
    for (let offset = 1; offset < n; offset += 1) {
      const idx = (start + offset) % n;
      const until = this.#slotMetaByToken.get(this.#tokens[idx]!)?.cooldownUntilMs ?? 0;
      if (until < bestUntil) {
        bestUntil = until;
        bestIdx = idx;
      }
    }
    this.#activeSlot = bestIdx;
    return Object.freeze({
      token: this.#tokens[bestIdx]!,
      slot: bestIdx,
      poolSize: n,
      allCoolingDown: true,
      earliestExpiryMs: bestUntil,
    });
  }

  /** Return true when at least one distinct slot outside the current slot is healthy. */
  hasAlternateHealthyToken(currentTokenOrSlot?: string | number, nowMs = this.#clock()): boolean {
    const n = this.#tokens.length;
    if (n <= 1) return false;
    const activeIdx = currentTokenOrSlot !== undefined
      ? this.#resolveSlotIndex(currentTokenOrSlot)
      : this.getActiveToken(nowMs).slot;
    for (let i = 0; i < n; i += 1) {
      if (i === activeIdx) continue;
      const until = this.#slotMetaByToken.get(this.#tokens[i]!)?.cooldownUntilMs ?? 0;
      if (until <= nowMs) return true;
    }
    return false;
  }

  /**
   * Place `failedToken` onto cooldown and rotate sticky `activeSlot` to the next healthy slot.
   * Refuses to mutate pool state when `failedToken` is not a member of this pool.
   */
  rotate(failedToken: string, opts: TokenPoolRotationOptions = {}): TokenPoolRotationResult {
    const poolSize = this.#tokens.length;
    const reasonCode = opts.reason ? this.#scrubber.scrub(opts.reason).slice(0, 160) : '';
    const failedIdx = this.#tokens.indexOf(failedToken);
    if (failedIdx < 0) {
      return Object.freeze({
        rotated: false,
        nextToken: null,
        fromSlot: -1,
        toSlot: -1,
        poolSize,
        cooldownUntilMs: 0,
        reasonCode,
      });
    }

    const nowMs = opts.nowMs ?? this.#clock();
    const cooldownUntilMs = this.markCooldown(failedIdx, { ...opts, nowMs });

    if (poolSize <= 1) {
      return Object.freeze({
        rotated: false,
        nextToken: null,
        fromSlot: failedIdx,
        toSlot: failedIdx,
        poolSize,
        cooldownUntilMs,
        reasonCode,
      });
    }

    for (let offset = 1; offset < poolSize; offset += 1) {
      const idx = (failedIdx + offset) % poolSize;
      const candidate = this.#tokens[idx]!;
      if (opts.excludeTokens?.has(candidate) === true) continue;
      const until = this.#slotMetaByToken.get(candidate)?.cooldownUntilMs ?? 0;
      if (until <= nowMs) {
        this.#activeSlot = idx;
        return Object.freeze({
          rotated: true,
          nextToken: candidate,
          fromSlot: failedIdx,
          toSlot: idx,
          poolSize,
          cooldownUntilMs,
          reasonCode,
        });
      }
    }

    return Object.freeze({
      rotated: false,
      nextToken: null,
      fromSlot: failedIdx,
      toSlot: failedIdx,
      poolSize,
      cooldownUntilMs,
      reasonCode,
    });
  }

  /**
   * Run startup readiness probing in priority order starting from `activeSlot`.
   * - Single-slot pools skip network probing unless `forceProbe: true`.
   * - Unhealthy slots discovered during probing are immediately placed onto cooldown.
   * - The first healthy slot becomes the sticky active slot.
   */
  async probeStartup(
    probeFn: (
      token: string,
      context: { readonly slot: number; readonly timeoutMs: number },
    ) => Promise<TokenSlotProbeOutcome>,
    options: ProbeTokenPoolOptions = {},
  ): Promise<ProbeTokenPoolResult> {
    const n = this.#tokens.length;
    if (n === 0) {
      return Object.freeze({ ok: false, slot: -1, token: null, probed: false, attempts: Object.freeze([]) });
    }
    if (n === 1 && options.forceProbe !== true) {
      this.#activeSlot = 0;
      return Object.freeze({
        ok: true,
        slot: 0,
        token: this.#tokens[0]!,
        probed: false,
        attempts: Object.freeze([]),
      });
    }

    const totalBudgetMs = positiveIntOr(options.totalTimeoutMs, DEFAULT_TOKEN_PROBE_TOTAL_TIMEOUT_MS, 50, 120_000);
    const perSlotMs = positiveIntOr(options.perSlotTimeoutMs, DEFAULT_TOKEN_PROBE_SLOT_TIMEOUT_MS, 50, 60_000);
    const deadlineMs = this.#clock() + totalBudgetMs;
    const start = ((this.#activeSlot % n) + n) % n;
    const attempts: TokenSlotProbeAttempt[] = [];

    for (let offset = 0; offset < n; offset += 1) {
      const slot = (start + offset) % n;
      const now = this.#clock();
      const remainingMs = deadlineMs - now;
      if (remainingMs <= 0) {
        attempts.push(Object.freeze({
          slot,
          ok: false,
          status: null,
          reason: 'probe_budget_exhausted',
          exhausted: false,
        }));
        break;
      }

      const token = this.#tokens[slot]!;
      const slotTimeoutMs = Math.min(perSlotMs, remainingMs);
      let outcome: TokenSlotProbeOutcome;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<TokenSlotProbeOutcome>(resolveTimeout => {
          timeoutHandle = setTimeout(() => {
            resolveTimeout({ ok: false, status: null, reason: 'probe_slot_timeout' });
          }, slotTimeoutMs);
          timeoutHandle.unref();
        });
        const probePromise = probeFn(token, { slot, timeoutMs: slotTimeoutMs });
        probePromise.catch(() => { /* observe late rejections after timeout wins the race */ });
        outcome = await Promise.race([probePromise, timeoutPromise]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'probe_error';
        outcome = { ok: false, status: null, reason: msg };
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      }

      if (outcome.ok) {
        this.markHealthy(slot);
        this.#activeSlot = slot;
        attempts.push(Object.freeze({
          slot,
          ok: true,
          status: outcome.status ?? 200,
          reason: this.#scrubber.scrub(outcome.reason ?? 'ok').slice(0, 160),
          exhausted: false,
        }));
        return Object.freeze({
          ok: true,
          slot,
          token,
          probed: true,
          attempts: Object.freeze(attempts),
        });
      }

      const status = typeof outcome.status === 'number' ? outcome.status : null;
      const bodyOrReason = outcome.bodyText ?? outcome.reason ?? '';
      const classification = status !== null
        ? classifyTokenFailoverResponse({
          status,
          bodyText: bodyOrReason,
          retryAfterHeader: outcome.retryAfterHeader,
          nowMs: this.#clock(),
        })
        : (isQuotaOrBalanceExhaustedMessage(bodyOrReason)
          ? { shouldRotate: true, exhausted: true, severity: 'quota_exhausted' as const, reasonCode: 'PROBE_QUOTA_EXHAUSTED' }
          : NO_ROTATION);
      const scrubbedReason = this.#scrubber.scrub(
        outcome.reason ?? (classification.reasonCode || (status !== null ? `http_${status}` : 'probe_failed')),
      ).slice(0, 160);

      this.markCooldown(slot, {
        exhausted: classification.exhausted,
        ...(classification.severity === 'none'
          ? { cooldownMs: this.#transientProbeCooldownMs }
          : { severity: classification.severity }),
        reason: scrubbedReason,
        retryAfterMs: classification.retryAfterMs,
        nowMs: this.#clock(),
      });

      attempts.push(Object.freeze({
        slot,
        ok: false,
        status,
        reason: scrubbedReason,
        exhausted: classification.exhausted,
      }));
    }

    return Object.freeze({
      ok: false,
      slot: -1,
      token: null,
      probed: true,
      attempts: Object.freeze(attempts),
    });
  }

  /** Return a strictly secret-free diagnostic snapshot of slot health and cooldowns. */
  getSnapshot(nowMs = this.#clock()): ProviderTokenPoolSnapshot {
    let healthyCount = 0;
    const slots: TokenSlotStatus[] = this.#tokens.map((token, slot) => {
      const meta = this.#slotMetaByToken.get(token);
      const cooldownUntilMs = meta?.cooldownUntilMs ?? 0;
      const remainingCooldownMs = Math.max(0, cooldownUntilMs - nowMs);
      const healthy = remainingCooldownMs === 0;
      if (healthy) healthyCount += 1;
      return Object.freeze({
        slot,
        healthy,
        cooldownUntilMs,
        remainingCooldownMs,
        failureCount: meta?.failureCount ?? 0,
        lastReasonCode: meta?.lastReasonCode ?? null,
      });
    });
    return Object.freeze({
      provider: this.#provider,
      poolSize: this.#tokens.length,
      activeSlot: this.#activeSlot,
      healthyCount,
      slots: Object.freeze(slots),
    });
  }

  /** Prevent accidental secret serialization via `JSON.stringify(pool)`. */
  toJSON(): ProviderTokenPoolSnapshot {
    return this.getSnapshot();
  }

  /** Internal helper for registry refresh preservation without leaking tokens publicly. */
  _copyStateFrom(previous: ProviderTokenPool): void {
    const prevActiveToken = previous.#tokens[previous.#activeSlot];
    if (prevActiveToken !== undefined) {
      const nextIdx = this.#tokens.indexOf(prevActiveToken);
      if (nextIdx >= 0) {
        this.#activeSlot = nextIdx;
      }
    }
    for (const token of this.#tokens) {
      const prevMeta = previous.#slotMetaByToken.get(token);
      if (prevMeta !== undefined) {
        this.#slotMetaByToken.set(token, {
          cooldownUntilMs: prevMeta.cooldownUntilMs,
          failureCount: prevMeta.failureCount,
          lastReasonCode: prevMeta.lastReasonCode,
        });
      }
    }
  }
}

export interface ProviderTokenPoolRegistryOptions {
  readonly scrubber?: TokenSecretScrubber | undefined;
  readonly clock?: (() => number) | undefined;
  readonly exhaustedCooldownMs?: number | undefined;
  readonly rateLimitedCooldownMs?: number | undefined;
  readonly authFailedCooldownMs?: number | undefined;
}

/**
 * Per-provider registry of `ProviderTokenPool` instances.
 * Preserves sticky `activeSlot` and per-token cooldowns across dynamic token-list refreshes.
 */
export class ProviderTokenPoolRegistry {
  readonly #scrubber: TokenSecretScrubber;
  readonly #clock: () => number;
  readonly #exhaustedCooldownMs: number | undefined;
  readonly #rateLimitedCooldownMs: number | undefined;
  readonly #authFailedCooldownMs: number | undefined;
  readonly #pools = new Map<string, ProviderTokenPool>();

  constructor(options: ProviderTokenPoolRegistryOptions = {}) {
    this.#scrubber = options.scrubber ?? new SecretScrubber();
    this.#clock = options.clock ?? ((): number => Date.now());
    this.#exhaustedCooldownMs = options.exhaustedCooldownMs;
    this.#rateLimitedCooldownMs = options.rateLimitedCooldownMs;
    this.#authFailedCooldownMs = options.authFailedCooldownMs;
  }

  get scrubber(): TokenSecretScrubber {
    return this.#scrubber;
  }

  getPool(providerKey: string): ProviderTokenPool | undefined {
    return this.#pools.get(providerKey);
  }

  /**
   * Register or synchronize a provider's token pool.
   * Registers parsed tokens into `options.scrubber` (or the registry scrubber) on every call.
   * When the token list is unchanged, returns the existing pool instance (retaining its initial
   * cooldown configuration); when changed, constructs a refreshed pool while preserving cooldowns
   * and active slot for retained tokens.
   */
  sync(
    providerKey: string,
    rawOrTokens: string | readonly string[],
    options: ParseTokenPoolOptions = {},
  ): ProviderTokenPool {
    const effectiveScrubber = options.scrubber ?? this.#scrubber;
    const tokens = parseTokenPoolInput(rawOrTokens, {
      ...options,
      scrubber: effectiveScrubber,
    });
    if (effectiveScrubber !== this.#scrubber) {
      for (const token of tokens) {
        this.#scrubber.register(token);
      }
    }
    const existing = this.#pools.get(providerKey);
    if (
      existing !== undefined
      && existing.tokens.length === tokens.length
      && existing.tokens.every((tok, idx) => tok === tokens[idx])
    ) {
      return existing;
    }
    const internalOptions: InternalProviderTokenPoolOptions = {
      provider: providerKey,
      scrubber: effectiveScrubber,
      clock: this.#clock,
      exhaustedCooldownMs: this.#exhaustedCooldownMs,
      rateLimitedCooldownMs: this.#rateLimitedCooldownMs,
      authFailedCooldownMs: this.#authFailedCooldownMs,
      [PREVALIDATED_TOKENS]: true,
    };
    const next = new ProviderTokenPool(tokens, internalOptions);
    if (existing !== undefined) {
      next._copyStateFrom(existing);
    }
    this.#pools.set(providerKey, next);
    return next;
  }

  /** Adopt an already-constructed pool (e.g. pre-seeded from startup probes) under `providerKey`. */
  setPool(providerKey: string, pool: ProviderTokenPool): void {
    for (const token of pool.tokens) {
      this.#scrubber.register(token);
    }
    this.#pools.set(providerKey, pool);
  }

  resolveToken(
    providerKey: string,
    rawOrTokens?: string | readonly string[],
    nowMs = this.#clock(),
  ): TokenSlotSelection {
    const pool = rawOrTokens !== undefined
      ? this.sync(providerKey, rawOrTokens)
      : this.#pools.get(providerKey);
    if (pool === undefined) {
      throw new Error(`No token pool registered for provider "${providerKey}"`);
    }
    return pool.getActiveToken(nowMs);
  }

  hasAlternateHealthyToken(
    providerKey: string,
    rawOrTokens?: string | readonly string[],
    nowMs = this.#clock(),
  ): boolean {
    const pool = rawOrTokens !== undefined
      ? this.sync(providerKey, rawOrTokens)
      : this.#pools.get(providerKey);
    if (pool === undefined) return false;
    return pool.hasAlternateHealthyToken(undefined, nowMs);
  }

  rotateToken(
    providerKey: string,
    failedToken: string,
    opts: TokenPoolRotationOptions = {},
    rawOrTokens?: string | readonly string[],
  ): TokenPoolRotationResult {
    const pool = rawOrTokens !== undefined
      ? this.sync(providerKey, rawOrTokens)
      : this.#pools.get(providerKey);
    if (pool === undefined) {
      return Object.freeze({
        rotated: false,
        nextToken: null,
        fromSlot: -1,
        toSlot: -1,
        poolSize: 0,
        cooldownUntilMs: 0,
        reasonCode: opts.reason ?? '',
      });
    }
    return pool.rotate(failedToken, opts);
  }

  getSnapshot(providerKey: string, nowMs = this.#clock()): ProviderTokenPoolSnapshot | undefined {
    return this.#pools.get(providerKey)?.getSnapshot(nowMs);
  }

  toJSON(): Readonly<Record<string, ProviderTokenPoolSnapshot>> {
    const out: Record<string, ProviderTokenPoolSnapshot> = {};
    for (const [key, pool] of this.#pools.entries()) {
      out[key] = pool.getSnapshot();
    }
    return Object.freeze(out);
  }
}

function isWallBudgetExhausted(
  remainingWallBudgetMs: number | (() => number | undefined) | undefined,
  marginMs: number,
  minUsableMs: number,
): boolean {
  const remaining = typeof remainingWallBudgetMs === 'function'
    ? remainingWallBudgetMs()
    : remainingWallBudgetMs;
  if (typeof remaining !== 'number' || !Number.isFinite(remaining)) {
    return false;
  }
  return Math.trunc(remaining) - marginMs < minUsableMs;
}

/**
 * Execute an operation with mid-run hot token failover across untried healthy slots in `pool`.
 * Enforces wall-budget margin guards, per-call tried-token deduplication, and secret-free telemetry.
 */
export async function executeWithTokenFailover<T>(
  options: ExecuteWithTokenFailoverOptions<T>,
): Promise<ExecuteWithTokenFailoverResult<T>> {
  const { pool } = options;
  const poolSize = pool.size;
  if (poolSize === 0) {
    throw new Error(`ProviderTokenPool("${pool.provider}") contains no tokens`);
  }
  const classify = options.classifyError ?? classifyTokenFailoverError;
  const maxAttempts = positiveIntOr(options.maxAttempts, poolSize, 1, poolSize);
  const marginMs = Math.max(0, Math.trunc(options.wallBudgetMarginMs ?? DEFAULT_TOKEN_FAILOVER_WALL_BUDGET_MARGIN_MS));
  const minUsableMs = Math.max(1, Math.trunc(options.minUsableBudgetMs ?? MIN_TOKEN_FAILOVER_USABLE_BUDGET_MS));

  const initial = pool.getActiveToken();
  let currentToken = initial.token;
  let currentSlot = initial.slot;
  const triedTokens = new Set<string>();
  let failovers = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    triedTokens.add(currentToken);
    try {
      const value = await options.executeAttempt(currentToken, {
        slot: currentSlot,
        attempt,
        poolSize,
      });
      pool.markHealthy(currentToken);
      return Object.freeze({
        value,
        slot: currentSlot,
        attempts: attempt + 1,
        failovers,
      });
    } catch (err) {
      try {
        options.onAttemptError?.(err, { slot: currentSlot, attempt });
      } catch {
        // Host telemetry callback failures must never mask the provider error or bypass failover.
      }
      const classification = classify(err);
      const hasMoreAttempts = attempt + 1 < maxAttempts;
      if (
        hasMoreAttempts
        && classification.shouldRotate
        && !isWallBudgetExhausted(options.remainingWallBudgetMs, marginMs, minUsableMs)
      ) {
        const rot = pool.rotate(currentToken, {
          exhausted: classification.exhausted,
          severity: classification.severity,
          reason: classification.reasonCode,
          retryAfterMs: classification.retryAfterMs,
          excludeTokens: triedTokens,
        });
        if (rot.rotated && rot.nextToken !== null && !triedTokens.has(rot.nextToken)) {
          failovers += 1;
          options.onFailover?.(Object.freeze({
            provider: pool.provider,
            fromSlot: rot.fromSlot,
            toSlot: rot.toSlot,
            poolSize: rot.poolSize,
            exhausted: classification.exhausted,
            severity: classification.severity,
            reasonCode: classification.reasonCode,
          }));
          currentToken = rot.nextToken;
          currentSlot = rot.toSlot;
          continue;
        }
      }
      throw err;
    }
  }

  throw new Error('Token failover loop exhausted unexpectedly');
}
