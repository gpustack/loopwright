import { snapshot, type Json } from './boundary.js';
import { findingsSchema, metricsSchema, object, optional, record, text, type MetricsMap, type StructuredFinding } from './contracts.js';
import { attempt, fail, type Result } from './diagnostics.js';
import { LIMITS, LOCAL_CHECK_LIMITS } from './limits.js';

/**
 * Managed Controller `command.v1` contract: what the controller hands the script and what it reads back.
 * It is a sibling of the Taskpack `command.v1` contract, not a shared implementation.
 */

/** Every environment variable name the controller sets for a `command.v1` child. The controller's own `process.env` is never read or passed. */
export const LOCAL_CHECK_ENV_NAMES: readonly string[] = Object.freeze([
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS',
  'LOOPWRIGHT_CANDIDATE_DIR', 'LOOPWRIGHT_BASE_DIR', 'LOOPWRIGHT_STAGED_DIR', 'LOOPWRIGHT_CHECK_OUT', 'LOOPWRIGHT_RUN_ID', 'LOOPWRIGHT_STEP_ID', 'LOOPWRIGHT_CHECK_ID',
]);

/** Fixed values among those names; `PATH`, `HOME`, `TMPDIR`, and the `LOOPWRIGHT_*` names are resolved per check. */
export const LOCAL_CHECK_ENV_FIXED: Readonly<Record<string, string>> = Object.freeze({
  LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false',
});

/** `PATH` after the resolved `toolchainPaths` are prepended. */
export const LOCAL_CHECK_PATH_BASE = '/usr/local/bin:/usr/bin:/bin';

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** The `env` parameter rule: an uppercase identifier of at most 64 characters that never takes the controller's `LOOPWRIGHT_` prefix. */
export function isLocalCheckEnvName(name: string): boolean {
  return ENV_NAME_PATTERN.test(name) && !name.startsWith('LOOPWRIGHT_');
}

/** The handler parameters, already validated by the registry; the controller re-verifies them before execution. */
export interface LocalCheckSpec {
  readonly script: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly toolchainPaths: readonly string[];
  readonly timeoutMs: number;
}

/** What the controller reads back from `$LOOPWRIGHT_CHECK_OUT`. */
export interface LocalCheckOutput {
  readonly detail?: string;
  readonly metrics?: MetricsMap;
  readonly findings?: readonly StructuredFinding[];
}

const localCheckOutputShape = record({
  detail: optional(text(1, LIMITS.string)),
  metrics: optional(metricsSchema),
  findings: optional(findingsSchema),
});
const OUTPUT_KEYS: ReadonlySet<string> = new Set(['detail', 'metrics', 'findings']);

/**
 * Strict parser for the `$LOOPWRIGHT_CHECK_OUT` file: at most `LOCAL_CHECK_LIMITS.checkOutBytes` bytes of strict JSON
 * `{ detail?, metrics?, findings? }`. `passed`, `summary`, and every other key are refused; `detail` keeps the existing
 * detail limit and `metrics`/`findings` keep the gate bounds. Every refusal carries an exact diagnostic code.
 */
export function parseLocalCheckOut(bytes: Uint8Array): Result<LocalCheckOutput> {
  return attempt(() => {
    if (bytes.byteLength > LOCAL_CHECK_LIMITS.checkOutBytes) fail('LIMIT_BYTES');
    let source: string;
    try { source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail('INPUT_UNSUPPORTED'); }
    const value: Json = snapshot(source, { inputBytes: LOCAL_CHECK_LIMITS.checkOutBytes });
    const input = object(value, '');
    for (const key of Object.keys(input)) if (!OUTPUT_KEYS.has(key)) fail('FIELD_UNKNOWN', '/' + key);
    return localCheckOutputShape(value, '');
  });
}
