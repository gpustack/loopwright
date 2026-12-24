import { posix } from 'node:path';
import {
  digestArtifact,
  HANDOFF_LIMITS,
  isWritablePath,
  LIMITS,
  OVERLAY_LIMITS,
  matchesScopePattern,
  resolveOverlayLimits,
  validateRelativePath,
  validateScopePattern,
  type HardwareTargetSpec,
  type MetricBucketScope,
  type MetricThresholdRule,
  type OverlayLimits,
  type ResourceActivationPhase,
  type ResourceActivationRule,
  type ReworkPolicy,
  type StepHandoffSelect,
  type StepHandoffSelector,
  type StepHandoffSource,
} from '@loopwright/core';
import { SecretScrubber } from './scrubber.js';
import { STANDARD_PI_PROVIDER_ENV } from '@loopwright/agent-pi/catalog';
import {
  HtmlExtractError,
  MAX_CANONICAL_TOKENS,
  MAX_CANONICAL_TOKEN_BYTES,
  MAX_REGEX_WORKER_TIMEOUT_MS,
  MAX_SSRF_RESPONSE_BYTES,
  normalizeDnsHostname,
  validateSafeSubsetRegex,
  validateWebDomainPattern,
} from '@loopwright/agent-pi/web';
import { DECISION_PROVIDER_API_KEY_ENV } from '@loopwright/decisions';
import {
  DEFAULT_MEMORY_MAX_ENTRIES,
  DEFAULT_MEMORY_MAX_PROMPT_ENTRIES,
  DEFAULT_MEMORY_TTL_DAYS,
} from '@loopwright/memory';
import {
  BASELINE_ALIGNMENT_POLICIES, DEFAULT_BASELINE_ALIGNMENT_POLICY,
  DEFAULT_BASELINE_MAX_CONFLICT_BYTES, DEFAULT_BASELINE_MAX_CONFLICT_FILES,
  DEFAULT_COMMENT_PREFIXES, DEFAULT_REPAIR_CHAIN_BRANCH_PREFIX,
  DEFAULT_REPAIR_CHAIN_MAX_ITERATIONS, DEFAULT_REPAIR_CHAIN_MAX_PRS_PER_24H,
  DEFAULT_WORKFLOW_RUN_TRIGGER_CONCLUSIONS, DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS,
  GITHUB_PROTECTED_AUTOMATION_PATHS, LOCAL_PROTECTED_AUTOMATION_PATHS,
  LOCAL_COMMAND_GATE_ENDPOINT_ID, MAX_BASELINE_MAX_CONFLICT_BYTES, MAX_BASELINE_MAX_CONFLICT_FILES,
  MAX_PULL_REQUEST_CHANGED_FILES, MAX_REPAIR_CHAIN_ITERATIONS_CEILING, MAX_REPAIR_CHAIN_PRS_PER_24H_CEILING,
  MAX_SLICE_KEYS_PER_ENTRY, MAX_SLICE_PATH_MAP_RULES, MAX_STEP_REWORKS,
  MAX_TASKPACK_ROLES, MAX_TASKPACK_STEPS, MAX_TASKPACK_TRIGGER_EVENTS, MAX_TRIGGER_FILTER_ITEMS,
  MIN_BASELINE_MAX_CONFLICT_BYTES, MIN_BASELINE_MAX_CONFLICT_FILES,
  MULTI_TENANT_HOST_POLICY, REPOSITORY_FULL_NAME_PATTERN, SLICE_IDENTIFIER_PATTERN,
  SLICE_SCRIPT_MAX_TIMEOUT_SECONDS, TASKPACK_COMMENT_COMMANDS, TASKPACK_MANIFEST_API_VERSION,
  TASKPACK_MANIFEST_BYTES, TASKPACK_OUTPUT_FORMATS, TASKPACK_TOOL_NAMES, TaskpackError,
  WORKFLOW_RUN_TRIGGER_CONCLUSIONS,
  type BaselineAlignmentConfig, type BaselineAlignmentOverride, type BaselineAlignmentPolicy,
  type CandidateScopeSnapshot,
  type CommandMountMode,
  type ExecutionHostPolicy, type PolicyProfile,
  type PullRequestMergedTriggerMatcher, type PullRequestMergedTriggerWhere,
  type ResolvedBaselineAlignmentConfig, type ResolvedCommandMount, type ResolvedTaskpackExecutionCapabilities,
  type SandboxBackendId, type SandboxCapability,
  type SandboxNetworkMode, type TagPushedTriggerMatcher, type TargetMatrixCell,
  type TaskpackCheckParameterValue, type TaskpackCommentCommand, type TaskpackDecisionDisclosurePolicy,
  type TaskpackDecisionProviderKind, type TaskpackDecisionsDeclaration, type TaskpackDecisionTriageRule,
  type TaskpackDecisionTriageRuleKind, type TaskpackDecisionTriageSeverity,
  type TaskpackExecutionCapabilitiesDeclaration, type TaskpackExecutionDeclaration,
  type TaskpackExecutionDigestsDeclaration, type TaskpackExecutionMode,
  type TaskpackExternalGateDeclaration, type TaskpackExternalGateImplementation, type TaskpackHttpMcpServerDeclaration,
  type TaskpackLimitsDeclaration, type TaskpackManifest, type TaskpackManifestWithProposal, type TaskpackMcpDeclaration,
  type TaskpackMcpServerDeclaration, type TaskpackMemoryApplyMode, type TaskpackMemoryDeclaration,
  type TaskpackMemoryNoBudgetMode, type TaskpackModelDeclaration, type TaskpackOutputDeclaration,
  type TaskpackOutputFormat, type TaskpackOutputsDeclaration, type TaskpackPathMapSliceOutputDeclaration,
  type TaskpackPreflightDeclaration, type TaskpackProposalDeclaration,
  type TaskpackPublicationDeclaration, type TaskpackRepairChainDeclaration, type TaskpackResourceEntry,
  type TaskpackRoleDeclaration, type TaskpackRolePurpose,
  type TaskpackSandboxDeclaration, type TaskpackScriptSliceOutputDeclaration,
  type TaskpackSliceOutputDeclaration, type TaskpackSlicePathMapRule, type TaskpackSliceRecord,
  type TaskpackStdioMcpServerDeclaration, type TaskpackStepDeclaration,
  type TaskpackStepKind, type TaskpackSubmissionDeclaration, type TaskpackTargetDeclaration,
  type TaskpackToolName, type TaskpackTriggerEventContext, type TaskpackTriggerEventMatcher,
  type TaskpackTriggerMatchResult, type TaskpackTriggersDeclaration, type TaskpackUpstreamDescriptor,
  type TaskpackUpstreamExtractSpec,
  type TaskpackUpstreamGroupDeclaration, type TaskpackUpstreamGroupPolicy,
  type TaskpackGitFileUpstreamDescriptor, type TaskpackHttpPageUpstreamDescriptor,
  type TaskpackLegacyUpstreamDescriptor, type TaskpackLegacyUpstreamKind,
  type TaskpackV2CheckDeclaration, type TaskpackV2Manifest,
  type TaskpackWebDeclaration, type TaskpackWebFetchDeclaration, type TaskpackWebSearchDeclaration,
  type TableColumnSelector, type WorkflowRunCompletedTriggerMatcher, type WorkflowRunCompletedTriggerWhere,
  type WorkflowRunTriggerConclusion,
} from './types.js';
import { parseYamlDocument, type Json } from './yaml.js';
import { validateTaskpackModelsDeclaration } from './models-config.js';

export { MULTI_TENANT_HOST_POLICY };
export type { Json };

export const IDENTIFIER_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
export const WORKFLOW_FILE_PATH_PATTERN = /^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:yml|yaml)$/;
export const SAFE_WORKFLOW_BASENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:yml|yaml)$/;
const GITHUB_TRIGGER_EVENT_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const TARGET_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const COMMENT_PREFIX_PATTERN = /^\/[A-Za-z0-9_-]{0,31}$/;
const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const RESERVED_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const COMMAND_ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MCP_SERVER_ID_PATTERN = /^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*$/;
const HTTP_HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
const VERSION_PATH_PATTERN = /^(?:\$(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_-]+|\[\d+\]|\['[^'\r\n]+'\]|\["[^"\r\n]+"\])*$/;
const SECRET_VAR_KEY_PATTERN = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CREDENTIAL|BEARER|COOKIE|SESSION_KEY|SIGNING_KEY|GH_PAT)(?:$|_)/i;
const SECRET_VAR_VALUE_PATTERN = /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{8,})/i;
const MAX_SPEC_VARS = 64;
const MAX_SPEC_VAR_VALUE_LENGTH = 512;
const MAX_DECISION_TRIAGE_RULES = 100;
const RESERVED_COMMAND_ENV_NAMES = new Set([
  'GH_TOKEN', 'GITHUB_TOKEN', 'BASH_ENV', 'ENV', 'NODE_OPTIONS',
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LLM_TOKEN',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN',
  ...Object.values(STANDARD_PI_PROVIDER_ENV),
  ...Object.values(DECISION_PROVIDER_API_KEY_ENV).flat(),
]);
const RESERVED_COMMAND_ENV_PREFIXES = [
  'LOOPWRIGHT_', 'INPUT_', 'GITHUB_APP_', 'ACTIONS_', 'RUNNER_', 'LD_', 'DYLD_', 'GIT_',
] as const;
const FORBIDDEN_WEB_SEARCH_API_KEY_ENV_PREFIXES = [
  'LOOPWRIGHT_', 'INPUT_', 'GITHUB_APP_', 'ACTIONS_', 'RUNNER_', 'AWS_', 'LD_', 'DYLD_', 'GIT_',
] as const;
const FORBIDDEN_WEB_SEARCH_AUTH_HEADERS: ReadonlySet<string> = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade',
]);
const SAFE_GIT_REF_PATTERN = /^[A-Za-z0-9_./@^~{}-]{1,256}$/;
const WEB_QUERY_PARAM_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const LEGACY_UPSTREAM_KINDS: ReadonlySet<string> = new Set<TaskpackLegacyUpstreamKind>([
  'github-release', 'git-tag', 'git-commit', 'http-json', 'custom-table',
]);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SUITE_INJECTED_PROTECTED_PATHS = new WeakMap<TaskpackManifest, readonly string[]>();

/**
 * Internal suite-loader registry recording raw protected paths injected by `TaskpackSuite`
 * (disjoint from user-declared compiled `spec.scope.protected` entries). Stored in a private
 * `WeakMap` (never on the public manifest type) so untrusted/forged manifest JSON cannot spoof it.
 */
export function recordSuiteInjectedProtectedPaths(
  manifest: TaskpackManifest,
  paths: readonly string[],
): void {
  if (paths.length === 0) return;
  SUITE_INJECTED_PROTECTED_PATHS.set(manifest, Object.freeze([...paths]));
}

export function getSuiteInjectedProtectedPaths(manifest: TaskpackManifest): readonly string[] {
  return SUITE_INJECTED_PROTECTED_PATHS.get(manifest) ?? [];
}
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const DOTTED_VERSION_RE = /^\d+(?:\.\d+)*$/;
const METRIC_KEY_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]+$/;
const MAX_NODES = 4096;
const MAX_DEPTH = 16;
const MAX_COLLECTION = 512;
const MAX_STRING = 8192;
const DEFAULT_DECISION_MIN_CONFIDENCE = 0.8;
const DEFAULT_DECISION_CONFIRM_THRESHOLD = 0.6;

function manifestInvalid(message: string, path: string): never {
  throw new TaskpackError('TASKPACK_MANIFEST_INVALID', message, path);
}

function decodeText(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TaskpackError('TASKPACK_MANIFEST_INVALID', 'manifest bytes are not valid UTF-8', '/'); }
}

function resolvePolicyProfile(
  explicitProfile: PolicyProfile | undefined,
  hostProfile: PolicyProfile | undefined,
): PolicyProfile {
  if (explicitProfile !== undefined && explicitProfile !== 'local' && explicitProfile !== 'github') {
    throw new TaskpackError('TASKPACK_HOST_BINDING_INVALID', `unsupported policyProfile "${String(explicitProfile)}"`, '/policyProfile');
  }
  if (hostProfile !== undefined && hostProfile !== 'local' && hostProfile !== 'github') {
    throw new TaskpackError('TASKPACK_HOST_BINDING_INVALID', `unsupported hostPolicy.policyProfile "${String(hostProfile)}"`, '/hostPolicy/policyProfile');
  }
  if (explicitProfile !== undefined && hostProfile !== undefined && explicitProfile !== hostProfile) {
    throw new TaskpackError(
      'TASKPACK_HOST_BINDING_INVALID',
      `conflicting policyProfile "${explicitProfile}" and hostPolicy.policyProfile "${hostProfile}"`,
      '/policyProfile',
    );
  }
  return explicitProfile ?? hostProfile ?? 'local';
}

// ---------------------------------------------------------------------------
// Strict bounded JSON scanner (duplicate member names can never survive)
// ---------------------------------------------------------------------------

export interface ParseJsonSubsetLimits {
  readonly maxNodes?: number | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxCollection?: number | undefined;
  readonly maxString?: number | undefined;
  readonly diagPath?: string | undefined;
}

export function parseJsonSubset(source: string, limits: ParseJsonSubsetLimits = {}): Json {
  const maxNodes = limits.maxNodes ?? MAX_NODES;
  const maxDepth = limits.maxDepth ?? MAX_DEPTH;
  const maxCollection = limits.maxCollection ?? MAX_COLLECTION;
  const maxString = limits.maxString ?? MAX_STRING;
  const rootPath = limits.diagPath ?? '/';
  let offset = 0, nodes = 0;
  const charAt = (index: number): string => source.charAt(index);
  const string = (): string => {
    const start = offset++;
    let closed = false;
    while (offset < source.length) {
      const char = charAt(offset++);
      if (char === '"') { closed = true; break; }
      if (char === '\\') offset++;
    }
    if (!closed) manifestInvalid('unterminated JSON string', rootPath);
    let value: unknown;
    try { value = JSON.parse(source.slice(start, offset)); } catch { manifestInvalid('invalid JSON string escape', rootPath); }
    if (typeof value !== 'string' || value.length > maxString) manifestInvalid('JSON string out of bounds', rootPath);
    return value;
  };
  const value = (depth: number, path: string): Json => {
    if (++nodes > maxNodes || depth > maxDepth) manifestInvalid('JSON document exceeds node or depth limits', path);
    skipSpace();
    const char = charAt(offset);
    if (char === '{') {
      offset++;
      const output: Record<string, Json> = {}, keys = new Set<string>();
      skipSpace();
      if (charAt(offset) === '}') { offset++; return output; }
      while (true) {
        skipSpace();
        if (charAt(offset) !== '"') manifestInvalid('JSON object keys must be strings', path);
        const key = string();
        if (keys.has(key)) manifestInvalid(`duplicate JSON member "${key}"`, `${path}/${key}`);
        if (FORBIDDEN_KEYS.has(key)) manifestInvalid(`forbidden JSON member "${key}"`, path);
        keys.add(key);
        skipSpace();
        if (charAt(offset++) !== ':') manifestInvalid('expected ":" after JSON member name', path);
        output[key] = value(depth + 1, `${path}/${key}`);
        skipSpace();
        const delimiter = charAt(offset++);
        if (delimiter === '}') return output;
        if (delimiter !== ',') manifestInvalid('expected "," or "}" in JSON object', path);
      }
    }
    if (char === '[') {
      offset++;
      const items: Json[] = [];
      skipSpace();
      if (charAt(offset) === ']') { offset++; return items; }
      while (true) {
        if (items.length >= maxCollection) manifestInvalid('JSON array exceeds collection limits', path);
        items.push(value(depth + 1, `${path}/${items.length}`));
        skipSpace();
        const delimiter = charAt(offset++);
        if (delimiter === ']') return items;
        if (delimiter !== ',') manifestInvalid('expected "," or "]" in JSON array', path);
      }
    }
    if (char === '"') return string();
    const literal = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(source.slice(offset));
    if (literal === null) manifestInvalid('invalid JSON value', path);
    offset += literal[0].length;
    if (literal[0] === 'true') return true;
    if (literal[0] === 'false') return false;
    if (literal[0] === 'null') return null;
    const number = Number(literal[0]);
    if (!Number.isFinite(number) || Object.is(number, -0)) manifestInvalid('JSON number out of bounds', path);
    return number;
  };
  const skipSpace = () => { while (offset < source.length && /[\x20\t\r\n]/.test(charAt(offset))) offset++; };
  const parsed = value(1, rootPath);
  skipSpace();
  if (offset !== source.length) manifestInvalid('trailing content after JSON document', rootPath);
  return parsed;
}

// ---------------------------------------------------------------------------
// Taskpack 2.0 execution trust modes, trigger checks, & dual-key host authority
// ---------------------------------------------------------------------------

export const MAX_COMMAND_MOUNTS = 16;
export const MAX_ALLOWED_HOST_MOUNTS = 32;

const FORBIDDEN_HOST_MOUNT_EXACT_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/Users',
  '/home',
  '/tmp',
  '/private',
  '/private/tmp',
  '/var',
  '/private/var',
  '/var/folders',
  '/private/var/folders',
  '/opt',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/lib32',
  '/run',
  '/var/run',
  '/private/var/run',
  '/var/lib',
]);

const FORBIDDEN_HOST_MOUNT_SOURCE_SUBTREES: readonly string[] = Object.freeze([
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/root',
  '/boot',
  '/private/var/db',
  '/var/lib',
]);

const FORBIDDEN_HOST_MOUNT_TARGET_SUBTREES: readonly string[] = Object.freeze([
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/root',
  '/boot',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/lib32',
]);

function isPathWithinPrefix(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

/** Normalize and validate an absolute POSIX mount path (rejects `/`, `..`, and control/quote characters). */
export function normalizeAbsoluteHostMountPath(
  rawPath: unknown,
  diagPath: string,
  errorCode: 'TASKPACK_MANIFEST_INVALID' | 'ACTION_INPUT_INVALID' = 'TASKPACK_MANIFEST_INVALID',
): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 1024) {
    throw new TaskpackError(errorCode, 'host mount path must be a non-empty string of at most 1024 characters', diagPath);
  }
  if (/[\0\r\n"\\]/.test(rawPath) || !rawPath.startsWith('/')) {
    throw new TaskpackError(errorCode, `host mount path "${rawPath}" must be a clean absolute POSIX path`, diagPath);
  }
  const rawSegments = rawPath.split('/');
  if (rawSegments.includes('..')) {
    throw new TaskpackError(errorCode, `host mount path "${rawPath}" must not contain ".." traversal segments`, diagPath);
  }
  let normalized = posix.normalize(rawPath);
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized === '/' || !normalized.startsWith('/')) {
    throw new TaskpackError(errorCode, `host mount path "${rawPath}" must not be "/"`, diagPath);
  }
  return normalized;
}

/** True when a normalized mount path targets a forbidden broad root or sensitive system subtree. */
export function isForbiddenHostMountPath(normalizedPath: string, role: 'source' | 'target'): boolean {
  if (FORBIDDEN_HOST_MOUNT_EXACT_ROOTS.has(normalizedPath)) return true;
  const subtrees = role === 'source'
    ? FORBIDDEN_HOST_MOUNT_SOURCE_SUBTREES
    : FORBIDDEN_HOST_MOUNT_TARGET_SUBTREES;
  return subtrees.some(prefix => isPathWithinPrefix(normalizedPath, prefix));
}

/** Parse operator-supplied `allow-host-mounts` (comma/newline string or array) into normalized absolute paths. */
export function parseAllowedHostMounts(
  raw: string | readonly string[] | undefined,
  diagPath = 'allow-host-mounts',
): readonly string[] {
  if (raw === undefined) return Object.freeze([]);
  const rawEntries = typeof raw === 'string'
    ? raw.split(/[,\r\n]+/).map(entry => entry.trim()).filter(entry => entry.length > 0)
    : raw.map(entry => (typeof entry === 'string' ? entry.trim() : entry)).filter(entry => entry !== '');
  if (rawEntries.length > MAX_ALLOWED_HOST_MOUNTS) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      `allow-host-mounts exceeds maximum of ${MAX_ALLOWED_HOST_MOUNTS} entries`,
      diagPath,
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [idx, entry] of rawEntries.entries()) {
    const normalized = normalizeAbsoluteHostMountPath(entry, `${diagPath}/${idx}`, 'ACTION_INPUT_INVALID');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return Object.freeze(out);
}

/** True when `mountSource` is explicitly authorized by `allowedHostMounts` (exact normalized match or optional canonical resolver). */
export function isHostMountAuthorized(
  mountSource: string,
  allowedHostMounts: readonly string[] | undefined,
  canonicalize?: (pathValue: string) => string | null,
): boolean {
  if (allowedHostMounts === undefined || allowedHostMounts.length === 0) return false;
  let normalizedSource: string;
  try {
    normalizedSource = normalizeAbsoluteHostMountPath(mountSource, 'mount.source');
  } catch {
    return false;
  }
  const canonSource = canonicalize?.(normalizedSource) ?? null;
  for (const rawAllowed of allowedHostMounts) {
    let normalizedAllowed: string;
    try {
      normalizedAllowed = normalizeAbsoluteHostMountPath(rawAllowed, 'allowedHostMounts', 'ACTION_INPUT_INVALID');
    } catch {
      continue;
    }
    if (normalizedAllowed === normalizedSource) return true;
    if (canonSource !== null && canonicalize !== undefined) {
      const canonAllowed = canonicalize(normalizedAllowed);
      if (canonAllowed !== null && canonAllowed === canonSource) return true;
    }
  }
  return false;
}

/** Resolve effective execution capability booleans from `mode` defaults plus explicit manifest overrides. */
export function resolveExecutionCapabilities(
  mode: TaskpackExecutionMode,
  overrides: TaskpackExecutionCapabilitiesDeclaration = {},
): ResolvedTaskpackExecutionCapabilities {
  const privilegedDefault = mode === 'privileged';
  return Object.freeze({
    allowHostEnv: overrides.allowHostEnv ?? privilegedDefault,
    allowHostPath: overrides.allowHostPath ?? privilegedDefault,
    mountReadOnlyGit: overrides.mountReadOnlyGit ?? privilegedDefault,
    allowCheckNetwork: overrides.allowCheckNetwork ?? privilegedDefault,
    allowWorkflowWrites: overrides.allowWorkflowWrites ?? false,
    allowAgentNetwork: overrides.allowAgentNetwork ?? false,
    ...(overrides.allowUnisolatedWeb !== undefined ? { allowUnisolatedWeb: overrides.allowUnisolatedWeb } : {}),
  });
}

/** Validate and normalize an untrusted `command.v1` `parameters.mounts` array (shared across schema, compiler, and staged secrets). */
export function normalizeCommandMountList(
  rawMounts: unknown,
  diagPath: string,
  errorCode: 'TASKPACK_MANIFEST_INVALID' | 'ACTION_INPUT_INVALID' = 'TASKPACK_MANIFEST_INVALID',
): readonly ResolvedCommandMount[] {
  if (!Array.isArray(rawMounts) || rawMounts.length > MAX_COMMAND_MOUNTS) {
    throw new TaskpackError(errorCode, `command.v1 mounts must be an array of 0..${MAX_COMMAND_MOUNTS} entries`, diagPath);
  }
  const seenTargets = new Set<string>();
  const parsedMounts: ResolvedCommandMount[] = [];
  for (const [mIdx, rawMount] of rawMounts.entries()) {
    const mPath = `${diagPath}/${mIdx}`;
    if (!isPlainObjectRecord(rawMount)) {
      throw new TaskpackError(errorCode, 'command.v1 mount entry must be an object', mPath);
    }
    for (const key of Object.keys(rawMount)) {
      if (FORBIDDEN_KEYS.has(key) || (key !== 'source' && key !== 'target' && key !== 'mode')) {
        throw new TaskpackError(errorCode, `command.v1 mount entry has unsupported key "${key}"`, `${mPath}/${key}`);
      }
    }
    const source = normalizeAbsoluteHostMountPath(rawMount['source'], `${mPath}/source`, errorCode);
    if (isForbiddenHostMountPath(source, 'source')) {
      throw new TaskpackError(
        errorCode === 'ACTION_INPUT_INVALID' ? 'ACTION_INPUT_INVALID' : 'TASKPACK_SCOPE_VIOLATION',
        `command.v1 mount source "${source}" targets a forbidden host path`,
        `${mPath}/source`,
      );
    }
    const target = rawMount['target'] === undefined
      ? source
      : normalizeAbsoluteHostMountPath(rawMount['target'], `${mPath}/target`, errorCode);
    if (isForbiddenHostMountPath(target, 'target')) {
      throw new TaskpackError(
        errorCode === 'ACTION_INPUT_INVALID' ? 'ACTION_INPUT_INVALID' : 'TASKPACK_SCOPE_VIOLATION',
        `command.v1 mount target "${target}" targets a forbidden sandbox path`,
        `${mPath}/target`,
      );
    }
    if (seenTargets.has(target)) {
      throw new TaskpackError(errorCode, `duplicate command.v1 mount target "${target}"`, `${mPath}/target`);
    }
    seenTargets.add(target);
    let mountMode: CommandMountMode = 'ro';
    if (rawMount['mode'] !== undefined) {
      if (rawMount['mode'] !== 'ro' && rawMount['mode'] !== 'rw') {
        throw new TaskpackError(errorCode, 'command.v1 mount mode must be "ro" or "rw"', `${mPath}/mode`);
      }
      mountMode = rawMount['mode'];
    }
    parsedMounts.push(Object.freeze({ source, target, mode: mountMode }));
  }
  return Object.freeze(parsedMounts);
}

function extractDeclaredCommandMounts(check: TaskpackV2CheckDeclaration, checkIdx: number): readonly ResolvedCommandMount[] {
  if (check.implementation !== 'command.v1') return [];
  const raw = check.parameters?.['mounts'];
  if (raw === undefined) return [];
  return normalizeCommandMountList(raw, `/spec/verification/localChecks/${checkIdx}/parameters/mounts`);
}

function pickPrivilegedAuthorityDiagPath(
  execution: TaskpackExecutionDeclaration | undefined,
  hasExecPrivCap: boolean,
  perCheckMountReadOnlyGitIdx: number,
  perCheckLoopbackNetIdx: number,
  perCheckMountsIdx: number,
): string {
  if (execution?.mode === 'privileged') return '/spec/execution/mode';
  if (!hasExecPrivCap) {
    if (perCheckMountReadOnlyGitIdx !== -1) {
      return `/spec/verification/localChecks/${perCheckMountReadOnlyGitIdx}/parameters/mountReadOnlyGit`;
    }
    if (perCheckLoopbackNetIdx !== -1) {
      return `/spec/verification/localChecks/${perCheckLoopbackNetIdx}/parameters/networkMode`;
    }
    if (perCheckMountsIdx !== -1) {
      return `/spec/verification/localChecks/${perCheckMountsIdx}/parameters/mounts`;
    }
  }
  return '/spec/execution/capabilities';
}

/**
 * Dual-key host authorization guard: fails closed unless operator-controlled host flags match
 * every privileged execution capability, host mount allowlist, or `.github/workflows/**` write unlock declared by the manifest.
 */
export function validateExecutionAuthority(
  execution: TaskpackExecutionDeclaration | undefined,
  hostPolicy: ExecutionHostPolicy = {},
  extra?: { readonly localChecks?: readonly TaskpackV2CheckDeclaration[] | undefined },
): void {
  const perCheckMountReadOnlyGitIdx = extra?.localChecks?.findIndex(
    check => check.implementation === 'command.v1' && check.parameters?.['mountReadOnlyGit'] === true,
  ) ?? -1;
  const perCheckLoopbackNetIdx = extra?.localChecks?.findIndex(
    check => check.implementation === 'command.v1' && check.parameters?.['networkMode'] === 'loopback-only',
  ) ?? -1;
  const parsedMountsByCheckIdx = new Map<number, readonly ResolvedCommandMount[]>();
  let perCheckMountsIdx = -1;
  if (extra?.localChecks !== undefined) {
    for (const [checkIdx, check] of extra.localChecks.entries()) {
      const parsed = extractDeclaredCommandMounts(check, checkIdx);
      if (parsed.length > 0) {
        if (perCheckMountsIdx === -1) perCheckMountsIdx = checkIdx;
        parsedMountsByCheckIdx.set(checkIdx, parsed);
      }
    }
  }
  if (
    execution === undefined
    && perCheckMountReadOnlyGitIdx === -1
    && perCheckLoopbackNetIdx === -1
    && perCheckMountsIdx === -1
  ) {
    return;
  }
  const caps = execution?.capabilities;
  const hasExecPrivCap = (
    caps?.allowHostEnv === true
    || caps?.allowHostPath === true
    || caps?.mountReadOnlyGit === true
    || caps?.allowCheckNetwork === true
    || caps?.allowAgentNetwork === true
    || caps?.allowUnisolatedWeb === true
  );
  const requiresPrivileged = (
    execution?.mode === 'privileged'
    || hasExecPrivCap
    || perCheckMountReadOnlyGitIdx !== -1
    || perCheckLoopbackNetIdx !== -1
    || perCheckMountsIdx !== -1
  );
  if (requiresPrivileged && hostPolicy.allowPrivileged !== true) {
    const diagPath = pickPrivilegedAuthorityDiagPath(
      execution,
      hasExecPrivCap,
      perCheckMountReadOnlyGitIdx,
      perCheckLoopbackNetIdx,
      perCheckMountsIdx,
    );
    throw new TaskpackError(
      'TASKPACK_HOST_BINDING_INVALID',
      'manifest requests privileged execution capabilities without operator host authorization (allowPrivileged)',
      diagPath,
    );
  }
  for (const [checkIdx, mounts] of parsedMountsByCheckIdx.entries()) {
    for (const [mountIdx, mount] of mounts.entries()) {
      if (!isHostMountAuthorized(mount.source, hostPolicy.allowedHostMounts)) {
        throw new TaskpackError(
          'TASKPACK_HOST_BINDING_INVALID',
          `command.v1 mount source "${mount.source}" is not authorized by operator hostPolicy.allowedHostMounts`,
          `/spec/verification/localChecks/${checkIdx}/parameters/mounts/${mountIdx}/source`,
        );
      }
    }
  }
  if (caps?.allowWorkflowWrites === true && hostPolicy.allowWorkflowWrites !== true) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      'manifest declares allowWorkflowWrites: true without operator host authorization (allowWorkflowWrites)',
      '/spec/execution/capabilities/allowWorkflowWrites',
    );
  }
  if (caps?.allowUnisolatedWeb === true && hostPolicy.allowUnisolatedWeb !== true) {
    throw new TaskpackError(
      'TASKPACK_HOST_BINDING_INVALID',
      'manifest declares allowUnisolatedWeb: true without operator host authorization (allowUnisolatedWeb)',
      '/spec/execution/capabilities/allowUnisolatedWeb',
    );
  }
}

/** Validate a full manifest's execution authority against `hostPolicy` (defaulting to `'local'` profile). */
export function validateManifestExecutionAuthority(
  manifest: TaskpackManifest | TaskpackV2Manifest,
  hostPolicy: ExecutionHostPolicy = {},
): void {
  resolvePolicyProfile(undefined, hostPolicy.policyProfile);
  validateExecutionAuthority(manifest.spec.execution, hostPolicy, {
    localChecks: manifest.spec.verification.localChecks,
  });
}

/** Enforce multi-tenant GitHub App authority: refuses all self-granted privileged capabilities and absolute host toolchains. */
export function assertMultiTenantManifestAuthority(manifest: TaskpackManifest | TaskpackV2Manifest): void {
  validateExecutionAuthority(manifest.spec.execution, MULTI_TENANT_HOST_POLICY, {
    localChecks: manifest.spec.verification.localChecks,
  });
  for (const [checkIdx, check] of manifest.spec.verification.localChecks.entries()) {
    if (check.implementation !== 'command.v1') continue;
    const rawToolchains = check.parameters?.['toolchainPaths'];
    if (Array.isArray(rawToolchains)) {
      for (const [tIdx, entry] of rawToolchains.entries()) {
        if (typeof entry === 'string' && entry.startsWith('/')) {
          throw new TaskpackError(
            'TASKPACK_HOST_BINDING_INVALID',
            `multi-tenant control plane refuses absolute host toolchainPaths entry "${entry}"`,
            `/spec/verification/localChecks/${checkIdx}/parameters/toolchainPaths/${tIdx}`,
          );
        }
      }
    }
  }
}

export type GitHubTriggerEvent =
  | string
  | {
    readonly eventName: string;
    readonly commentCommand?: TaskpackCommentCommand | string | undefined;
    readonly payload?: unknown | undefined;
    readonly repositoryFullName?: string | undefined;
    readonly changedFiles?: readonly string[] | undefined;
    readonly changedFilesCount?: number | undefined;
  };

/** True when at least one GitHub event, comment command, or declarative event matcher is declared on `spec.triggers`. */
export function hasAnyDeclaredGitHubTrigger(triggers: TaskpackTriggersDeclaration): boolean {
  return triggers.schedule
    || triggers.workflowDispatch
    || triggers.releasePublished
    || triggers.commentCommands.length > 0
    || (triggers.events !== undefined && triggers.events.length > 0);
}

function isSameRepositoryRecord(
  candidateRepo: unknown,
  expectedRepoFullName: string | undefined,
  baseRepo: unknown,
): boolean {
  if (expectedRepoFullName === undefined || !REPOSITORY_FULL_NAME_PATTERN.test(expectedRepoFullName)) {
    return false;
  }
  if (!isPlainObjectRecord(candidateRepo)) return false;
  const fullName = candidateRepo['full_name'];
  if (typeof fullName !== 'string' || fullName.trim().length === 0) return false;
  if (fullName.trim().toLowerCase() !== expectedRepoFullName.trim().toLowerCase()) return false;
  if (candidateRepo['fork'] === true) {
    const sameForkRepo = isPlainObjectRecord(baseRepo)
      && baseRepo['fork'] === true
      && typeof candidateRepo['id'] === 'number'
      && candidateRepo['id'] === baseRepo['id'];
    if (!sameForkRepo) return false;
  }
  return true;
}

function resolvePayloadRepositoryFullName(
  payload: Record<string, Json>,
  explicitRepoFullName: string | undefined,
): { readonly ok: true; readonly repositoryFullName: string | undefined } | { readonly ok: false; readonly reason: string } {
  const payloadRepoObj = isPlainObjectRecord(payload['repository']) ? payload['repository'] : undefined;
  const payloadRepoFullName = typeof payloadRepoObj?.['full_name'] === 'string' && payloadRepoObj['full_name'].trim().length > 0
    ? payloadRepoObj['full_name'].trim()
    : undefined;
  const trimmedExplicit = explicitRepoFullName?.trim();
  const explicitRepo = trimmedExplicit !== undefined && trimmedExplicit.length > 0 ? trimmedExplicit : undefined;
  if (
    explicitRepo !== undefined
    && payloadRepoFullName !== undefined
    && explicitRepo.toLowerCase() !== payloadRepoFullName.toLowerCase()
  ) {
    return { ok: false, reason: 'repository_mismatch' };
  }
  return { ok: true, repositoryFullName: explicitRepo ?? payloadRepoFullName };
}

/**
 * Payload-aware evaluator for `spec.triggers` (both legacy flags and declarative `spec.triggers.events`).
 * Enforces fail-closed invariants:
 * - `pull_request.merged`: `action === 'closed'`, `pull_request.merged === true`, same-repo head, `<= 3000` changed files.
 * - `tag.pushed`: `deleted !== true`, `refs/tags/<tag>` prefix match.
 * - `workflow_run.completed`: `action === 'completed'`, exact `.github/workflows/<file>.yml|yaml` path, same-repo `head_repository`, allowed triggering `event` and `conclusion`.
 */
export function matchTaskpackTriggerEvent(
  triggers: TaskpackTriggersDeclaration,
  eventContext: TaskpackTriggerEventContext,
): TaskpackTriggerMatchResult {
  const { eventName, payload, changedFiles, changedFilesCount, commentCommand } = eventContext;
  switch (eventName) {
    case 'schedule':
      return triggers.schedule === true
        ? Object.freeze({ matched: true, reason: 'matched' })
        : Object.freeze({ matched: false, reason: 'trigger_not_declared' });
    case 'workflow_dispatch':
      return triggers.workflowDispatch === true
        ? Object.freeze({ matched: true, reason: 'matched' })
        : Object.freeze({ matched: false, reason: 'trigger_not_declared' });
    case 'release': {
      if (triggers.releasePublished !== true) {
        return Object.freeze({ matched: false, reason: 'trigger_not_declared' });
      }
      if (payload !== undefined) {
        if (!isPlainObjectRecord(payload)) {
          return Object.freeze({ matched: false, reason: 'invalid_payload' });
        }
        if (payload['action'] !== 'published') {
          return Object.freeze({ matched: false, reason: 'release_not_published' });
        }
      }
      return Object.freeze({ matched: true, reason: 'matched' });
    }
    case 'issue_comment':
    case 'pull_request_review':
    case 'pull_request_review_comment': {
      const ok = commentCommand !== undefined
        ? (triggers.commentCommands as readonly string[]).includes(commentCommand)
        : triggers.commentCommands.length > 0;
      return ok
        ? Object.freeze({ matched: true, reason: 'matched' })
        : Object.freeze({ matched: false, reason: 'trigger_not_declared' });
    }
    case 'pull_request':
    case 'pull_request.merged': {
      const matchers = (triggers.events ?? []).filter(
        (m): m is PullRequestMergedTriggerMatcher => m.on === 'pull_request.merged',
      );
      if (matchers.length === 0) {
        return Object.freeze({ matched: false, reason: 'trigger_not_declared' });
      }
      if (!isPlainObjectRecord(payload)) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      if (payload['action'] !== undefined && payload['action'] !== 'closed') {
        return Object.freeze({ matched: false, reason: 'pull_request_not_closed' });
      }
      const pr = payload['pull_request'];
      if (!isPlainObjectRecord(pr)) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      if (pr['merged'] !== true) {
        return Object.freeze({ matched: false, reason: 'pull_request_not_merged' });
      }
      const repoResolution = resolvePayloadRepositoryFullName(payload, eventContext.repositoryFullName);
      if (!repoResolution.ok) {
        return Object.freeze({ matched: false, reason: repoResolution.reason });
      }
      const head = isPlainObjectRecord(pr['head']) ? pr['head'] : undefined;
      const base = isPlainObjectRecord(pr['base']) ? pr['base'] : undefined;
      const baseRepo = base !== undefined && isPlainObjectRecord(base['repo'])
        ? base['repo']
        : (isPlainObjectRecord(payload['repository']) ? payload['repository'] : undefined);
      if (head === undefined || !isSameRepositoryRecord(head['repo'], repoResolution.repositoryFullName, baseRepo)) {
        return Object.freeze({ matched: false, reason: 'cross_fork_pull_request' });
      }

      const payloadChangedFilesCount = pr['changed_files'];
      if (payloadChangedFilesCount !== undefined) {
        if (
          typeof payloadChangedFilesCount !== 'number'
          || !Number.isSafeInteger(payloadChangedFilesCount)
          || payloadChangedFilesCount < 0
          || payloadChangedFilesCount > MAX_PULL_REQUEST_CHANGED_FILES
        ) {
          return Object.freeze({ matched: false, reason: 'pull_request_changed_files_exceeded' });
        }
      }
      if (changedFilesCount !== undefined) {
        if (
          !Number.isSafeInteger(changedFilesCount)
          || changedFilesCount < 0
          || changedFilesCount > MAX_PULL_REQUEST_CHANGED_FILES
        ) {
          return Object.freeze({ matched: false, reason: 'pull_request_changed_files_exceeded' });
        }
      }
      if (changedFiles !== undefined && changedFiles.length > MAX_PULL_REQUEST_CHANGED_FILES) {
        return Object.freeze({ matched: false, reason: 'pull_request_changed_files_exceeded' });
      }

      const baseRef = typeof base?.['ref'] === 'string' ? base['ref'] : undefined;
      const headRef = typeof head['ref'] === 'string' ? head['ref'] : undefined;
      const title = typeof pr['title'] === 'string' ? pr['title'] : undefined;
      const prLabels = Array.isArray(pr['labels'])
        ? pr['labels']
          .filter(isPlainObjectRecord)
          .map(l => l['name'])
          .filter((n): n is string => typeof n === 'string' && n.length > 0)
        : [];
      let normalizedChangedFiles: readonly string[] | undefined;
      if (changedFiles !== undefined) {
        const list: string[] = [];
        for (const rawFile of changedFiles) {
          const norm = tryNormalizeRelativePath(rawFile);
          if (norm === undefined) {
            return Object.freeze({ matched: false, reason: 'invalid_changed_file_path' });
          }
          list.push(norm);
        }
        normalizedChangedFiles = list;
      }

      for (const matcher of matchers) {
        const where = matcher.where;
        if (where === undefined) {
          return Object.freeze({ matched: true, reason: 'matched', matcher });
        }
        if (where.baseBranches !== undefined) {
          if (baseRef === undefined || !where.baseBranches.includes(baseRef)) continue;
        }
        if (where.headBranchPrefixes !== undefined) {
          if (headRef === undefined || !where.headBranchPrefixes.some(p => headRef.startsWith(p))) continue;
        }
        if (where.titlePrefixes !== undefined) {
          if (title === undefined || !where.titlePrefixes.some(p => title.startsWith(p))) continue;
        }
        if (where.labels !== undefined) {
          if (!where.labels.some(label => prLabels.includes(label))) continue;
        }
        if (where.paths !== undefined) {
          if (normalizedChangedFiles === undefined || normalizedChangedFiles.length === 0) continue;
          if (changedFilesCount !== undefined && changedFilesCount > normalizedChangedFiles.length) {
            return Object.freeze({ matched: false, reason: 'pull_request_changed_files_incomplete' });
          }
          if (typeof payloadChangedFilesCount === 'number' && payloadChangedFilesCount > normalizedChangedFiles.length) {
            return Object.freeze({ matched: false, reason: 'pull_request_changed_files_incomplete' });
          }
          const anyPathMatch = normalizedChangedFiles.some(file => (
            where.paths!.some(pattern => {
              const res = matchesScopePattern(pattern, file);
              return res.ok && res.value === true;
            })
          ));
          if (!anyPathMatch) continue;
        }
        return Object.freeze({ matched: true, reason: 'matched', matcher });
      }
      return Object.freeze({ matched: false, reason: 'trigger_filter_mismatch' });
    }
    case 'push':
    case 'tag.pushed': {
      const matchers = (triggers.events ?? []).filter(
        (m): m is TagPushedTriggerMatcher => m.on === 'tag.pushed',
      );
      if (matchers.length === 0) {
        return Object.freeze({ matched: false, reason: 'trigger_not_declared' });
      }
      if (!isPlainObjectRecord(payload)) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      if (payload['deleted'] === true) {
        return Object.freeze({ matched: false, reason: 'tag_deleted_ignored' });
      }
      const ref = payload['ref'];
      if (typeof ref !== 'string' || !ref.startsWith('refs/tags/') || /[\0\r\n]/.test(ref)) {
        return Object.freeze({ matched: false, reason: 'not_a_tag_ref' });
      }
      const tagName = ref.slice('refs/tags/'.length);
      if (tagName.length === 0) {
        return Object.freeze({ matched: false, reason: 'not_a_tag_ref' });
      }
      for (const matcher of matchers) {
        if (matcher.where.tagPrefixes.some(prefix => tagName.startsWith(prefix))) {
          return Object.freeze({ matched: true, reason: 'matched', matcher });
        }
      }
      return Object.freeze({ matched: false, reason: 'trigger_filter_mismatch' });
    }
    case 'workflow_run':
    case 'workflow_run.completed': {
      const matchers = (triggers.events ?? []).filter(
        (m): m is WorkflowRunCompletedTriggerMatcher => m.on === 'workflow_run.completed',
      );
      if (matchers.length === 0) {
        return Object.freeze({ matched: false, reason: 'trigger_not_declared' });
      }
      if (!isPlainObjectRecord(payload)) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      if (payload['action'] !== 'completed') {
        return Object.freeze({ matched: false, reason: 'workflow_run_not_completed' });
      }
      const wr = payload['workflow_run'];
      if (!isPlainObjectRecord(wr)) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      const workflowObj = isPlainObjectRecord(payload['workflow']) ? payload['workflow'] : undefined;
      const wfObjPath = typeof workflowObj?.['path'] === 'string' ? workflowObj['path'].trim() : undefined;
      const wrPath = typeof wr['path'] === 'string' ? wr['path'].trim() : undefined;
      if (wfObjPath !== undefined && wrPath !== undefined && wfObjPath !== wrPath) {
        return Object.freeze({ matched: false, reason: 'workflow_path_mismatch' });
      }
      const workflowPath = wfObjPath ?? wrPath;
      if (workflowPath === undefined || !WORKFLOW_FILE_PATH_PATTERN.test(workflowPath)) {
        return Object.freeze({ matched: false, reason: 'workflow_path_invalid' });
      }
      const repoResolution = resolvePayloadRepositoryFullName(payload, eventContext.repositoryFullName);
      if (!repoResolution.ok) {
        return Object.freeze({ matched: false, reason: repoResolution.reason });
      }
      const baseRepo = isPlainObjectRecord(payload['repository']) ? payload['repository'] : undefined;
      if (!isSameRepositoryRecord(wr['head_repository'], repoResolution.repositoryFullName, baseRepo)) {
        return Object.freeze({ matched: false, reason: 'cross_fork_workflow_run' });
      }
      const wrEvent = typeof wr['event'] === 'string' ? wr['event'] : undefined;
      const wrConclusion = typeof wr['conclusion'] === 'string' ? wr['conclusion'] : undefined;
      const wrHeadBranch = typeof wr['head_branch'] === 'string' ? wr['head_branch'] : undefined;
      if (wrEvent === undefined || wrConclusion === undefined) {
        return Object.freeze({ matched: false, reason: 'invalid_payload' });
      }
      for (const matcher of matchers) {
        if (!matcher.where.workflowPaths.includes(workflowPath)) continue;
        const allowedEvents = matcher.where.events ?? DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS;
        if (!allowedEvents.includes(wrEvent)) continue;
        const allowedConclusions = matcher.where.conclusions ?? DEFAULT_WORKFLOW_RUN_TRIGGER_CONCLUSIONS;
        if (!(allowedConclusions as readonly string[]).includes(wrConclusion)) continue;
        if (matcher.where.branches !== undefined) {
          if (wrHeadBranch === undefined || !matcher.where.branches.includes(wrHeadBranch)) continue;
        }
        if (matcher.where.headBranchPrefixes !== undefined) {
          if (wrHeadBranch === undefined || !matcher.where.headBranchPrefixes.some(p => wrHeadBranch.startsWith(p))) continue;
        }
        return Object.freeze({ matched: true, reason: 'matched', matcher });
      }
      return Object.freeze({ matched: false, reason: 'trigger_filter_mismatch' });
    }
    default:
      return Object.freeze({ matched: false, reason: 'unsupported_event' });
  }
}

/**
 * Check whether an incoming GitHub event (and optional comment command or full payload) is explicitly declared
 * by the manifest's `spec.triggers`. Fails closed (`false`) for undeclared, mismatched, or unknown events.
 */
export function isGitHubTriggerDeclared(
  triggers: TaskpackTriggersDeclaration,
  event: GitHubTriggerEvent,
  payload?: unknown,
  changedFiles?: readonly string[],
): boolean {
  const eventName = typeof event === 'string' ? event : event.eventName;
  const commentCommand = typeof event === 'string' ? undefined : event.commentCommand;
  const effectivePayload = payload !== undefined ? payload : (typeof event === 'string' ? undefined : event.payload);
  const effectiveChangedFiles = changedFiles !== undefined ? changedFiles : (typeof event === 'string' ? undefined : event.changedFiles);
  const effectiveChangedFilesCount = typeof event === 'string' ? undefined : event.changedFilesCount;
  const effectiveRepo = typeof event === 'string' ? undefined : event.repositoryFullName;

  switch (eventName) {
    case 'schedule':
      return triggers.schedule === true;
    case 'workflow_dispatch':
      return triggers.workflowDispatch === true;
    case 'release':
      if (effectivePayload !== undefined) {
        return matchTaskpackTriggerEvent(triggers, { eventName, payload: effectivePayload }).matched;
      }
      return triggers.releasePublished === true;
    case 'issue_comment':
    case 'pull_request_review':
    case 'pull_request_review_comment':
      if (commentCommand !== undefined) {
        return (triggers.commentCommands as readonly string[]).includes(commentCommand);
      }
      return triggers.commentCommands.length > 0;
    case 'pull_request':
    case 'pull_request.merged':
      if (effectivePayload === undefined) {
        return (triggers.events ?? []).some(m => m.on === 'pull_request.merged');
      }
      return matchTaskpackTriggerEvent(triggers, {
        eventName,
        payload: effectivePayload,
        repositoryFullName: effectiveRepo,
        changedFiles: effectiveChangedFiles,
        changedFilesCount: effectiveChangedFilesCount,
      }).matched;
    case 'push':
    case 'tag.pushed':
      if (effectivePayload === undefined) {
        return (triggers.events ?? []).some(m => m.on === 'tag.pushed');
      }
      return matchTaskpackTriggerEvent(triggers, {
        eventName,
        payload: effectivePayload,
        repositoryFullName: effectiveRepo,
      }).matched;
    case 'workflow_run':
    case 'workflow_run.completed':
      if (effectivePayload === undefined) {
        return (triggers.events ?? []).some(m => m.on === 'workflow_run.completed');
      }
      return matchTaskpackTriggerEvent(triggers, {
        eventName,
        payload: effectivePayload,
        repositoryFullName: effectiveRepo,
      }).matched;
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Post-parse spec.vars validation & single-pass AST interpolation
// ---------------------------------------------------------------------------

function isPlainObjectRecord(value: unknown): value is Record<string, Json> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertNoInterpolationTemplate(node: unknown, astPath: string, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  if (typeof node === 'string') {
    if (node.includes('${')) {
      throw new TaskpackError(
        'TASKPACK_UNTRUSTED_INTERPOLATION',
        `interpolation expression is not permitted at "${astPath}"`,
        astPath || '/',
      );
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const [idx, item] of node.entries()) {
      assertNoInterpolationTemplate(item, `${astPath}/${idx}`, depth + 1);
    }
    return;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (key.includes('${')) {
        throw new TaskpackError(
          'TASKPACK_UNTRUSTED_INTERPOLATION',
          `interpolation expression is not permitted in object key "${key}"`,
          `${astPath}/${key}`,
        );
      }
      assertNoInterpolationTemplate(val, `${astPath}/${key}`, depth + 1);
    }
  }
}

function validateSpecVarsRecord(raw: unknown, path: string): Readonly<Record<string, string>> {
  assertNoInterpolationTemplate(raw, path);
  if (!isPlainObjectRecord(raw)) {
    manifestInvalid('spec.vars must be a plain object mapping variable names to strings', path);
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_SPEC_VARS) {
    manifestInvalid(`spec.vars exceeds ${MAX_SPEC_VARS} entries`, path);
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, val] of entries) {
    const entryPath = `${path}/${key}`;
    if (FORBIDDEN_KEYS.has(key) || !COMMAND_ENV_NAME_PATTERN.test(key)) {
      manifestInvalid(`spec.vars key "${key}" must match ^[A-Z][A-Z0-9_]{0,63}$`, entryPath);
    }
    if (isReservedCommandEnvName(key) || FORBIDDEN_LITERAL_COMMAND_ENV_NAMES.has(key) || SECRET_VAR_KEY_PATTERN.test(key)) {
      manifestInvalid(`spec.vars key "${key}" must not declare reserved or secret-like variable names`, entryPath);
    }
    if (typeof val !== 'string' || val.length > MAX_SPEC_VAR_VALUE_LENGTH || /[\0\r\n]/.test(val)) {
      manifestInvalid(`spec.vars value for "${key}" must be a string of at most ${MAX_SPEC_VAR_VALUE_LENGTH} characters without control characters`, entryPath);
    }
    if (SECRET_VAR_VALUE_PATTERN.test(val)) {
      manifestInvalid(`spec.vars value for "${key}" appears to contain a secret credential`, entryPath);
    }
    out[key] = val;
  }
  return Object.freeze(out);
}

const PERMITTED_INTERPOLATION_EXACT_PATHS = new Set<string>([
  '/spec/publication/titleTemplate',
  '/spec/publication/bodyTemplate',
  '/spec/goal/candidate',
  '/spec/goal/noChange',
]);

function isPermittedInterpolationPath(astPath: string): boolean {
  if (PERMITTED_INTERPOLATION_EXACT_PATHS.has(astPath)) return true;
  if (/^\/spec\/roles\/\d+\/prompt$/.test(astPath)) return true;
  if (/^\/spec\/preflight\/env\/\d+$/.test(astPath)) return true;
  if (/^\/spec\/verification\/localChecks\/\d+\/parameters\/(?:args\/\d+|env\/[^/]+|startMarker|endMarker|allowedPointers\/\d+)$/.test(astPath)) {
    return true;
  }
  return false;
}

function validateAndInterpolateString(
  text: string,
  vars: Readonly<Record<string, string>>,
  astPath: string,
  interpolate: boolean,
): string {
  if (!text.includes('${')) return text;
  if (!isPermittedInterpolationPath(astPath)) {
    throw new TaskpackError(
      'TASKPACK_UNTRUSTED_INTERPOLATION',
      `interpolation expression is not permitted at "${astPath}"`,
      astPath || '/',
    );
  }
  let cursor = 0;
  let result = '';
  while (cursor < text.length) {
    const start = text.indexOf('${', cursor);
    if (start === -1) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, start);
    const end = text.indexOf('}', start + 2);
    if (end === -1) {
      throw new TaskpackError(
        'TASKPACK_UNTRUSTED_INTERPOLATION',
        `unterminated \${...} interpolation expression at "${astPath}"`,
        astPath || '/',
      );
    }
    const varName = text.slice(start + 2, end);
    if (!COMMAND_ENV_NAME_PATTERN.test(varName) || !Object.hasOwn(vars, varName)) {
      throw new TaskpackError(
        'TASKPACK_UNTRUSTED_INTERPOLATION',
        `undeclared interpolation variable "\${${varName}}" at "${astPath}"`,
        astPath || '/',
      );
    }
    result += vars[varName]!;
    cursor = end + 1;
  }
  if (result.includes('${')) {
    throw new TaskpackError(
      'TASKPACK_UNTRUSTED_INTERPOLATION',
      `interpolated value at "${astPath}" must not synthesize a "\${...}" expression`,
      astPath || '/',
    );
  }
  if (result.length > MAX_STRING) {
    manifestInvalid(`interpolated value at "${astPath}" exceeds ${MAX_STRING} characters`, astPath || '/');
  }
  return interpolate ? result : text;
}

function walkAstForInterpolation(
  node: Json,
  vars: Readonly<Record<string, string>>,
  astPath: string,
  interpolate: boolean,
  skipValidatedSpecVars = false,
  depth = 0,
): Json {
  if (depth > MAX_DEPTH) {
    manifestInvalid('manifest exceeds maximum nesting depth during AST validation', astPath || '/');
  }
  if (typeof node === 'string') {
    return validateAndInterpolateString(node, vars, astPath, interpolate);
  }
  if (Array.isArray(node)) {
    if (!interpolate) {
      for (const [idx, item] of node.entries()) {
        walkAstForInterpolation(item, vars, `${astPath}/${idx}`, false, skipValidatedSpecVars, depth + 1);
      }
      return node;
    }
    return node.map((item, idx) => walkAstForInterpolation(item, vars, `${astPath}/${idx}`, true, skipValidatedSpecVars, depth + 1));
  }
  if (node !== null && typeof node === 'object') {
    const proto: unknown = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) {
      manifestInvalid('expected an object', astPath || '/');
    }
    const record = node as Record<string, Json>;
    const out: Record<string, Json> | null = interpolate ? (Object.create(null) as Record<string, Json>) : null;
    for (const [key, val] of Object.entries(record)) {
      if (key.includes('${')) {
        throw new TaskpackError(
          'TASKPACK_UNTRUSTED_INTERPOLATION',
          `interpolation expression is not permitted in object key "${key}"`,
          `${astPath}/${key}`,
        );
      }
      const childPath = `${astPath}/${key}`;
      if (skipValidatedSpecVars && childPath === '/spec/vars') {
        if (out !== null) out[key] = val;
        continue;
      }
      const visited = walkAstForInterpolation(val, vars, childPath, interpolate, skipValidatedSpecVars, depth + 1);
      if (out !== null) out[key] = visited;
    }
    return out ?? node;
  }
  return node;
}

/**
 * Parse manifest bytes in the named format and perform post-parse AST interpolation validation.
 * Oversized or non-UTF-8 input is refused before parsing; undeclared or disallowed `${...}` expressions
 * fail closed with `TASKPACK_UNTRUSTED_INTERPOLATION`.
 */
export function parseTaskpackDocument(bytes: Uint8Array, format: 'json' | 'yaml'): Json {
  if (bytes.byteLength > TASKPACK_MANIFEST_BYTES) {
    throw new TaskpackError('TASKPACK_MANIFEST_INVALID', `manifest exceeds ${TASKPACK_MANIFEST_BYTES} bytes`, '/');
  }
  const source = decodeText(bytes);
  const parsed = format === 'json' ? parseJsonSubset(source) : parseYamlDocument(source);
  const emptyVars: Readonly<Record<string, string>> = Object.freeze(Object.create(null) as Record<string, string>);
  let vars: Readonly<Record<string, string>> = emptyVars;
  let validatedSpecVars = false;
  if (isPlainObjectRecord(parsed) && parsed['kind'] === 'Taskpack' && isPlainObjectRecord(parsed['spec'])) {
    const rawVars = parsed['spec']['vars'];
    if (rawVars !== undefined) {
      vars = validateSpecVarsRecord(rawVars, '/spec/vars');
      validatedSpecVars = true;
    }
  }
  walkAstForInterpolation(parsed, vars, '', false, validatedSpecVars);
  return parsed;
}

// ---------------------------------------------------------------------------
// Path guards and scope helpers
// ---------------------------------------------------------------------------

/** Validate a manifest-declared relative path: strict `@loopwright/core` segment grammar, no traversal, no absolutes. */
export function normalizeRelativePath(input: unknown, path: string): string {
  // Cap at 1021 characters so appending `/**` during scope compilation never exceeds LIMITS.path (1024).
  if (typeof input !== 'string' || input.length === 0 || input.length > 1021) {
    manifestInvalid('path must be a non-empty string of at most 1021 characters', path);
  }
  if (input.includes('\0') || input.includes('\\') || input.includes(':')) manifestInvalid('path contains forbidden characters', path);
  if (input.startsWith('/')) manifestInvalid('path must be relative', path);
  const segments = input.split('/');
  if (segments.length > 64) manifestInvalid('path exceeds 64 segments', path);
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.endsWith('.')) {
      manifestInvalid(`path segment "${segment}" is not allowed`, path);
    }
    if (!PATH_SEGMENT_PATTERN.test(segment)) {
      manifestInvalid(`path segment "${segment}" contains invalid characters`, path);
    }
    if (RESERVED_DEVICE_NAME_PATTERN.test(segment)) {
      manifestInvalid(`path segment "${segment}" is a reserved device name`, path);
    }
  }
  return input;
}

export function tryNormalizeRelativePath(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length === 0 || input.length > 1021) return undefined;
  if (input.includes('\0') || input.includes('\\') || input.includes(':') || input.startsWith('/')) return undefined;
  const segments = input.split('/');
  if (segments.length > 64) return undefined;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || segment.endsWith('.')) return undefined;
    if (!PATH_SEGMENT_PATTERN.test(segment)) return undefined;
    if (RESERVED_DEVICE_NAME_PATTERN.test(segment)) return undefined;
  }
  return input;
}

function deriveControlRoot(relativeTaskpackPath: string | undefined): string {
  if (relativeTaskpackPath === undefined) return '.loopwright';
  const dir = posix.dirname(relativeTaskpackPath);
  return dir === '.' || dir === '' ? '.loopwright' : dir;
}

/** Resolve the control root and optional repository-relative manifest path for a validated manifest. */
export function resolveManifestControlRoot(
  manifest: TaskpackManifest,
  taskpackPath?: string,
): { readonly controlRoot: string; readonly manifestPath?: string } {
  const normalized = taskpackPath === undefined
    ? undefined
    : normalizeRelativePath(posix.normalize(taskpackPath.replace(/\\/g, '/')), '/');
  if (normalized !== undefined) {
    const expectedControlRoot = deriveControlRoot(normalized);
    if (
      (manifest.controlRoot !== undefined && manifest.controlRoot !== expectedControlRoot) ||
      (manifest.manifestPath !== undefined && manifest.manifestPath !== normalized)
    ) {
      throw new TaskpackError(
        'TASKPACK_HOST_BINDING_INVALID',
        'bindings.taskpackPath conflicts with manifest controlRoot or manifestPath',
        '/taskpackPath',
      );
    }
  }
  if (manifest.controlRoot !== undefined) {
    return {
      controlRoot: manifest.controlRoot,
      ...(manifest.manifestPath !== undefined
        ? { manifestPath: manifest.manifestPath }
        : normalized !== undefined
          ? { manifestPath: normalized }
          : {}),
    };
  }
  if (normalized !== undefined) {
    return { controlRoot: deriveControlRoot(normalized), manifestPath: normalized };
  }
  return { controlRoot: '.loopwright' };
}

/** Validate a Taskpack 2.0 scope pattern (exact path, explicit `dir/**`, or single-segment `*`/`?` glob) via `@loopwright/core`. */
export function normalizeScopePattern(input: unknown, path: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > LIMITS.path) {
    manifestInvalid(`scope pattern must be a non-empty string of at most ${LIMITS.path} characters`, path);
  }
  if (input === '**') {
    manifestInvalid('unbounded "**" scope pattern is not allowed in manifest scope declarations', path);
  }
  const validated = validateScopePattern(input);
  if (!validated.ok) {
    manifestInvalid(`invalid scope pattern "${input}": ${validated.errors[0]?.code ?? 'PATTERN_UNSUPPORTED'}`, path);
  }
  return validated.value;
}

/** True when `candidate` equals `root` or lives underneath it. */
export function pathCoveredBy(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
}

export function pathCoveredByCaseInsensitive(candidate: string, root: string): boolean {
  return pathCoveredBy(candidate.normalize('NFC').toLowerCase(), root.normalize('NFC').toLowerCase());
}

/** Exact polynomial-time check for whether two single-segment `*`/`?` patterns share any matching non-empty segment. */
function segmentsMayIntersect(a: string, b: string): boolean {
  const m = a.length;
  const n = b.length;
  const memo = new Int8Array((m + 1) * (n + 1));
  const solve = (i: number, j: number): boolean => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;
    let res = false;
    if (i === m && j === n) {
      res = true;
    } else if (i < m && a[i] === '*') {
      res = solve(i + 1, j) || (j < n && solve(i, j + 1));
    } else if (j < n && b[j] === '*') {
      res = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n && (a[i] === '?' || b[j] === '?' || a[i] === b[j])) {
      res = solve(i + 1, j + 1);
    }
    memo[idx] = res ? 1 : -1;
    return res;
  };
  return solve(0, 0);
}

function splitScopePattern(pattern: string, caseInsensitive: boolean): { segments: readonly string[]; recursive: boolean } {
  const norm = caseInsensitive ? pattern.normalize('NFC').toLowerCase() : pattern;
  if (norm === '**') return { segments: [], recursive: true };
  const recursive = norm.endsWith('/**');
  const body = recursive ? norm.slice(0, -3) : norm;
  return { segments: body.split('/'), recursive };
}

/** True when two scope patterns could match at least one common repository path. */
function scopePatternsMayIntersect(patternA: string, patternB: string, caseInsensitive = false): boolean {
  const a = splitScopePattern(patternA, caseInsensitive);
  const b = splitScopePattern(patternB, caseInsensitive);
  const maxLen = Math.max(a.segments.length, b.segments.length);
  for (let k = 0; k < maxLen; k++) {
    if (k >= a.segments.length) return a.recursive;
    if (k >= b.segments.length) return b.recursive;
    if (!segmentsMayIntersect(a.segments[k]!, b.segments[k]!)) return false;
  }
  return true;
}

/** Exact polynomial-time check for whether every segment matched by `a` is also matched by `b`. */
function segmentSubsetOf(a: string, b: string): boolean {
  const m = a.length;
  const n = b.length;
  const memo = new Int8Array((m + 1) * (n + 1));
  const solve = (i: number, j: number): boolean => {
    const idx = i * (n + 1) + j;
    if (memo[idx] !== 0) return memo[idx] === 1;
    let res = false;
    if (i === m && j === n) {
      res = true;
    } else if (j < n && b[j] === '*') {
      res = solve(i, j + 1) || (i < m && solve(i + 1, j));
    } else if (i < m && j < n && a[i] !== '*' && (b[j] === '?' || a[i] === b[j])) {
      res = solve(i + 1, j + 1);
    }
    memo[idx] = res ? 1 : -1;
    return res;
  };
  return solve(0, 0);
}

/** True when every repository path matched by `sub` is also matched by `sup`. */
function scopePatternSubsetOf(sub: string, sup: string, caseInsensitive = false): boolean {
  const a = splitScopePattern(sub, caseInsensitive);
  const b = splitScopePattern(sup, caseInsensitive);
  if (b.recursive) {
    if (a.segments.length < b.segments.length) return false;
    for (let k = 0; k < b.segments.length; k++) {
      if (!segmentSubsetOf(a.segments[k]!, b.segments[k]!)) return false;
    }
    return true;
  }
  if (a.recursive || a.segments.length !== b.segments.length) return false;
  for (let k = 0; k < b.segments.length; k++) {
    if (!segmentSubsetOf(a.segments[k]!, b.segments[k]!)) return false;
  }
  return true;
}

function asProtectedSubtreePattern(protectedEntry: string): string {
  if (protectedEntry === '**' || protectedEntry.endsWith('/**')) return protectedEntry;
  return `${protectedEntry}/**`;
}

/** True when a scope pattern targets exclusively `.github/workflows` or paths inside it. */
function isWorkflowSubpathPattern(pattern: string): boolean {
  const base = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern;
  return base === '.github/workflows' || base.startsWith('.github/workflows/');
}

function isWorkflowSubpathCaseInsensitive(pattern: string): boolean {
  const norm = pattern.normalize('NFC').toLowerCase();
  const base = norm.endsWith('/**') ? norm.slice(0, -3) : norm;
  return base === '.github/workflows' || base.startsWith('.github/workflows/');
}

function writableEntryOverlapsProtected(
  writablePattern: string,
  protectedEntry: string,
  allowWorkflowWrites: boolean,
  isBuiltInProtected: boolean,
): boolean {
  if (
    allowWorkflowWrites
    && isBuiltInProtected
    && (protectedEntry === '.github' || protectedEntry === '.github/**')
    && isWorkflowSubpathPattern(writablePattern)
  ) {
    return false;
  }
  const protectedSubtree = asProtectedSubtreePattern(protectedEntry);
  return scopePatternsMayIntersect(writablePattern, protectedSubtree, false)
    || scopePatternsMayIntersect(writablePattern, protectedSubtree, true);
}

function writableScopeCoversPath(
  writableEntry: string,
  candidatePath: string,
  legacyPrefixFallback: boolean,
): boolean {
  const matched = matchesScopePattern(writableEntry, candidatePath);
  if (matched.ok && matched.value) return true;
  if (legacyPrefixFallback && !writableEntry.includes('*') && !writableEntry.includes('?')) {
    return pathCoveredBy(candidatePath, writableEntry);
  }
  return false;
}

/** Extract the repository-relative path from a plain string or conditional resource entry. */
export function resolveTaskpackResourcePath(entry: TaskpackResourceEntry): string {
  return typeof entry === 'string' ? entry : entry.path;
}

/** Extract repository-relative paths from a list of plain string or conditional resource entries. */
export function extractTaskpackResourcePaths(
  entries: readonly TaskpackResourceEntry[] | undefined,
): readonly string[] {
  if (entries === undefined || entries.length === 0) return Object.freeze([]);
  return Object.freeze(entries.map(resolveTaskpackResourcePath));
}

/** Extract the optional `when` activation rule from a plain string or conditional resource entry. */
export function resolveTaskpackResourceWhen(
  entry: TaskpackResourceEntry,
): ResourceActivationRule | undefined {
  return typeof entry === 'string' ? undefined : entry.when;
}

/** Deterministic canonical key for comparing two optional `ResourceActivationRule` predicates. */
export function canonicalizeResourceActivationRule(
  when: ResourceActivationRule | undefined,
): string {
  if (when === undefined) return 'UNCONDITIONAL';
  const normalized: Record<string, readonly string[]> = {};
  if (when.changedPaths !== undefined) normalized['changedPaths'] = [...when.changedPaths].sort();
  if (when.extensions !== undefined) normalized['extensions'] = [...when.extensions].sort();
  if (when.phases !== undefined) normalized['phases'] = [...when.phases].sort();
  if (when.failedChecks !== undefined) normalized['failedChecks'] = [...when.failedChecks].sort();
  if (when.failureCodes !== undefined) normalized['failureCodes'] = [...when.failureCodes].sort();
  return JSON.stringify(normalized);
}

function resolveUntrustedResourceEntryPath(entry: unknown, diagPath: string): string {
  if (typeof entry === 'string') return normalizeRelativePath(entry, diagPath);
  if (isPlainObjectRecord(entry) && Object.hasOwn(entry, 'path')) {
    return normalizeRelativePath(entry['path'], `${diagPath}/path`);
  }
  manifestInvalid('resource entry must be a relative path string or { path, when } object', diagPath);
}

export interface EffectiveProtectedPathsOptions {
  readonly policyProfile?: PolicyProfile | undefined;
  readonly controlRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly digestsLockfile?: string | undefined;
  readonly instructions?: readonly TaskpackResourceEntry[] | undefined;
  readonly skills?: readonly TaskpackResourceEntry[] | undefined;
  readonly preflightScript?: string | undefined;
  readonly sliceScript?: string | undefined;
  readonly commandScripts?: readonly string[] | undefined;
  readonly toolchainPaths?: readonly string[] | undefined;
  readonly proposalPath?: string | undefined;
  readonly extraProtectedPaths?: readonly string[] | undefined;
  readonly controlRootSiblings?: readonly string[] | undefined;
  readonly priorityControlRootSiblings?: readonly string[] | undefined;
  readonly allowWorkflowWrites?: boolean | undefined;
  readonly githubSiblings?: readonly string[] | undefined;
}

function automationPathsFor(policyProfile: PolicyProfile, allowWorkflowWrites: boolean): readonly string[] {
  if (policyProfile === 'local') {
    return LOCAL_PROTECTED_AUTOMATION_PATHS;
  }
  if (!allowWorkflowWrites) return GITHUB_PROTECTED_AUTOMATION_PATHS;
  return GITHUB_PROTECTED_AUTOMATION_PATHS.filter(entry => entry !== '.github');
}

function commandScriptOutsideParentDir(script: string, controlRoot: string): string | undefined {
  const slash = script.lastIndexOf('/');
  if (slash <= 0) return undefined;
  const parent = script.slice(0, slash);
  if (pathCoveredBy(parent, controlRoot) || pathCoveredByCaseInsensitive(parent, controlRoot)) {
    return undefined;
  }
  return parent;
}

function explicitProtectedPathsWithoutControlRoot(
  manifestProtected: readonly string[],
  options: EffectiveProtectedPathsOptions,
): readonly string[] {
  const policyProfile = resolvePolicyProfile(options.policyProfile, undefined);
  const controlRoot = options.controlRoot ?? '.loopwright';
  const allowWorkflowWrites = policyProfile === 'github' && options.allowWorkflowWrites === true;
  const baseSet = new Set<string>([
    ...automationPathsFor(policyProfile, allowWorkflowWrites),
    `${controlRoot}/policies`,
    `${controlRoot}/checks`,
    `${controlRoot}/scripts`,
    `${controlRoot}/memory`,
    `${controlRoot}/taskpack.yaml`,
    `${controlRoot}/taskpack.yml`,
    `${controlRoot}/taskpack.json`,
    `${controlRoot}/digests.lock.json`,
  ]);
  if (options.manifestPath !== undefined) baseSet.add(options.manifestPath);
  if (options.digestsLockfile !== undefined) baseSet.add(options.digestsLockfile);
  if (options.extraProtectedPaths !== undefined) {
    for (const extra of options.extraProtectedPaths) baseSet.add(extra);
  }
  if (options.instructions !== undefined) {
    for (const instruction of options.instructions) baseSet.add(resolveTaskpackResourcePath(instruction));
  }
  if (options.skills !== undefined) {
    for (const skill of options.skills) baseSet.add(resolveTaskpackResourcePath(skill));
  }
  if (options.preflightScript !== undefined) baseSet.add(options.preflightScript);
  if (options.sliceScript !== undefined) baseSet.add(options.sliceScript);
  if (options.commandScripts !== undefined) {
    for (const script of options.commandScripts) {
      baseSet.add(script);
      const parentDir = commandScriptOutsideParentDir(script, controlRoot);
      if (parentDir !== undefined) baseSet.add(parentDir);
    }
  }
  if (options.toolchainPaths !== undefined) {
    for (const entry of options.toolchainPaths) {
      if (!entry.startsWith('/')) baseSet.add(entry);
    }
  }
  for (const entry of manifestProtected) baseSet.add(entry);
  if (options.priorityControlRootSiblings !== undefined) {
    for (const sibling of options.priorityControlRootSiblings) baseSet.add(sibling);
  }
  if (policyProfile === 'github' && allowWorkflowWrites && options.githubSiblings !== undefined) {
    for (const sibling of options.githubSiblings) {
      if (isWorkflowSubpathCaseInsensitive(sibling)) continue;
      if (baseSet.size >= 128) break;
      baseSet.add(sibling);
    }
  }
  if (options.controlRootSiblings !== undefined) {
    for (const sibling of options.controlRootSiblings) {
      if (baseSet.size >= 128) break;
      baseSet.add(sibling);
    }
  }
  return Object.freeze([...baseSet]);
}

/**
 * True when `proposalPath` is a valid `.yaml`/`.yml`/`.json` file strictly inside `controlRoot`
 * that does not overlap any built-in or manifest control-plane path.
 */
export function canCarveOutControlRootProposal(
  proposalPath: string | undefined,
  controlRoot: string,
  explicitProtectedPaths: readonly string[],
): boolean {
  if (proposalPath === undefined) return false;
  if (tryNormalizeRelativePath(proposalPath) !== proposalPath) return false;
  if (tryNormalizeRelativePath(controlRoot) !== controlRoot) return false;
  if (!/\.(?:yaml|yml|json)$/i.test(proposalPath)) return false;
  if (proposalPath === controlRoot || !pathCoveredBy(proposalPath, controlRoot)) return false;
  for (const protectedPath of [...explicitProtectedPaths, `${controlRoot}/observed`]) {
    const protectedSubtree = asProtectedSubtreePattern(protectedPath);
    if (
      scopePatternsMayIntersect(proposalPath, protectedSubtree, false)
      || scopePatternsMayIntersect(proposalPath, protectedSubtree, true)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * True when `proposalPath` inside `controlRoot` is eligible for carve-out AND `writable`
 * reaches `controlRoot` exclusively via the exact `proposalPath` file entry.
 */
export function isControlRootProposalWritableAllowed(
  proposalPath: string | undefined,
  writable: readonly string[],
  controlRoot: string,
  explicitProtectedPaths: readonly string[] = [],
): boolean {
  if (!canCarveOutControlRootProposal(proposalPath, controlRoot, explicitProtectedPaths)) return false;
  if (writable.length === 0 || !writable.includes(proposalPath!)) return false;
  const controlRootSubtree = `${controlRoot}/**`;
  for (const entry of writable) {
    if (!validateScopePattern(entry).ok) return false;
    if (entry === proposalPath) continue;
    if (scopePatternsMayIntersect(entry, controlRootSubtree, false) || scopePatternsMayIntersect(entry, controlRootSubtree, true)) {
      return false;
    }
  }
  return true;
}

/** The manifest-protected set merged with profile-scoped built-in paths and the active control root. */
export function effectiveProtectedPaths(
  manifestProtected: readonly string[],
  options: EffectiveProtectedPathsOptions = {},
): readonly string[] {
  const policyProfile = resolvePolicyProfile(options.policyProfile, undefined);
  const controlRoot = options.controlRoot ?? '.loopwright';
  const allowWorkflowWrites = policyProfile === 'github' && options.allowWorkflowWrites === true;
  const explicit = explicitProtectedPathsWithoutControlRoot(manifestProtected, options);
  if (canCarveOutControlRootProposal(options.proposalPath, controlRoot, explicit)) {
    return Object.freeze([...new Set([...explicit, `${controlRoot}/observed`])]);
  }
  const items: string[] = [
    ...automationPathsFor(policyProfile, allowWorkflowWrites),
    controlRoot,
    ...explicit,
  ];
  return Object.freeze([...new Set(items)]);
}

/** Resolve effective protected paths directly from a validated manifest (defaulting to `'local'` profile). */
export function resolveEffectiveProtectedPaths(
  manifest: TaskpackManifest | TaskpackV2Manifest,
  options: EffectiveProtectedPathsOptions = {},
): readonly string[] {
  const controlRoot = options.controlRoot ?? manifest.controlRoot ?? '.loopwright';
  const manifestPath = options.manifestPath ?? manifest.manifestPath;
  const instructions = extractTaskpackResourcePaths(options.instructions ?? [
    ...(manifest.spec.instructions ?? []),
    ...(manifest.spec.roles ?? []).flatMap(role => role.instructions ?? []),
  ]);
  const skills = extractTaskpackResourcePaths(options.skills ?? [
    ...(manifest.spec.skills ?? []),
    ...(manifest.spec.roles ?? []).flatMap(role => role.skills ?? []),
  ]);
  const commandScripts = options.commandScripts ?? manifest.spec.verification.localChecks
    .filter(c => c.implementation === 'command.v1')
    .map(c => c.parameters?.['script'])
    .filter((s): s is string => typeof s === 'string' && s.length > 0);
  const toolchainPaths = options.toolchainPaths ?? manifest.spec.verification.localChecks
    .flatMap(c => (
      c.implementation === 'command.v1' && Array.isArray(c.parameters?.['toolchainPaths'])
        ? c.parameters['toolchainPaths'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && !entry.startsWith('/'))
        : []
    ));
  return effectiveProtectedPaths(manifest.spec.scope.protected, {
    ...options,
    controlRoot,
    manifestPath,
    digestsLockfile: options.digestsLockfile ?? manifest.spec.execution?.digests.lockfile,
    instructions: instructions.length > 0 ? instructions : undefined,
    skills: skills.length > 0 ? skills : undefined,
    preflightScript: options.preflightScript ?? manifest.spec.preflight?.script,
    sliceScript: options.sliceScript ?? (manifest.spec.outputs?.slices?.kind === 'script' ? manifest.spec.outputs.slices.script : undefined),
    commandScripts: commandScripts.length > 0 ? commandScripts : undefined,
    toolchainPaths: toolchainPaths.length > 0 ? toolchainPaths : undefined,
    proposalPath: options.proposalPath ?? manifest.spec.proposal?.path,
  });
}

function resolveProtectedPathSets(
  manifestProtected: readonly string[],
  options: EffectiveProtectedPathsOptions,
): {
  readonly allProtected: readonly string[];
  readonly mandatoryProtectedSet: ReadonlySet<string>;
  readonly explicitWithManifest: readonly string[];
} {
  const policyProfile = resolvePolicyProfile(options.policyProfile, undefined);
  const controlRoot = options.controlRoot ?? '.loopwright';
  const allowWorkflowWrites = policyProfile === 'github' && options.allowWorkflowWrites === true;
  const explicitWithManifest = explicitProtectedPathsWithoutControlRoot(manifestProtected, options);
  const carvedOut = canCarveOutControlRootProposal(options.proposalPath, controlRoot, explicitWithManifest);
  const allProtected = carvedOut
    ? explicitWithManifest
    : Object.freeze([...new Set([...automationPathsFor(policyProfile, allowWorkflowWrites), controlRoot, ...explicitWithManifest])]);
  const mandatoryWithoutControlRoot = explicitProtectedPathsWithoutControlRoot([], options);
  const mandatoryProtectedSet = new Set<string>(mandatoryWithoutControlRoot);
  if (!carvedOut) mandatoryProtectedSet.add(controlRoot);
  return { allProtected, mandatoryProtectedSet, explicitWithManifest };
}

function assertWritablesDisjointFromProtected(
  writable: readonly string[],
  allProtected: readonly string[],
  mandatoryProtectedSet: ReadonlySet<string>,
  controlRoot: string,
  proposalPath: string | undefined,
  policyProfile: PolicyProfile,
  allowWorkflowWrites: boolean,
): void {
  const controlRootSubtree = `${controlRoot}/**`;
  const githubAllowWorkflows = policyProfile === 'github' && allowWorkflowWrites;
  for (const [index, entry] of writable.entries()) {
    const covering = allProtected.find(protectedPath => {
      if (mandatoryProtectedSet.has(protectedPath)) {
        return writableEntryOverlapsProtected(entry, protectedPath, githubAllowWorkflows, true);
      }
      // A broad writable pattern may encompass narrower user-only `protected` exclusions (blacklist wins),
      // so reject only when the writable pattern is a glob/case-insensitive subset of the protected pattern.
      const protectedSubtree = asProtectedSubtreePattern(protectedPath);
      return scopePatternSubsetOf(entry, protectedSubtree, false)
        || scopePatternSubsetOf(entry, protectedSubtree, true);
    });
    if (covering !== undefined) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `writable path "${entry}" overlaps protected path "${covering}"`, `/spec/scope/writable/${index}`);
    }
    if (githubAllowWorkflows && writableEntryOverlapsProtected(entry, '.github', true, true)) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `writable path "${entry}" overlaps protected path ".github"`, `/spec/scope/writable/${index}`);
    }
    if (
      (scopePatternsMayIntersect(entry, controlRootSubtree, false) || scopePatternsMayIntersect(entry, controlRootSubtree, true))
      && entry !== proposalPath
    ) {
      if (entry === controlRoot || scopePatternsMayIntersect(controlRoot, entry, false) || scopePatternsMayIntersect(controlRoot, entry, true)) {
        throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `writable path "${entry}" encompasses protected control root "${controlRoot}"`, `/spec/scope/writable/${index}`);
      }
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `writable path "${entry}" inside control root "${controlRoot}" must exactly match spec.proposal.path`,
        `/spec/scope/writable/${index}`,
      );
    }
  }
}

/**
 * Re-validate `spec.scope` and optional `spec.proposal.path` against the resolved `(controlRoot, manifestPath)`
 * so callers passing in-memory or JSON-roundtripped manifests cannot bypass control-root or host-authority protection.
 */
export function assertManifestScopeInvariants(
  manifest: TaskpackManifest | TaskpackV2Manifest,
  options: {
    readonly controlRoot: string;
    readonly manifestPath?: string | undefined;
    readonly policyProfile?: PolicyProfile | undefined;
    readonly commandScripts?: readonly string[] | undefined;
    readonly extraProtectedPaths?: readonly string[] | undefined;
    readonly controlRootSiblings?: readonly string[] | undefined;
    readonly priorityControlRootSiblings?: readonly string[] | undefined;
    readonly githubSiblings?: readonly string[] | undefined;
    readonly allowWildcardWritableWhenControlRootProtected?: boolean | undefined;
    readonly hostPolicy?: ExecutionHostPolicy | undefined;
    readonly enforceHostAuthority?: boolean | undefined;
  },
): readonly string[] {
  const policyProfile = resolvePolicyProfile(options.policyProfile, options.hostPolicy?.policyProfile);
  const controlRoot = normalizeRelativePath(options.controlRoot, '/');
  const manifestPath = options.manifestPath !== undefined ? normalizeRelativePath(options.manifestPath, '/') : undefined;
  const proposalPath = manifest.spec.proposal !== undefined
    ? normalizeRelativePath(manifest.spec.proposal.path, '/spec/proposal/path')
    : undefined;
  if (options.enforceHostAuthority !== false) {
    validateExecutionAuthority(manifest.spec.execution, options.hostPolicy, {
      localChecks: manifest.spec.verification.localChecks,
    });
  }
  const allowWorkflowWrites = (
    policyProfile === 'github'
    && manifest.spec.execution?.capabilities.allowWorkflowWrites === true
    && (options.enforceHostAuthority === false || options.hostPolicy?.allowWorkflowWrites === true)
  );
  if (manifest.spec.sandbox?.networkMode === 'allow-outbound' && manifest.spec.execution?.capabilities.allowAgentNetwork !== true) {
    throw new TaskpackError(
      'TASKPACK_SCOPE_VIOLATION',
      'spec.sandbox.networkMode "allow-outbound" requires spec.execution.capabilities.allowAgentNetwork: true',
      '/spec/sandbox/networkMode',
    );
  }
  const rawWritable = manifest.spec.scope.writable;
  const isSingleWildcardWritable = (
    options.allowWildcardWritableWhenControlRootProtected === true
    && rawWritable.length === 1
    && rawWritable[0] === '**'
  );
  const writable = isSingleWildcardWritable
    ? Object.freeze<readonly string[]>([])
    : rawWritable.map((entry, index) => normalizeScopePattern(entry, `/spec/scope/writable/${index}`));
  const manifestProtected = manifest.spec.scope.protected.map((entry, index) => (
    normalizeScopePattern(entry, `/spec/scope/protected/${index}`)
  ));
  const manifestProtectedSet = new Set(manifestProtected);
  const instructions = [
    ...(manifest.spec.instructions?.map((entry, index) => resolveUntrustedResourceEntryPath(entry, `/spec/instructions/${index}`)) ?? []),
    ...(manifest.spec.roles?.flatMap((role, rIdx) => (
      role.instructions?.map((entry, iIdx) => resolveUntrustedResourceEntryPath(entry, `/spec/roles/${rIdx}/instructions/${iIdx}`)) ?? []
    )) ?? []),
  ];
  const skills = [
    ...(manifest.spec.skills?.map((entry, index) => resolveUntrustedResourceEntryPath(entry, `/spec/skills/${index}`)) ?? []),
    ...(manifest.spec.roles?.flatMap((role, rIdx) => (
      role.skills?.map((entry, sIdx) => resolveUntrustedResourceEntryPath(entry, `/spec/roles/${rIdx}/skills/${sIdx}`)) ?? []
    )) ?? []),
  ];
  const preflightScript = manifest.spec.preflight !== undefined
    ? normalizeRelativePath(manifest.spec.preflight.script, '/spec/preflight/script')
    : undefined;
  const sliceScript = manifest.spec.outputs?.slices?.kind === 'script'
    ? normalizeRelativePath(manifest.spec.outputs.slices.script, '/spec/outputs/slices/script')
    : undefined;
  const digestsLockfile = manifest.spec.execution?.digests.lockfile !== undefined
    ? normalizeRelativePath(manifest.spec.execution.digests.lockfile, '/spec/execution/digests/lockfile')
    : undefined;
  const rawCommandScripts = options.commandScripts ?? manifest.spec.verification.localChecks
    .filter(c => c.implementation === 'command.v1')
    .map(c => c.parameters?.['script'])
    .filter((s): s is string => typeof s === 'string' && s.length > 0);
  const commandScripts = rawCommandScripts.map((entry, index) => (
    normalizeRelativePath(entry, `/spec/verification/localChecks/${index}/parameters/script`)
  ));
  const relativeToolchainPaths: string[] = [];
  for (const [cIdx, check] of manifest.spec.verification.localChecks.entries()) {
    if (check.implementation !== 'command.v1') continue;
    const rawToolchains = check.parameters?.['toolchainPaths'];
    if (!Array.isArray(rawToolchains)) continue;
    for (const [tIdx, entry] of rawToolchains.entries()) {
      const validated = validateToolchainPath(entry, `/spec/verification/localChecks/${cIdx}/parameters/toolchainPaths/${tIdx}`);
      if (!validated.startsWith('/')) relativeToolchainPaths.push(validated);
    }
  }
  const scriptPlacementProtected = effectiveProtectedPaths(manifestProtected, {
    policyProfile,
    controlRoot,
    manifestPath,
    instructions,
    skills,
    allowWorkflowWrites,
    githubSiblings: options.githubSiblings,
  });
  if (digestsLockfile !== undefined) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(digestsLockfile, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `digest lockfile "${digestsLockfile}" must reside inside a protected path`,
        '/spec/execution/digests/lockfile',
      );
    }
  }
  if (preflightScript !== undefined) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(preflightScript, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `preflight script "${preflightScript}" must reside inside a protected path`,
        '/spec/preflight/script',
      );
    }
  }
  if (sliceScript !== undefined) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(sliceScript, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `outputs.slices script "${sliceScript}" must reside inside a protected path`,
        '/spec/outputs/slices/script',
      );
    }
  }
  for (const [index, script] of commandScripts.entries()) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(script, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `command.v1 script "${script}" must reside inside a protected path`,
        `/spec/verification/localChecks/${index}/parameters/script`,
      );
    }
  }
  for (const relToolchain of relativeToolchainPaths) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(relToolchain, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `command.v1 toolchainPaths entry "${relToolchain}" must reside inside a protected path`,
        '/spec/verification/localChecks',
      );
    }
  }

  const extraProtectedPaths = options.extraProtectedPaths?.map((entry, idx) => (
    normalizeScopePattern(entry, `/extraProtectedPaths/${idx}`)
  ));
  const protectedOptions: EffectiveProtectedPathsOptions = {
    policyProfile,
    controlRoot,
    manifestPath,
    digestsLockfile,
    instructions,
    skills,
    preflightScript,
    sliceScript,
    commandScripts,
    toolchainPaths: relativeToolchainPaths.length > 0 ? relativeToolchainPaths : undefined,
    proposalPath,
    extraProtectedPaths,
    controlRootSiblings: options.controlRootSiblings,
    priorityControlRootSiblings: options.priorityControlRootSiblings,
    allowWorkflowWrites,
    githubSiblings: options.githubSiblings,
  };
  const { allProtected, mandatoryProtectedSet, explicitWithManifest } = resolveProtectedPathSets(manifestProtected, protectedOptions);
  if (allProtected.length > 128) {
    manifestInvalid('effective protected path set exceeds 128 entries', '/spec/scope/protected');
  }
  assertWritablesDisjointFromProtected(
    writable,
    allProtected,
    mandatoryProtectedSet,
    controlRoot,
    proposalPath,
    policyProfile,
    allowWorkflowWrites,
  );
  if (proposalPath !== undefined) {
    pathInsideWritable(proposalPath, writable, allProtected, '/spec/proposal/path', true, policyProfile, allowWorkflowWrites, manifestProtectedSet);
    if (
      (pathCoveredBy(proposalPath, controlRoot) || pathCoveredByCaseInsensitive(proposalPath, controlRoot))
      && (
        isSingleWildcardWritable
        || !isControlRootProposalWritableAllowed(
          proposalPath,
          writable,
          controlRoot,
          explicitWithManifest,
        )
      )
    ) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `spec.proposal.path "${proposalPath}" inside control root "${controlRoot}" must be listed as an exact file in spec.scope.writable without overlapping protected control-plane paths`,
        '/spec/proposal/path',
      );
    }
    if (!/\.(?:yaml|yml|json)$/i.test(proposalPath)) {
      manifestInvalid('spec.proposal.path must end in .yaml, .yml, or .json', '/spec/proposal/path');
    }
  }
  if (manifest.spec.submission !== undefined) {
    const submissionPath = normalizeRelativePath(manifest.spec.submission.path, '/spec/submission/path');
    pathInsideWritable(submissionPath, writable, allProtected, '/spec/submission/path', false, policyProfile, allowWorkflowWrites, manifestProtectedSet);
  }
  return allProtected;
}

// ---------------------------------------------------------------------------
// TaskpackManifest validator
// ---------------------------------------------------------------------------

function requireObject(value: unknown, path: string, fields: readonly string[]): Record<string, Json> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) manifestInvalid('expected an object', path);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) manifestInvalid('expected an object', path);
  const record = value as Record<string, Json>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key) || !fields.includes(key)) manifestInvalid(`unknown field "${key}"`, path);
  }
  return record;
}

function requireString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    manifestInvalid(`expected a string of ${min}..${max} characters`, path);
  }
  if (/[\0\r\n]/.test(value)) manifestInvalid('string contains forbidden control characters', path);
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') manifestInvalid('expected a boolean', path);
  return value;
}

function requireIdentifier(value: unknown, path: string): string {
  const text = requireString(value, path, 1, 64);
  if (!IDENTIFIER_PATTERN.test(text)) manifestInvalid('expected a lowercase identifier', path);
  return text;
}

function requireNullProtoObject(value: unknown, path: string, fields: readonly string[]): Record<string, Json> {
  const raw = requireObject(value, path, fields);
  const out = Object.create(null) as Record<string, Json>;
  for (const key of fields) {
    if (Object.hasOwn(raw, key)) {
      out[key] = raw[key]!;
    }
  }
  return out;
}

function requireLabel(value: unknown, path: string): string {
  const text = requireString(value, path, 1, 128);
  if (/[\s\p{C}]/u.test(text) || LONE_SURROGATE_RE.test(text)) {
    manifestInvalid('expected a 1..128 character non-whitespace label', path);
  }
  return text;
}

function requirePrintableAscii(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    manifestInvalid(`expected a printable ASCII string of ${min}..${max} characters`, path);
  }
  if (value.trim() !== value || !PRINTABLE_ASCII_RE.test(value)) {
    manifestInvalid('expected trimmed printable ASCII characters', path);
  }
  return value;
}

function requirePrintableText(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    manifestInvalid(`expected a printable string of ${min}..${max} characters`, path);
  }
  if (value.trim() !== value || /[\r\n\t\p{C}]/u.test(value) || LONE_SURROGATE_RE.test(value)) {
    manifestInvalid('expected trimmed printable text without control characters or lone surrogates', path);
  }
  return value;
}

function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    manifestInvalid('expected a finite number (not NaN, Infinity, or -0)', path);
  }
  return value;
}

function isValidDottedVersion(value: string): boolean {
  if (!value.length || !DOTTED_VERSION_RE.test(value)) return false;
  for (const part of value.split('.')) {
    const parsed = Number(part);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return false;
  }
  return true;
}

const FORBIDDEN_SYMBOL_GLOB_RE = /[*?[\]]/;
const EVOLVE_BLOCK_MAX_FILES = 64;
const EVOLVE_BLOCK_MAX_ALLOWED_IDS = 64;
const EVOLVE_BLOCK_MAX_ID_LENGTH = 128;

function isValidEvolveGuardPath(filePath: string): boolean {
  if (typeof filePath !== 'string' || filePath.length < 1 || filePath.length > 1024) return false;
  if (filePath.startsWith('/') || filePath.startsWith('\\')) return false;
  if (!validateRelativePath(filePath).ok) return false;
  if (!digestArtifact(filePath, new Uint8Array()).ok) return false;
  const segments = filePath.split('/');
  if (segments.some(seg => seg.toLowerCase() === '.git')) return false;
  if (segments[0]?.toLowerCase() === '.github' && segments[1]?.toLowerCase() === 'workflows') return false;
  return true;
}

function isValidEvolveBlockId(blockId: string): boolean {
  return (
    typeof blockId === 'string'
    && blockId.length >= 1
    && blockId.length <= EVOLVE_BLOCK_MAX_ID_LENGTH
    && /^[\x21-\x7E]+$/.test(blockId)
    && !blockId.includes('/*')
    && !blockId.includes('*/')
  );
}

function validateHardwareTargetSpec(value: unknown, path: string): HardwareTargetSpec {
  const raw = requireNullProtoObject(value, path, [
    'accelerator', 'isolationMode', 'deviceCount', 'driverConstraint', 'topology',
    'forbiddenSymbolPatterns', 'maxRegisterCount', 'maxLocalSpillBytes',
  ]);
  const accelerator = requirePrintableAscii(raw['accelerator'], `${path}/accelerator`, 1, 64);
  const rawIsolation = raw['isolationMode'];
  if (rawIsolation !== 'whole_device' && rawIsolation !== 'sliced') {
    manifestInvalid('hardware.isolationMode must be "whole_device" or "sliced"', `${path}/isolationMode`);
  }
  const deviceCount = raw['deviceCount'] === undefined
    ? undefined
    : requireSafeIntInRange(raw['deviceCount'], `${path}/deviceCount`, 1, 64);
  let driverConstraint: string | undefined;
  if (raw['driverConstraint'] !== undefined) {
    driverConstraint = requirePrintableText(raw['driverConstraint'], `${path}/driverConstraint`, 1, 128);
    if (driverConstraint.startsWith('>=') && !isValidDottedVersion(driverConstraint.slice(2))) {
      manifestInvalid('hardware.driverConstraint ">=" comparator requires a dotted version', `${path}/driverConstraint`);
    }
  }
  const topology = raw['topology'] === undefined
    ? undefined
    : requirePrintableText(raw['topology'], `${path}/topology`, 1, 128);
  let forbiddenSymbolPatterns: readonly string[] | undefined;
  if (raw['forbiddenSymbolPatterns'] !== undefined) {
    const rawPatterns = raw['forbiddenSymbolPatterns'];
    if (!Array.isArray(rawPatterns) || rawPatterns.length > LIMITS.forbiddenSymbolPatterns) {
      manifestInvalid(
        `hardware.forbiddenSymbolPatterns must contain 0..${LIMITS.forbiddenSymbolPatterns} entries`,
        `${path}/forbiddenSymbolPatterns`,
      );
    }
    const seen = new Set<string>();
    forbiddenSymbolPatterns = Object.freeze(rawPatterns.map((entry, idx) => {
      const entryPath = `${path}/forbiddenSymbolPatterns/${idx}`;
      const pattern = requirePrintableAscii(entry, entryPath, 1, LIMITS.forbiddenSymbolPattern);
      if (FORBIDDEN_SYMBOL_GLOB_RE.test(pattern)) {
        manifestInvalid('hardware.forbiddenSymbolPatterns entries must be glob-free literal substrings', entryPath);
      }
      if (seen.has(pattern)) {
        manifestInvalid(`duplicate hardware.forbiddenSymbolPatterns entry "${pattern}"`, entryPath);
      }
      seen.add(pattern);
      return pattern;
    }));
  }
  const maxRegisterCount = raw['maxRegisterCount'] === undefined
    ? undefined
    : requireSafeIntInRange(raw['maxRegisterCount'], `${path}/maxRegisterCount`, 0, Number.MAX_SAFE_INTEGER);
  const maxLocalSpillBytes = raw['maxLocalSpillBytes'] === undefined
    ? undefined
    : requireSafeIntInRange(raw['maxLocalSpillBytes'], `${path}/maxLocalSpillBytes`, 0, Number.MAX_SAFE_INTEGER);
  return Object.freeze({
    accelerator,
    isolationMode: rawIsolation,
    ...(deviceCount === undefined ? {} : { deviceCount }),
    ...(driverConstraint === undefined ? {} : { driverConstraint }),
    ...(topology === undefined ? {} : { topology }),
    ...(forbiddenSymbolPatterns === undefined ? {} : { forbiddenSymbolPatterns }),
    ...(maxRegisterCount === undefined ? {} : { maxRegisterCount }),
    ...(maxLocalSpillBytes === undefined ? {} : { maxLocalSpillBytes }),
  });
}

const BUCKET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const DEFAULT_BUCKET_SCRUBBER = new SecretScrubber();

function validateMetricBucketScope(value: unknown, path: string): MetricBucketScope {
  if (typeof value === 'string') {
    if (value === 'aggregate' || value === 'all_buckets') return value;
    manifestInvalid('metricThreshold.bucketScope must be "aggregate", "all_buckets", or { bucketId }', path);
  }
  const raw = requireNullProtoObject(value, path, ['bucketId']);
  if (!Object.hasOwn(raw, 'bucketId')) {
    manifestInvalid('metricThreshold.bucketScope object requires "bucketId"', `${path}/bucketId`);
  }
  const bucketId = raw['bucketId'];
  if (
    typeof bucketId !== 'string'
    || bucketId.length < 1
    || bucketId.length > LIMITS.bucketId
    || FORBIDDEN_KEYS.has(bucketId)
    || !BUCKET_ID_RE.test(bucketId)
    || DEFAULT_BUCKET_SCRUBBER.containsSecret(bucketId)
  ) {
    manifestInvalid('metricThreshold.bucketScope.bucketId is invalid', `${path}/bucketId`);
  }
  return Object.freeze({ bucketId });
}

function requireMetricKey(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > LIMITS.metricKey) {
    manifestInvalid(`expected a metric key of 1..${LIMITS.metricKey} characters`, path);
  }
  if (FORBIDDEN_KEYS.has(value) || !METRIC_KEY_RE.test(value)) {
    manifestInvalid(`invalid metric key ${JSON.stringify(value)}`, path);
  }
  return value;
}

function validateMetricThresholdRule(value: unknown, path: string): MetricThresholdRule {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    manifestInvalid('expected a metric threshold rule object', path);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    manifestInvalid('expected a metric threshold rule object', path);
  }
  const rawRecord = value as Record<string, Json>;
  if (!Object.hasOwn(rawRecord, 'kind')) {
    manifestInvalid('metric threshold rule requires "kind"', `${path}/kind`);
  }
  const kind = rawRecord['kind'];
  if (kind === 'bounds') {
    const raw = requireNullProtoObject(value, path, ['kind', 'metric', 'min', 'max', 'bucketScope']);
    const metric = requireMetricKey(raw['metric'], `${path}/metric`);
    const min = raw['min'] === undefined ? undefined : requireFiniteNumber(raw['min'], `${path}/min`);
    const max = raw['max'] === undefined ? undefined : requireFiniteNumber(raw['max'], `${path}/max`);
    if (min === undefined && max === undefined) {
      manifestInvalid('bounds metric threshold requires at least one of "min" or "max"', path);
    }
    if (min !== undefined && max !== undefined && min > max) {
      manifestInvalid('bounds metric threshold requires min <= max', path);
    }
    const bucketScope = raw['bucketScope'] === undefined
      ? undefined
      : validateMetricBucketScope(raw['bucketScope'], `${path}/bucketScope`);
    return Object.freeze({
      kind: 'bounds' as const,
      metric,
      ...(min === undefined ? {} : { min }),
      ...(max === undefined ? {} : { max }),
      ...(bucketScope === undefined ? {} : { bucketScope }),
    });
  }
  if (kind === 'comparative') {
    const raw = requireNullProtoObject(value, path, ['kind', 'metric', 'baselineMetric', 'operator', 'threshold', 'bucketScope']);
    const metric = requireMetricKey(raw['metric'], `${path}/metric`);
    const baselineMetric = requireMetricKey(raw['baselineMetric'], `${path}/baselineMetric`);
    const operator = raw['operator'];
    if (operator !== 'min_ratio' && operator !== 'max_ratio' && operator !== 'max_delta') {
      manifestInvalid('comparative metric threshold operator must be "min_ratio", "max_ratio", or "max_delta"', `${path}/operator`);
    }
    // Reject -0/NaN/Infinity on untrusted manifest input (stricter than @loopwright/core's -0 -> 0 normalization)
    // while matching @loopwright/core's allowance of finite negative comparative thresholds (e.g. -0.25).
    const threshold = requireFiniteNumber(raw['threshold'], `${path}/threshold`);
    const bucketScope = raw['bucketScope'] === undefined
      ? undefined
      : validateMetricBucketScope(raw['bucketScope'], `${path}/bucketScope`);
    return Object.freeze({
      kind: 'comparative' as const,
      metric,
      baselineMetric,
      operator,
      threshold,
      ...(bucketScope === undefined ? {} : { bucketScope }),
    });
  }
  manifestInvalid('metric threshold rule kind must be "bounds" or "comparative"', `${path}/kind`);
}

function requireStringList(value: unknown, path: string, min: number, max: number): readonly string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    manifestInvalid(`expected an array of ${min}..${max} items`, path);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const text = requireString(item, `${path}/${index}`, 1, MAX_STRING);
    if (seen.has(text)) manifestInvalid('duplicate list entry', path);
    seen.add(text);
    return text;
  });
}

function requireParameters(value: unknown, path: string): Readonly<Record<string, string | number | boolean | null>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) manifestInvalid('expected an object of scalar parameters', path);
  const record = value as Record<string, Json>;
  const output: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(record)) {
    if (FORBIDDEN_KEYS.has(key)) manifestInvalid(`forbidden parameter key "${key}"`, path);
    if (item !== null && typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
      manifestInvalid('parameter values must be scalars', path);
    }
    if (typeof item === 'string' && item.length > 1024) manifestInvalid('parameter string exceeds 1024 characters', path);
    output[key] = item as string | number | boolean | null;
  }
  return Object.freeze(output);
}

function requireMultilineString(value: unknown, path: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    manifestInvalid(`expected a string of ${min}..${max} characters`, path);
  }
  if (value.includes('\0')) manifestInvalid('string contains forbidden NUL control character', path);
  return value;
}

function pathInsideWritable(
  candidate: string,
  writable: readonly string[],
  protectedPaths: readonly string[],
  path: string,
  legacyPrefixFallback = false,
  policyProfile: PolicyProfile = 'local',
  allowWorkflowWrites = false,
  manifestProtectedSet: ReadonlySet<string> = new Set(),
): void {
  const githubAllowWorkflows = policyProfile === 'github' && allowWorkflowWrites;
  if (writable.length > 0 && !writable.some(root => writableScopeCoversPath(root, candidate, legacyPrefixFallback))) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `path "${candidate}" is not inside spec.scope.writable`, path);
  }
  if (githubAllowWorkflows && writableEntryOverlapsProtected(candidate, '.github', true, true)) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `path "${candidate}" overlaps protected path ".github"`, path);
  }
  const overlap = protectedPaths.find(protectedPath => {
    if (
      githubAllowWorkflows
      && !manifestProtectedSet.has(protectedPath)
      && (protectedPath === '.github' || protectedPath === '.github/**')
      && isWorkflowSubpathPattern(candidate)
    ) {
      return false;
    }
    const protectedSubtree = asProtectedSubtreePattern(protectedPath);
    return scopePatternsMayIntersect(candidate, protectedSubtree, false)
      || scopePatternsMayIntersect(candidate, protectedSubtree, true);
  });
  if (overlap !== undefined) {
    throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `path "${candidate}" overlaps protected path "${overlap}"`, path);
  }
}

const ALLOWED_COMMAND_RUNNER_ENV_NAMES = new Set(['RUNNER_ENVIRONMENT']);
const FORBIDDEN_LITERAL_COMMAND_ENV_NAMES = new Set(['RUNNER_ENVIRONMENT', 'GITHUB_ACTIONS']);

function isReservedCommandEnvName(name: string): boolean {
  if (ALLOWED_COMMAND_RUNNER_ENV_NAMES.has(name)) return false;
  if (RESERVED_COMMAND_ENV_NAMES.has(name)) return true;
  return RESERVED_COMMAND_ENV_PREFIXES.some(prefix => name.startsWith(prefix));
}

function requireSafeIntInRange(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    manifestInvalid(`expected an integer in ${min}..${max}`, path);
  }
  return value;
}

export function validateTaskpackLimitsDeclaration(value: unknown, path: string): TaskpackLimitsDeclaration {
  const raw = requireObject(value, path, [
    'wallTimeSeconds', 'totalTokens', 'contextWindow', 'maxOutputTokens',
    'maxModelCalls', 'maxTurns', 'maxRepairTurns', 'maxAttempts', 'maxFormatRepairs', 'maxImplementationRepairs', 'maxTransportRetries',
    'toolTimeoutSeconds', 'commandTimeoutSeconds', 'responseBytes', 'toolResultBytes',
    'toolArgsBytes', 'promptBytes', 'maxRequestBytes', 'workingWindowBytes', 'fileBytes',
    'sessionBytes', 'candidateEntries', 'overlay',
  ]);
  const out: Record<string, number | OverlayLimits> = {};
  const setOpt = (key: string, min: number, max: number): void => {
    if (raw[key] !== undefined) {
      out[key] = requireSafeIntInRange(raw[key], `${path}/${key}`, min, max);
    }
  };
  setOpt('wallTimeSeconds', 60, 21_600);
  setOpt('totalTokens', 1_000, 1_000_000_000);
  setOpt('contextWindow', 1_024, 10_000_000);
  setOpt('maxOutputTokens', 256, 262_144);
  setOpt('maxModelCalls', 1, 1_024);
  setOpt('maxTurns', 1, 1_024);
  setOpt('maxRepairTurns', 1, 1_024);
  setOpt('maxAttempts', 1, 16);
  setOpt('maxFormatRepairs', 0, 1_024);
  setOpt('maxImplementationRepairs', 0, 1_024);
  setOpt('maxTransportRetries', 0, 8);
  setOpt('toolTimeoutSeconds', 1, 1_800);
  setOpt('commandTimeoutSeconds', 1, 3_600);
  setOpt('responseBytes', 65_536, 67_108_864);
  setOpt('toolResultBytes', 16_384, 4_194_304);
  setOpt('toolArgsBytes', 16_384, 4_194_304);
  setOpt('promptBytes', 4_096, 1_048_576);
  setOpt('maxRequestBytes', 65_536, 16_777_216);
  setOpt('workingWindowBytes', 131_072, 16_777_216);
  setOpt('fileBytes', 65_536, OVERLAY_LIMITS.maxMaxBytes);
  setOpt('sessionBytes', 524_288, 67_108_864);
  setOpt('candidateEntries', 16, OVERLAY_LIMITS.maxMaxFiles);
  if (raw['overlay'] !== undefined) {
    requireObject(raw['overlay'], `${path}/overlay`, ['maxFiles', 'maxBytes']);
    const resolved = resolveOverlayLimits(raw['overlay']);
    if (!resolved.ok) {
      manifestInvalid(`invalid limits.overlay: ${resolved.errors[0]?.code ?? 'VALUE_RANGE'}`, `${path}/overlay`);
    }
    out['overlay'] = Object.freeze({ maxFiles: resolved.value.maxFiles, maxBytes: resolved.value.maxBytes });
  }
  return Object.freeze(out) as TaskpackLimitsDeclaration;
}

export interface ValidateMcpServersOptions {
  readonly allowLoopbackHttp?: boolean | undefined;
}

export function validateMcpServerDeclarations(
  value: unknown,
  path: string,
  options: ValidateMcpServersOptions = {},
): readonly TaskpackMcpServerDeclaration[] {
  if (!Array.isArray(value) || value.length > 16) {
    manifestInvalid('mcp.servers must be an array of 0..16 server declarations', path);
  }
  const seenIds = new Set<string>();
  const servers: TaskpackMcpServerDeclaration[] = [];

  for (const [idx, item] of value.entries()) {
    const serverPath = `${path}/${idx}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      manifestInvalid('expected an MCP server declaration object', serverPath);
    }
    const rawAny = item as Record<string, unknown>;
    if (rawAny['oauth'] !== undefined) {
      throw new TaskpackError('MCP_OAUTH_UNSUPPORTED', 'MCP OAuth authentication is unsupported', `${serverPath}/oauth`);
    }
    if (rawAny['auth'] !== undefined && rawAny['auth'] !== null && typeof rawAny['auth'] === 'object') {
      const authType = (rawAny['auth'] as Record<string, unknown>)['type'];
      if (typeof authType === 'string' && authType.trim().toLowerCase() === 'oauth') {
        throw new TaskpackError('MCP_OAUTH_UNSUPPORTED', 'MCP OAuth authentication is unsupported', `${serverPath}/auth`);
      }
    }
    const transportRaw = rawAny['transport'];
    if (transportRaw !== 'stdio' && transportRaw !== 'http') {
      manifestInvalid('mcp server transport must be "stdio" or "http"', `${serverPath}/transport`);
    }
    const serverId = requireString(rawAny['id'], `${serverPath}/id`, 1, 24);
    if (!MCP_SERVER_ID_PATTERN.test(serverId) || serverId === 'workspace' || serverId === 'web') {
      manifestInvalid(
        'mcp server id must match ^[a-z][a-z0-9_]*(?:-[a-z0-9_]+)*$ and must not be "workspace" or "web"',
        `${serverPath}/id`,
      );
    }
    if (seenIds.has(serverId)) {
      manifestInvalid(`duplicate mcp server id "${serverId}"`, `${serverPath}/id`);
    }
    seenIds.add(serverId);

    if (transportRaw === 'stdio') {
      const raw = requireObject(item, serverPath, [
        'id', 'transport', 'command', 'args', 'env', 'envFrom', 'timeoutSeconds', 'includeTools', 'readOnly', 'required',
      ]);
      const command = requireString(raw['command'], `${serverPath}/command`, 1, 512);
      const isBareCommand = !command.includes('/') && !command.includes('\\');
      const isAbsoluteCommand = command.startsWith('/') && !command.includes('..') && !command.includes('\\');
      if (!isBareCommand && !isAbsoluteCommand) {
        manifestInvalid('stdio mcp command must be a bare executable name on PATH or an absolute path', `${serverPath}/command`);
      }
      let args: readonly string[] | undefined;
      if (raw['args'] !== undefined) {
        if (!Array.isArray(raw['args']) || raw['args'].length > 64) {
          manifestInvalid('stdio mcp args must be an array of 0..64 strings', `${serverPath}/args`);
        }
        args = Object.freeze(raw['args'].map((arg, aIdx) => requireString(arg, `${serverPath}/args/${aIdx}`, 0, 1024)));
      }
      let env: Readonly<Record<string, string>> | undefined;
      if (raw['env'] !== undefined) {
        if (raw['env'] === null || typeof raw['env'] !== 'object' || Array.isArray(raw['env'])) {
          manifestInvalid('stdio mcp env must be an object of string entries', `${serverPath}/env`);
        }
        const entries = Object.entries(raw['env'] as Record<string, unknown>);
        if (entries.length > 32) manifestInvalid('stdio mcp env exceeds 32 entries', `${serverPath}/env`);
        const envOut: Record<string, string> = {};
        for (const [k, v] of entries) {
          if (FORBIDDEN_KEYS.has(k) || !COMMAND_ENV_NAME_PATTERN.test(k)) {
            manifestInvalid(`invalid env variable name "${k}"`, `${serverPath}/env/${k}`);
          }
          envOut[k] = requireString(v, `${serverPath}/env/${k}`, 0, 2048);
        }
        env = Object.freeze(envOut);
      }
      let envFrom: Readonly<Record<string, string>> | undefined;
      if (raw['envFrom'] !== undefined) {
        if (raw['envFrom'] === null || typeof raw['envFrom'] !== 'object' || Array.isArray(raw['envFrom'])) {
          manifestInvalid('stdio mcp envFrom must be an object mapping target env names to host env names', `${serverPath}/envFrom`);
        }
        const entries = Object.entries(raw['envFrom'] as Record<string, unknown>);
        if (entries.length > 32) manifestInvalid('stdio mcp envFrom exceeds 32 entries', `${serverPath}/envFrom`);
        const envFromOut: Record<string, string> = {};
        for (const [targetName, sourceName] of entries) {
          if (FORBIDDEN_KEYS.has(targetName) || !COMMAND_ENV_NAME_PATTERN.test(targetName)) {
            manifestInvalid(`invalid target env variable name "${targetName}"`, `${serverPath}/envFrom/${targetName}`);
          }
          const src = requireString(sourceName, `${serverPath}/envFrom/${targetName}`, 1, 64);
          if (!COMMAND_ENV_NAME_PATTERN.test(src) && !/^INPUT_[A-Z0-9_-]{1,63}$/.test(src)) {
            manifestInvalid(`invalid source env variable name "${src}"`, `${serverPath}/envFrom/${targetName}`);
          }
          envFromOut[targetName] = src;
        }
        envFrom = Object.freeze(envFromOut);
      }
      const timeoutSeconds = raw['timeoutSeconds'] === undefined ? undefined : requireSafeIntInRange(raw['timeoutSeconds'], `${serverPath}/timeoutSeconds`, 1, 600);
      const includeTools = raw['includeTools'] === undefined ? undefined : requireStringList(raw['includeTools'], `${serverPath}/includeTools`, 1, 64);
      const readOnly = raw['readOnly'] === undefined ? undefined : requireBoolean(raw['readOnly'], `${serverPath}/readOnly`);
      const required = raw['required'] === undefined ? undefined : requireBoolean(raw['required'], `${serverPath}/required`);
      const decl: TaskpackStdioMcpServerDeclaration = Object.freeze({
        id: serverId,
        transport: 'stdio',
        command,
        ...(args === undefined ? {} : { args }),
        ...(env === undefined ? {} : { env }),
        ...(envFrom === undefined ? {} : { envFrom }),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        ...(includeTools === undefined ? {} : { includeTools }),
        ...(readOnly === undefined ? {} : { readOnly }),
        ...(required === undefined ? {} : { required }),
      });
      servers.push(decl);
    } else {
      const raw = requireObject(item, serverPath, [
        'id', 'transport', 'url', 'headers', 'headersFrom', 'bearerTokenEnv', 'timeoutSeconds', 'includeTools', 'readOnly', 'required',
      ]);
      const urlStr = requireString(raw['url'], `${serverPath}/url`, 1, 2048);
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        manifestInvalid('http mcp url is not a valid URL', `${serverPath}/url`);
      }
      if (parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.hash !== '') {
        manifestInvalid('http mcp url must not contain credentials or fragments', `${serverPath}/url`);
      }
      const isLoopback = parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === '[::1]' || parsedUrl.hostname === 'localhost';
      if (parsedUrl.protocol !== 'https:' && !(options.allowLoopbackHttp === true && parsedUrl.protocol === 'http:' && isLoopback)) {
        manifestInvalid('http mcp url must use https://', `${serverPath}/url`);
      }
      let headers: Readonly<Record<string, string>> | undefined;
      if (raw['headers'] !== undefined) {
        if (raw['headers'] === null || typeof raw['headers'] !== 'object' || Array.isArray(raw['headers'])) {
          manifestInvalid('http mcp headers must be an object of string entries', `${serverPath}/headers`);
        }
        const entries = Object.entries(raw['headers'] as Record<string, unknown>);
        if (entries.length > 32) manifestInvalid('http mcp headers exceeds 32 entries', `${serverPath}/headers`);
        const headersOut: Record<string, string> = {};
        for (const [k, v] of entries) {
          if (FORBIDDEN_KEYS.has(k) || !HTTP_HEADER_NAME_PATTERN.test(k)) {
            manifestInvalid(`invalid header name "${k}"`, `${serverPath}/headers/${k}`);
          }
          if (k.toLowerCase() === 'authorization') {
            manifestInvalid('use bearerTokenEnv or headersFrom instead of literal authorization header', `${serverPath}/headers/${k}`);
          }
          headersOut[k] = requireString(v, `${serverPath}/headers/${k}`, 0, 2048);
        }
        headers = Object.freeze(headersOut);
      }
      let headersFrom: Readonly<Record<string, string>> | undefined;
      if (raw['headersFrom'] !== undefined) {
        if (raw['headersFrom'] === null || typeof raw['headersFrom'] !== 'object' || Array.isArray(raw['headersFrom'])) {
          manifestInvalid('http mcp headersFrom must be an object mapping header names to host env names', `${serverPath}/headersFrom`);
        }
        const entries = Object.entries(raw['headersFrom'] as Record<string, unknown>);
        if (entries.length > 32) manifestInvalid('http mcp headersFrom exceeds 32 entries', `${serverPath}/headersFrom`);
        const headersFromOut: Record<string, string> = {};
        for (const [headerName, sourceName] of entries) {
          if (FORBIDDEN_KEYS.has(headerName) || !HTTP_HEADER_NAME_PATTERN.test(headerName)) {
            manifestInvalid(`invalid header name "${headerName}"`, `${serverPath}/headersFrom/${headerName}`);
          }
          const src = requireString(sourceName, `${serverPath}/headersFrom/${headerName}`, 1, 64);
          if (!COMMAND_ENV_NAME_PATTERN.test(src) && !/^INPUT_[A-Z0-9_-]{1,63}$/.test(src)) {
            manifestInvalid(`invalid source env variable name "${src}"`, `${serverPath}/headersFrom/${headerName}`);
          }
          headersFromOut[headerName] = src;
        }
        headersFrom = Object.freeze(headersFromOut);
      }
      let bearerTokenEnv: string | undefined;
      if (raw['bearerTokenEnv'] !== undefined) {
        const src = requireString(raw['bearerTokenEnv'], `${serverPath}/bearerTokenEnv`, 1, 64);
        if (!COMMAND_ENV_NAME_PATTERN.test(src) && !/^INPUT_[A-Z0-9_-]{1,63}$/.test(src)) {
          manifestInvalid(`invalid bearerTokenEnv "${src}"`, `${serverPath}/bearerTokenEnv`);
        }
        bearerTokenEnv = src;
      }
      const timeoutSeconds = raw['timeoutSeconds'] === undefined ? undefined : requireSafeIntInRange(raw['timeoutSeconds'], `${serverPath}/timeoutSeconds`, 1, 600);
      const includeTools = raw['includeTools'] === undefined ? undefined : requireStringList(raw['includeTools'], `${serverPath}/includeTools`, 1, 64);
      const readOnly = raw['readOnly'] === undefined ? undefined : requireBoolean(raw['readOnly'], `${serverPath}/readOnly`);
      const required = raw['required'] === undefined ? undefined : requireBoolean(raw['required'], `${serverPath}/required`);
      const decl: TaskpackHttpMcpServerDeclaration = Object.freeze({
        id: serverId,
        transport: 'http',
        url: urlStr,
        ...(headers === undefined ? {} : { headers }),
        ...(headersFrom === undefined ? {} : { headersFrom }),
        ...(bearerTokenEnv === undefined ? {} : { bearerTokenEnv }),
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
        ...(includeTools === undefined ? {} : { includeTools }),
        ...(readOnly === undefined ? {} : { readOnly }),
        ...(required === undefined ? {} : { required }),
      });
      servers.push(decl);
    }
  }
  return Object.freeze(servers);
}

export function collectMcpReferencedEnvNames(servers: readonly TaskpackMcpServerDeclaration[] | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  if (!servers) return names;
  for (const server of servers) {
    if (server.transport === 'stdio' && server.envFrom !== undefined) {
      for (const src of Object.values(server.envFrom)) names.add(src);
    } else if (server.transport === 'http') {
      if (server.headersFrom !== undefined) {
        for (const src of Object.values(server.headersFrom)) names.add(src);
      }
      if (server.bearerTokenEnv !== undefined) {
        names.add(server.bearerTokenEnv);
      }
    }
  }
  return names;
}

export function collectWebReferencedEnvNames(web: TaskpackWebDeclaration | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  if (web?.search?.apiKeyEnv !== undefined) {
    names.add(web.search.apiKeyEnv);
  }
  return names;
}

function validateWebDomainList(value: unknown, path: string, minLength: number): readonly string[] {
  if (!Array.isArray(value) || value.length < minLength || value.length > 64) {
    manifestInvalid(`allowedDomains must contain ${minLength}..64 domain patterns`, path);
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const [idx, entry] of value.entries()) {
    const entryPath = `${path}/${idx}`;
    const raw = requireString(entry, entryPath, 1, 255);
    if (!/^[a-zA-Z0-9.*-]+$/.test(raw)) {
      manifestInvalid(`web domain pattern "${raw}" must use ASCII hostname characters (use explicit xn-- punycode for IDNs)`, entryPath);
    }
    const parsed = validateWebDomainPattern(raw);
    if (parsed === null) {
      manifestInvalid(`invalid web domain pattern "${raw}"`, entryPath);
    }
    const canon = parsed.wildcard ? `*.${parsed.baseDomain}` : parsed.baseDomain;
    if (!seen.has(canon)) {
      seen.add(canon);
      normalized.push(canon);
    }
  }
  return Object.freeze(normalized);
}

function validateHttpsEndpointUrl(value: unknown, path: string, label: string, requireDnsHostname: boolean): string {
  const urlStr = requireString(value, path, 1, 2048);
  if (/[\0\r\n\s]/.test(urlStr)) {
    manifestInvalid(`${label} must not contain whitespace or control characters`, path);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    manifestInvalid(`${label} is not a valid URL`, path);
  }
  if (parsedUrl.protocol !== 'https:') {
    manifestInvalid(`${label} must use https://`, path);
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '' || parsedUrl.hash !== '') {
    manifestInvalid(`${label} must not contain credentials or fragments`, path);
  }
  if (requireDnsHostname && normalizeDnsHostname(parsedUrl.hostname) === null) {
    manifestInvalid(`${label} hostname must be a valid non-IP DNS domain`, path);
  }
  return urlStr;
}

function validateBoundedJsonTemplateValue(value: unknown, path: string, depth: number, counter: { nodes: number }): Json {
  if (depth > 8) {
    manifestInvalid('bodyTemplate exceeds maximum nesting depth of 8', path);
  }
  counter.nodes += 1;
  if (counter.nodes > 256) {
    manifestInvalid('bodyTemplate exceeds maximum node count of 256', path);
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      manifestInvalid('bodyTemplate numbers must be finite', path);
    }
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > 1024 || LONE_SURROGATE_RE.test(value)) {
      manifestInvalid('bodyTemplate strings must be valid UTF-8 of at most 1024 characters', path);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 64) {
      manifestInvalid('bodyTemplate arrays must contain at most 64 items', path);
    }
    return Object.freeze(
      value.map((item, idx) => validateBoundedJsonTemplateValue(item, `${path}/${idx}`, depth + 1, counter)),
    ) as unknown as Json;
  }
  if (isPlainObjectRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length > 32) {
      manifestInvalid('bodyTemplate objects must contain at most 32 properties', path);
    }
    const out: Record<string, Json> = Object.create(null) as Record<string, Json>;
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || k.length === 0 || k.length > 64) {
        manifestInvalid(`invalid bodyTemplate key "${k}"`, `${path}/${k}`);
      }
      out[k] = validateBoundedJsonTemplateValue(v, `${path}/${k}`, depth + 1, counter);
    }
    return Object.freeze(out);
  }
  manifestInvalid('bodyTemplate contains an unsupported value', path);
}

function validateWebSearchApiKeyEnv(
  value: unknown,
  path: string,
  forbiddenExtraEnvs: ReadonlySet<string>,
): string {
  const envName = requireString(value, path, 1, 64);
  if (!COMMAND_ENV_NAME_PATTERN.test(envName)) {
    manifestInvalid(`invalid spec.web.search.apiKeyEnv "${envName}"`, path);
  }
  if (
    RESERVED_COMMAND_ENV_NAMES.has(envName)
    || FORBIDDEN_WEB_SEARCH_API_KEY_ENV_PREFIXES.some(prefix => envName.startsWith(prefix))
    || forbiddenExtraEnvs.has(envName)
  ) {
    manifestInvalid(
      `spec.web.search.apiKeyEnv "${envName}" must not reference a reserved, provider, decision, model, or host credential environment variable`,
      path,
    );
  }
  return envName;
}

export function validateWebDeclaration(
  value: unknown,
  path: string,
  forbiddenSearchApiKeyEnvs: ReadonlySet<string> = new Set(),
): TaskpackWebDeclaration {
  const rawWeb = requireObject(value, path, ['fetch', 'search']);

  let fetchDecl: TaskpackWebFetchDeclaration | undefined;
  if (rawWeb['fetch'] !== undefined) {
    const fPath = `${path}/fetch`;
    const rawFetch = requireObject(rawWeb['fetch'], fPath, [
      'enabled', 'allowedDomains', 'maxBytes', 'maxCallsPerRun', 'timeoutSeconds',
    ]);
    const enabled = requireBoolean(rawFetch['enabled'], `${fPath}/enabled`);
    const allowedDomains = rawFetch['allowedDomains'] === undefined
      ? (enabled ? manifestInvalid('spec.web.fetch.allowedDomains is required when enabled is true', `${fPath}/allowedDomains`) : Object.freeze([]))
      : validateWebDomainList(rawFetch['allowedDomains'], `${fPath}/allowedDomains`, enabled ? 1 : 0);
    const maxBytes = rawFetch['maxBytes'] === undefined
      ? undefined
      : requireSafeIntInRange(rawFetch['maxBytes'], `${fPath}/maxBytes`, 1_024, MAX_SSRF_RESPONSE_BYTES);
    const maxCallsPerRun = rawFetch['maxCallsPerRun'] === undefined
      ? undefined
      : requireSafeIntInRange(rawFetch['maxCallsPerRun'], `${fPath}/maxCallsPerRun`, 1, 128);
    const timeoutSeconds = rawFetch['timeoutSeconds'] === undefined
      ? undefined
      : requireSafeIntInRange(rawFetch['timeoutSeconds'], `${fPath}/timeoutSeconds`, 1, 60);
    fetchDecl = Object.freeze({
      enabled,
      allowedDomains,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(maxCallsPerRun === undefined ? {} : { maxCallsPerRun }),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    });
  }

  let searchDecl: TaskpackWebSearchDeclaration | undefined;
  if (rawWeb['search'] !== undefined) {
    const sPath = `${path}/search`;
    const rawSearch = requireObject(rawWeb['search'], sPath, [
      'enabled', 'provider', 'endpointUrl', 'method', 'queryParam', 'bodyTemplate',
      'resultPointer', 'apiKeyEnv', 'authHeader', 'allowedDomains',
      'maxResults', 'maxCallsPerRun', 'timeoutSeconds',
    ]);
    const enabled = requireBoolean(rawSearch['enabled'], `${sPath}/enabled`);
    const provider = rawSearch['provider'] === undefined
      ? (enabled ? manifestInvalid('spec.web.search.provider is required when enabled is true', `${sPath}/provider`) : 'custom-http')
      : requireString(rawSearch['provider'], `${sPath}/provider`, 1, 32);
    if (provider !== 'custom-http') {
      manifestInvalid('spec.web.search.provider must be "custom-http"', `${sPath}/provider`);
    }
    const endpointUrl = rawSearch['endpointUrl'] === undefined
      ? (enabled ? manifestInvalid('spec.web.search.endpointUrl is required when enabled is true', `${sPath}/endpointUrl`) : '')
      : validateHttpsEndpointUrl(
          rawSearch['endpointUrl'],
          `${sPath}/endpointUrl`,
          'spec.web.search.endpointUrl',
          true,
        );
    let method: 'GET' | 'POST' | undefined;
    if (rawSearch['method'] !== undefined) {
      const m = requireString(rawSearch['method'], `${sPath}/method`, 1, 8);
      if (m !== 'GET' && m !== 'POST') {
        manifestInvalid('spec.web.search.method must be "GET" or "POST"', `${sPath}/method`);
      }
      method = m;
    }
    let queryParam: string | undefined;
    if (rawSearch['queryParam'] !== undefined) {
      const qp = requireString(rawSearch['queryParam'], `${sPath}/queryParam`, 1, 64);
      if (!WEB_QUERY_PARAM_PATTERN.test(qp)) {
        manifestInvalid(`invalid spec.web.search.queryParam "${qp}"`, `${sPath}/queryParam`);
      }
      queryParam = qp;
    }
    let bodyTemplate: Readonly<Record<string, Json>> | undefined;
    if (rawSearch['bodyTemplate'] !== undefined) {
      if (!isPlainObjectRecord(rawSearch['bodyTemplate'])) {
        manifestInvalid('spec.web.search.bodyTemplate must be a plain object', `${sPath}/bodyTemplate`);
      }
      bodyTemplate = validateBoundedJsonTemplateValue(
        rawSearch['bodyTemplate'],
        `${sPath}/bodyTemplate`,
        0,
        { nodes: 0 },
      ) as Readonly<Record<string, Json>>;
    }
    let resultPointer = '';
    if (rawSearch['resultPointer'] === undefined) {
      if (enabled) {
        manifestInvalid('spec.web.search.resultPointer is required when enabled is true', `${sPath}/resultPointer`);
      }
    } else {
      validateRfc6901JsonPointer(rawSearch['resultPointer'], `${sPath}/resultPointer`);
      resultPointer = rawSearch['resultPointer'] as string;
    }
    const apiKeyEnv = rawSearch['apiKeyEnv'] === undefined
      ? undefined
      : validateWebSearchApiKeyEnv(rawSearch['apiKeyEnv'], `${sPath}/apiKeyEnv`, forbiddenSearchApiKeyEnvs);
    let authHeader: string | undefined;
    if (rawSearch['authHeader'] !== undefined) {
      const hdr = requireString(rawSearch['authHeader'], `${sPath}/authHeader`, 1, 64);
      if (!HTTP_HEADER_NAME_PATTERN.test(hdr) || FORBIDDEN_WEB_SEARCH_AUTH_HEADERS.has(hdr.toLowerCase())) {
        manifestInvalid(`invalid spec.web.search.authHeader "${hdr}"`, `${sPath}/authHeader`);
      }
      authHeader = hdr;
    }
    const allowedDomains = rawSearch['allowedDomains'] === undefined
      ? undefined
      : validateWebDomainList(rawSearch['allowedDomains'], `${sPath}/allowedDomains`, 0);
    const maxResults = rawSearch['maxResults'] === undefined
      ? undefined
      : requireSafeIntInRange(rawSearch['maxResults'], `${sPath}/maxResults`, 1, 20);
    const maxCallsPerRun = rawSearch['maxCallsPerRun'] === undefined
      ? undefined
      : requireSafeIntInRange(rawSearch['maxCallsPerRun'], `${sPath}/maxCallsPerRun`, 1, 64);
    const timeoutSeconds = rawSearch['timeoutSeconds'] === undefined
      ? undefined
      : requireSafeIntInRange(rawSearch['timeoutSeconds'], `${sPath}/timeoutSeconds`, 1, 60);
    searchDecl = Object.freeze({
      enabled,
      provider: 'custom-http' as const,
      endpointUrl,
      ...(method === undefined ? {} : { method }),
      ...(queryParam === undefined ? {} : { queryParam }),
      ...(bodyTemplate === undefined ? {} : { bodyTemplate }),
      resultPointer,
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      ...(authHeader === undefined ? {} : { authHeader }),
      ...(allowedDomains === undefined ? {} : { allowedDomains }),
      ...(maxResults === undefined ? {} : { maxResults }),
      ...(maxCallsPerRun === undefined ? {} : { maxCallsPerRun }),
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    });
  }

  return Object.freeze({
    ...(fetchDecl === undefined ? {} : { fetch: fetchDecl }),
    ...(searchDecl === undefined ? {} : { search: searchDecl }),
  });
}

function validateExtractTableColumns(value: unknown, path: string): readonly TableColumnSelector[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    manifestInvalid('extract.columns must contain 1..32 entries', path);
  }
  const out: TableColumnSelector[] = [];
  for (const [idx, entry] of value.entries()) {
    const ePath = `${path}/${idx}`;
    if (typeof entry === 'number') {
      if (!Number.isSafeInteger(entry) || entry < 0 || entry > 127) {
        manifestInvalid('numeric extract.columns selector must be an integer in 0..127', ePath);
      }
      out.push(entry);
    } else if (typeof entry === 'string') {
      const col = requireString(entry, ePath, 1, 128);
      if (col.trim().length === 0) {
        manifestInvalid('string extract.columns selector must not be blank', ePath);
      }
      out.push(col);
    } else {
      manifestInvalid('extract.columns entries must be non-empty strings or non-negative integers', ePath);
    }
  }
  return Object.freeze(out);
}

/** Validate a reusable upstream `extract` block matching `@loopwright/agent-pi/web`. */
export function validateExtractSpec(value: unknown, path: string): TaskpackUpstreamExtractSpec {
  if (!isPlainObjectRecord(value)) {
    manifestInvalid('extract must be an object', path);
  }
  if (Object.hasOwn(value, 'selector') && value['selector'] !== undefined) {
    manifestInvalid(
      'extract.selector is not supported by the deterministic extractor; use afterHeading, headerContains, or columns',
      `${path}/selector`,
    );
  }
  const modeText = requireString(value['mode'], `${path}/mode`, 1, 32);
  const parseBounds = (raw: Record<string, unknown>): {
    readonly maxTokens?: number;
    readonly maxTokenBytes?: number;
  } => {
    const maxTokens = raw['maxTokens'] === undefined
      ? undefined
      : requireSafeIntInRange(raw['maxTokens'], `${path}/maxTokens`, 1, MAX_CANONICAL_TOKENS);
    const maxTokenBytes = raw['maxTokenBytes'] === undefined
      ? undefined
      : requireSafeIntInRange(raw['maxTokenBytes'], `${path}/maxTokenBytes`, 16, MAX_CANONICAL_TOKEN_BYTES);
    return {
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(maxTokenBytes === undefined ? {} : { maxTokenBytes }),
    };
  };

  switch (modeText) {
    case 'raw':
    case 'html-text':
    case 'rss-atom': {
      const raw = requireObject(value, path, ['mode', 'maxTokens', 'maxTokenBytes']);
      return Object.freeze({ mode: modeText, ...parseBounds(raw) });
    }
    case 'section': {
      const raw = requireObject(value, path, ['mode', 'heading', 'includeSubheadings', 'maxTokens', 'maxTokenBytes']);
      const heading = requireString(raw['heading'], `${path}/heading`, 1, 256);
      if (heading.trim().length === 0) {
        manifestInvalid('extract.heading must not be blank', `${path}/heading`);
      }
      const includeSubheadings = raw['includeSubheadings'] === undefined
        ? undefined
        : requireBoolean(raw['includeSubheadings'], `${path}/includeSubheadings`);
      return Object.freeze({
        mode: 'section',
        heading,
        ...(includeSubheadings === undefined ? {} : { includeSubheadings }),
        ...parseBounds(raw),
      });
    }
    case 'markdown-table':
    case 'html-table': {
      const raw = requireObject(value, path, [
        'mode', 'afterHeading', 'headerContains', 'columns', 'maxTokens', 'maxTokenBytes',
      ]);
      let afterHeading: string | undefined;
      if (raw['afterHeading'] !== undefined) {
        afterHeading = requireString(raw['afterHeading'], `${path}/afterHeading`, 1, 256);
        if (afterHeading.trim().length === 0) {
          manifestInvalid('extract.afterHeading must not be blank', `${path}/afterHeading`);
        }
      }
      let headerContains: readonly string[] | undefined;
      if (raw['headerContains'] !== undefined) {
        const list = requireStringList(raw['headerContains'], `${path}/headerContains`, 1, 16);
        for (const [idx, item] of list.entries()) {
          if (item.trim().length === 0 || item.length > 128) {
            manifestInvalid('extract.headerContains entries must be non-blank strings of 1..128 chars', `${path}/headerContains/${idx}`);
          }
        }
        headerContains = list;
      }
      const columns = raw['columns'] === undefined
        ? undefined
        : validateExtractTableColumns(raw['columns'], `${path}/columns`);
      return Object.freeze({
        mode: modeText,
        ...(afterHeading === undefined ? {} : { afterHeading }),
        ...(headerContains === undefined ? {} : { headerContains }),
        ...(columns === undefined ? {} : { columns }),
        ...parseBounds(raw),
      });
    }
    case 'regex-all': {
      const raw = requireObject(value, path, [
        'mode', 'pattern', 'flags', 'group', 'timeoutMs', 'maxTokens', 'maxTokenBytes',
      ]);
      const pattern = requireString(raw['pattern'], `${path}/pattern`, 1, 512);
      const flags = raw['flags'] === undefined
        ? undefined
        : requireString(raw['flags'], `${path}/flags`, 1, 4);
      const group = raw['group'] === undefined
        ? undefined
        : requireSafeIntInRange(raw['group'], `${path}/group`, 0, 16);
      const timeoutMs = raw['timeoutMs'] === undefined
        ? undefined
        : requireSafeIntInRange(raw['timeoutMs'], `${path}/timeoutMs`, 10, MAX_REGEX_WORKER_TIMEOUT_MS);
      try {
        validateSafeSubsetRegex(pattern, flags);
      } catch (err) {
        const msg = err instanceof HtmlExtractError ? err.message : String(err);
        manifestInvalid(`invalid extract.pattern: ${msg}`, `${path}/pattern`);
      }
      return Object.freeze({
        mode: 'regex-all',
        pattern,
        ...(flags === undefined ? {} : { flags }),
        ...(group === undefined ? {} : { group }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...parseBounds(raw),
      });
    }
    default:
      manifestInvalid(`unsupported extract.mode "${modeText}"`, `${path}/mode`);
  }
}

function validateUpstreamGitRef(value: unknown, path: string): string {
  const ref = requireString(value, path, 1, 256);
  if (
    !SAFE_GIT_REF_PATTERN.test(ref)
    || ref.startsWith('-')
    || ref.startsWith('/')
    || ref.endsWith('/')
    || ref.includes('..')
    || ref.includes('@{')
    || ref.includes('//')
    || ref.endsWith('.lock')
  ) {
    manifestInvalid(`invalid git ref "${ref}"`, path);
  }
  return ref;
}

export interface ValidateTaskpackManifestOptions {
  readonly policyProfile?: PolicyProfile | undefined;
  readonly requireDeclaredTrigger?: boolean | undefined;
  readonly controlRoot?: string | undefined;
  readonly manifestPath?: string | undefined;
  readonly executionMode?: 'pi' | 'delegated' | undefined;
  readonly allowLoopbackHttp?: boolean | undefined;
  readonly hostPolicy?: ExecutionHostPolicy | undefined;
  readonly enforceHostAuthority?: boolean | undefined;
  readonly githubSiblings?: readonly string[] | undefined;
  readonly extraProtectedPaths?: readonly string[] | undefined;
}

/**
 * Validate a non-root RFC 6901 JSON Pointer (`1..256` chars, `1..32` segments),
 * decode `~1` (`/`) and `~0` (`~`), and reject prototype-chain segments (`__proto__`, `constructor`, `prototype`).
 */
export function validateRfc6901JsonPointer(value: unknown, path: string): readonly string[] {
  const text = requireString(value, path, 1, 256);
  const rfc6901PointerPattern = /^(?:\/(?:[^~/]|~[01])*)+$/;
  if (!rfc6901PointerPattern.test(text)) {
    manifestInvalid(`invalid RFC 6901 JSON Pointer "${text}"`, path);
  }
  const rawSegments = text.slice(1).split('/');
  if (rawSegments.length < 1 || rawSegments.length > 32) {
    manifestInvalid('RFC 6901 JSON Pointer must contain 1..32 segments', path);
  }
  const decodedSegments = rawSegments.map(seg => {
    const decoded = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    if (FORBIDDEN_KEYS.has(decoded)) {
      manifestInvalid(`RFC 6901 JSON Pointer must not reference forbidden property "${decoded}"`, path);
    }
    return decoded;
  });
  return Object.freeze(decodedSegments);
}

/**
 * True when two `headBranchPrefix` values on the same `targetBranch` collide (either one is a
 * string prefix of the other or one stripped Git ref path covers the other).
 */
export function headBranchPrefixesCollide(prefixA: string, prefixB: string): boolean {
  if (prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA)) {
    return true;
  }
  const stripA = prefixA.replace(/\/+$/, '');
  const stripB = prefixB.replace(/\/+$/, '');
  return stripA.length === 0 || stripB.length === 0 || pathCoveredBy(stripA, stripB) || pathCoveredBy(stripB, stripA);
}

/** True when a `writable` scope pattern could overlap a mandatory protected path or subtree. */
export function writableOverlapsMandatoryProtected(
  writablePattern: string,
  protectedEntry: string,
  allowWorkflowWrites = false,
  isBuiltInProtected = false,
): boolean {
  return writableEntryOverlapsProtected(writablePattern, protectedEntry, allowWorkflowWrites, isBuiltInProtected);
}

export interface ManifestControlPlanePathsSummary {
  readonly controlRoot: string;
  readonly manifestPath?: string | undefined;
  readonly carvedOutProposalPath?: string | undefined;
  readonly explicitWithoutControlRoot: readonly string[];
  readonly compactMandatoryPaths: readonly string[];
}

/**
 * Collect mandatory control-plane paths declared by a validated domain manifest (excluding user
 * `spec.scope.protected` exclusions so peer domains can still own disjoint writable trees).
 */
export function collectManifestControlPlanePaths(
  manifest: TaskpackManifest | TaskpackV2Manifest,
  options: EffectiveProtectedPathsOptions = {},
): ManifestControlPlanePathsSummary {
  const policyProfile = resolvePolicyProfile(options.policyProfile, undefined);
  const controlRoot = options.controlRoot ?? manifest.controlRoot ?? '.loopwright';
  const manifestPath = options.manifestPath ?? manifest.manifestPath;
  const allowWorkflowWrites = policyProfile === 'github' && options.allowWorkflowWrites === true;
  const instructions = extractTaskpackResourcePaths(options.instructions ?? [
    ...(manifest.spec.instructions ?? []),
    ...(manifest.spec.roles ?? []).flatMap(role => role.instructions ?? []),
  ]);
  const skills = extractTaskpackResourcePaths(options.skills ?? [
    ...(manifest.spec.skills ?? []),
    ...(manifest.spec.roles ?? []).flatMap(role => role.skills ?? []),
  ]);
  const preflightScript = options.preflightScript ?? manifest.spec.preflight?.script;
  const sliceScript = options.sliceScript ?? (manifest.spec.outputs?.slices?.kind === 'script' ? manifest.spec.outputs.slices.script : undefined);
  const digestsLockfile = options.digestsLockfile ?? manifest.spec.execution?.digests.lockfile;
  const commandScripts = options.commandScripts ?? manifest.spec.verification.localChecks
    .filter(c => c.implementation === 'command.v1')
    .map(c => c.parameters?.['script'])
    .filter((s): s is string => typeof s === 'string' && s.length > 0);
  const toolchainPaths = options.toolchainPaths ?? manifest.spec.verification.localChecks
    .flatMap(c => (
      c.implementation === 'command.v1' && Array.isArray(c.parameters?.['toolchainPaths'])
        ? c.parameters['toolchainPaths'].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && !entry.startsWith('/'))
        : []
    ));
  const proposalPath = options.proposalPath ?? manifest.spec.proposal?.path;
  const effectiveOpts: EffectiveProtectedPathsOptions = {
    ...options,
    policyProfile,
    controlRoot,
    manifestPath,
    digestsLockfile,
    instructions: instructions.length > 0 ? instructions : undefined,
    skills: skills.length > 0 ? skills : undefined,
    preflightScript,
    sliceScript,
    commandScripts: commandScripts.length > 0 ? commandScripts : undefined,
    toolchainPaths: toolchainPaths.length > 0 ? toolchainPaths : undefined,
    proposalPath,
    allowWorkflowWrites,
  };
  const explicitWithManifest = explicitProtectedPathsWithoutControlRoot(manifest.spec.scope.protected, effectiveOpts);
  const explicitWithoutControlRoot = explicitProtectedPathsWithoutControlRoot([], effectiveOpts);
  const carvedOut = canCarveOutControlRootProposal(proposalPath, controlRoot, explicitWithManifest)
    && isControlRootProposalWritableAllowed(proposalPath, manifest.spec.scope.writable, controlRoot, explicitWithManifest);

  const compact = new Set<string>([
    ...automationPathsFor(policyProfile, allowWorkflowWrites),
    controlRoot,
  ]);
  if (manifestPath !== undefined) compact.add(manifestPath);
  if (digestsLockfile !== undefined && !pathCoveredBy(digestsLockfile, controlRoot)) {
    compact.add(digestsLockfile);
  }
  for (const instruction of instructions) compact.add(instruction);
  for (const skill of skills) compact.add(skill);
  if (preflightScript !== undefined && !pathCoveredBy(preflightScript, controlRoot)) {
    compact.add(preflightScript);
  }
  if (sliceScript !== undefined && !pathCoveredBy(sliceScript, controlRoot)) {
    compact.add(sliceScript);
  }
  for (const script of commandScripts) {
    if (!pathCoveredBy(script, controlRoot)) compact.add(script);
    const parentDir = commandScriptOutsideParentDir(script, controlRoot);
    if (parentDir !== undefined) compact.add(parentDir);
  }
  for (const entry of toolchainPaths) {
    if (!entry.startsWith('/') && !pathCoveredBy(entry, controlRoot)) compact.add(entry);
  }
  if (policyProfile === 'github' && allowWorkflowWrites && options.githubSiblings !== undefined) {
    for (const sibling of options.githubSiblings) {
      if (!isWorkflowSubpathCaseInsensitive(sibling)) compact.add(sibling);
    }
  }

  return Object.freeze({
    controlRoot,
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    ...(carvedOut && proposalPath !== undefined ? { carvedOutProposalPath: proposalPath } : {}),
    explicitWithoutControlRoot,
    compactMandatoryPaths: Object.freeze([...compact]),
  });
}

function isValidCredentialRef(value: string): boolean {
  return value.length <= 64 && (IDENTIFIER_PATTERN.test(value) || COMMAND_ENV_NAME_PATTERN.test(value));
}

const RESOURCE_EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*$/;
const RULE_FAILURE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const RESOURCE_ACTIVATION_PHASES: readonly ResourceActivationPhase[] = Object.freeze([
  'author',
  'review',
  'repair',
  'rework',
]);

function validateResourceActivationRule(raw: unknown, path: string): ResourceActivationRule {
  const rec = requireObject(raw, path, [
    'changedPaths',
    'extensions',
    'phases',
    'failedChecks',
    'failureCodes',
  ]);
  const out: {
    changedPaths?: readonly string[];
    extensions?: readonly string[];
    phases?: readonly ResourceActivationPhase[];
    failedChecks?: readonly string[];
    failureCodes?: readonly string[];
  } = {};

  if (Object.hasOwn(rec, 'changedPaths') && rec['changedPaths'] !== undefined) {
    const rawPatterns = requireStringList(rec['changedPaths'], `${path}/changedPaths`, 1, LIMITS.ruleChangedPaths);
    const validated: string[] = [];
    for (const [idx, item] of rawPatterns.entries()) {
      const itemPath = `${path}/changedPaths/${idx}`;
      if (item.length === 0 || item.length > LIMITS.path) {
        manifestInvalid(`changedPaths entry must be 1..${LIMITS.path} characters`, itemPath);
      }
      const checked = validateScopePattern(item);
      if (!checked.ok) {
        manifestInvalid(`invalid changedPaths pattern "${item}": ${checked.errors[0]?.code ?? 'PATTERN_UNSUPPORTED'}`, itemPath);
      }
      validated.push(checked.value);
    }
    out.changedPaths = Object.freeze(validated);
  }

  if (Object.hasOwn(rec, 'extensions') && rec['extensions'] !== undefined) {
    const rawExts = requireStringList(rec['extensions'], `${path}/extensions`, 1, LIMITS.ruleExtensions);
    const validated: string[] = [];
    for (const [idx, item] of rawExts.entries()) {
      const itemPath = `${path}/extensions/${idx}`;
      if (item.length < 2 || item.length > LIMITS.ruleExtension || !RESOURCE_EXTENSION_PATTERN.test(item)) {
        manifestInvalid(`invalid extension "${item}" (expected lowercase ".ext" suffix of 2..${LIMITS.ruleExtension} characters)`, itemPath);
      }
      validated.push(item);
    }
    out.extensions = Object.freeze(validated);
  }

  if (Object.hasOwn(rec, 'phases') && rec['phases'] !== undefined) {
    const rawPhases = requireStringList(rec['phases'], `${path}/phases`, 1, LIMITS.rulePhases);
    const validated: ResourceActivationPhase[] = [];
    for (const [idx, item] of rawPhases.entries()) {
      const itemPath = `${path}/phases/${idx}`;
      if (!(RESOURCE_ACTIVATION_PHASES as readonly string[]).includes(item)) {
        manifestInvalid(`unsupported activation phase "${item}" (expected one of ${RESOURCE_ACTIVATION_PHASES.join(', ')})`, itemPath);
      }
      validated.push(item as ResourceActivationPhase);
    }
    out.phases = Object.freeze(validated);
  }

  if (Object.hasOwn(rec, 'failedChecks') && rec['failedChecks'] !== undefined) {
    const rawChecks = requireStringList(rec['failedChecks'], `${path}/failedChecks`, 1, LIMITS.ruleFailedChecks);
    const validated: string[] = [];
    for (const [idx, item] of rawChecks.entries()) {
      validated.push(requireIdentifier(item, `${path}/failedChecks/${idx}`));
    }
    out.failedChecks = Object.freeze(validated);
  }

  if (Object.hasOwn(rec, 'failureCodes') && rec['failureCodes'] !== undefined) {
    const rawCodes = requireStringList(rec['failureCodes'], `${path}/failureCodes`, 1, LIMITS.ruleFailureCodes);
    const validated: string[] = [];
    for (const [idx, item] of rawCodes.entries()) {
      const itemPath = `${path}/failureCodes/${idx}`;
      if (item.length < 1 || item.length > LIMITS.ruleFailureCode || !RULE_FAILURE_CODE_PATTERN.test(item)) {
        manifestInvalid(`invalid failure code "${item}"`, itemPath);
      }
      validated.push(item);
    }
    out.failureCodes = Object.freeze(validated);
  }

  if (
    out.changedPaths === undefined
    && out.extensions === undefined
    && out.phases === undefined
    && out.failedChecks === undefined
    && out.failureCodes === undefined
  ) {
    manifestInvalid('conditional "when" rule must specify at least one predicate', path);
  }

  return Object.freeze(out);
}

function validateResourceEntry(value: unknown, path: string): TaskpackResourceEntry {
  if (typeof value === 'string') {
    return normalizeRelativePath(value, path);
  }
  const rec = requireObject(value, path, ['path', 'when']);
  if (!Object.hasOwn(rec, 'path')) {
    manifestInvalid('resource entry object requires "path"', `${path}/path`);
  }
  const normalizedPath = normalizeRelativePath(rec['path'], `${path}/path`);
  if (!Object.hasOwn(rec, 'when') || rec['when'] === undefined) {
    return normalizedPath;
  }
  const when = validateResourceActivationRule(rec['when'], `${path}/when`);
  return Object.freeze({ path: normalizedPath, when });
}

function validateResourceEntryOrList(
  value: unknown,
  path: string,
): readonly TaskpackResourceEntry[] {
  if (typeof value === 'string' || isPlainObjectRecord(value)) {
    return Object.freeze([validateResourceEntry(value, path)]);
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    manifestInvalid('expected a resource path/object or an array of 1..16 resource entries', path);
  }
  const seenPaths = new Set<string>();
  const entries: TaskpackResourceEntry[] = [];
  for (const [idx, item] of value.entries()) {
    const itemPath = `${path}/${idx}`;
    const parsed = validateResourceEntry(item, itemPath);
    const normalizedPath = resolveTaskpackResourcePath(parsed);
    if (seenPaths.has(normalizedPath)) {
      manifestInvalid('duplicate list entry', path);
    }
    seenPaths.add(normalizedPath);
    entries.push(parsed);
  }
  return Object.freeze(entries);
}

function validateHandoffHeading(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > HANDOFF_LIMITS.maxHeadingChars) {
    manifestInvalid(`handoff heading must be a string of 1..${HANDOFF_LIMITS.maxHeadingChars} characters`, path);
  }
  if (/[\r\n\0\p{C}]/u.test(value) || value.trim().length === 0) {
    manifestInvalid('handoff heading must be a non-empty single-line string without control characters', path);
  }
  const trimmed = value.trim();
  const headingBody = /^(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(trimmed)?.[2] ?? trimmed;
  const cleaned = headingBody.replace(/[ \t]+$/, '');
  const title = /^#+$/.test(cleaned) ? '' : cleaned.replace(/[ \t]+#+$/, '').trim();
  if (title.length === 0) {
    manifestInvalid('handoff heading must contain non-empty heading text', path);
  }
  return value;
}

function validateHandoffJsonPointer(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length > HANDOFF_LIMITS.maxPointerChars) {
    manifestInvalid(`handoff JSON pointer must be a string of 0..${HANDOFF_LIMITS.maxPointerChars} characters`, path);
  }
  if (/[\0\r\n\p{C}]/u.test(value)) {
    manifestInvalid('handoff JSON pointer contains forbidden control characters', path);
  }
  if (value === '') return value;
  if (!value.startsWith('/')) {
    manifestInvalid(`invalid RFC 6901 JSON Pointer "${value}"`, path);
  }
  const rawSegments = value.slice(1).split('/');
  if (rawSegments.length > LIMITS.segments) {
    manifestInvalid(`handoff JSON pointer exceeds ${LIMITS.segments} segments`, path);
  }
  for (const segment of rawSegments) {
    let decoded = '';
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i]!;
      if (ch === '~') {
        const next = segment[i + 1];
        if (next === '0') {
          decoded += '~';
          i += 1;
        } else if (next === '1') {
          decoded += '/';
          i += 1;
        } else {
          manifestInvalid(`invalid RFC 6901 escape in JSON Pointer "${value}"`, path);
        }
      } else {
        decoded += ch;
      }
    }
    if (FORBIDDEN_KEYS.has(decoded)) {
      manifestInvalid(`handoff JSON pointer must not reference forbidden property "${decoded}"`, path);
    }
  }
  return value;
}

function validateHandoffSelectors(raw: unknown, path: string): readonly StepHandoffSelector[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > HANDOFF_LIMITS.maxPerStep) {
    manifestInvalid(`handoffs must contain 1..${HANDOFF_LIMITS.maxPerStep} selectors`, path);
  }
  const seenIds = new Set<string>();
  const selectors: StepHandoffSelector[] = [];
  let aggregateBytes = 0;

  for (const [idx, item] of raw.entries()) {
    const itemPath = `${path}/${idx}`;
    const rec = requireObject(item, itemPath, ['id', 'fromStep', 'source', 'select', 'maxBytes', 'required']);

    let id: string | undefined;
    if (Object.hasOwn(rec, 'id') && rec['id'] !== undefined) {
      id = requireIdentifier(rec['id'], `${itemPath}/id`);
    }
    const effectiveId = id ?? `handoff-${idx + 1}`;
    if (seenIds.has(effectiveId)) {
      manifestInvalid(`duplicate handoff selector id "${effectiveId}"`, `${itemPath}/id`);
    }
    seenIds.add(effectiveId);

    if (!Object.hasOwn(rec, 'fromStep')) {
      manifestInvalid('handoff selector requires "fromStep"', `${itemPath}/fromStep`);
    }
    const fromStep = requireIdentifier(rec['fromStep'], `${itemPath}/fromStep`);

    if (!Object.hasOwn(rec, 'source')) {
      manifestInvalid('handoff selector requires "source"', `${itemPath}/source`);
    }
    const rawSource = rec['source'];
    if (!isPlainObjectRecord(rawSource)) {
      manifestInvalid('handoff source must be an object', `${itemPath}/source`);
    }
    if (!Object.hasOwn(rawSource, 'kind') || typeof rawSource['kind'] !== 'string') {
      manifestInvalid('handoff source requires string "kind"', `${itemPath}/source/kind`);
    }
    let source: StepHandoffSource;
    const sourceKind = rawSource['kind'];
    if (sourceKind === 'artifact') {
      const artifactSrc = requireObject(rawSource, `${itemPath}/source`, ['kind', 'path']);
      if (!Object.hasOwn(artifactSrc, 'path') || typeof artifactSrc['path'] !== 'string') {
        manifestInvalid('artifact handoff source requires string "path"', `${itemPath}/source/path`);
      }
      const checkedPath = validateRelativePath(artifactSrc['path']);
      if (!checkedPath.ok) {
        manifestInvalid(`invalid handoff artifact path "${artifactSrc['path']}"`, `${itemPath}/source/path`);
      }
      source = Object.freeze({ kind: 'artifact' as const, path: checkedPath.value });
    } else if (sourceKind === 'submission') {
      requireObject(rawSource, `${itemPath}/source`, ['kind']);
      source = Object.freeze({ kind: 'submission' as const });
    } else if (sourceKind === 'verdict') {
      requireObject(rawSource, `${itemPath}/source`, ['kind']);
      source = Object.freeze({ kind: 'verdict' as const });
    } else {
      manifestInvalid(`unsupported handoff source kind "${sourceKind}"`, `${itemPath}/source/kind`);
    }

    if (!Object.hasOwn(rec, 'select')) {
      manifestInvalid('handoff selector requires "select"', `${itemPath}/select`);
    }
    const rawSelect = rec['select'];
    if (!isPlainObjectRecord(rawSelect)) {
      manifestInvalid('handoff select must be an object', `${itemPath}/select`);
    }
    if (!Object.hasOwn(rawSelect, 'kind') || typeof rawSelect['kind'] !== 'string') {
      manifestInvalid('handoff select requires string "kind"', `${itemPath}/select/kind`);
    }
    let select: StepHandoffSelect;
    const selectKind = rawSelect['kind'];
    if (selectKind === 'markdown_heading') {
      const mdSelect = requireObject(rawSelect, `${itemPath}/select`, ['kind', 'heading', 'includeSubheadings']);
      if (!Object.hasOwn(mdSelect, 'heading')) {
        manifestInvalid('markdown_heading select requires "heading"', `${itemPath}/select/heading`);
      }
      const heading = validateHandoffHeading(mdSelect['heading'], `${itemPath}/select/heading`);
      const includeSubheadings = Object.hasOwn(mdSelect, 'includeSubheadings') && mdSelect['includeSubheadings'] !== undefined
        ? requireBoolean(mdSelect['includeSubheadings'], `${itemPath}/select/includeSubheadings`)
        : undefined;
      select = Object.freeze({
        kind: 'markdown_heading' as const,
        heading,
        ...(includeSubheadings === undefined ? {} : { includeSubheadings }),
      });
    } else if (selectKind === 'json_pointer') {
      const jpSelect = requireObject(rawSelect, `${itemPath}/select`, ['kind', 'pointers']);
      if (!Object.hasOwn(jpSelect, 'pointers') || !Array.isArray(jpSelect['pointers'])) {
        manifestInvalid(`json_pointer select requires 1..${HANDOFF_LIMITS.maxPointers} pointers`, `${itemPath}/select/pointers`);
      }
      const rawPointers = jpSelect['pointers'];
      if (rawPointers.length < 1 || rawPointers.length > HANDOFF_LIMITS.maxPointers) {
        manifestInvalid(`json_pointer select requires 1..${HANDOFF_LIMITS.maxPointers} pointers`, `${itemPath}/select/pointers`);
      }
      const seenPointers = new Set<string>();
      const pointers: string[] = [];
      for (const [pIdx, pVal] of rawPointers.entries()) {
        const ptr = validateHandoffJsonPointer(pVal, `${itemPath}/select/pointers/${pIdx}`);
        if (seenPointers.has(ptr)) {
          manifestInvalid(`duplicate handoff JSON pointer "${ptr}"`, `${itemPath}/select/pointers/${pIdx}`);
        }
        seenPointers.add(ptr);
        pointers.push(ptr);
      }
      select = Object.freeze({
        kind: 'json_pointer' as const,
        pointers: Object.freeze(pointers),
      });
    } else if (selectKind === 'full') {
      requireObject(rawSelect, `${itemPath}/select`, ['kind']);
      select = Object.freeze({ kind: 'full' as const });
    } else {
      manifestInvalid(`unsupported handoff select kind "${selectKind}"`, `${itemPath}/select/kind`);
    }

    let maxBytes: number | undefined;
    if (Object.hasOwn(rec, 'maxBytes') && rec['maxBytes'] !== undefined) {
      maxBytes = requireSafeIntInRange(
        rec['maxBytes'],
        `${itemPath}/maxBytes`,
        HANDOFF_LIMITS.minBytes,
        HANDOFF_LIMITS.maxBytes,
      );
    }
    aggregateBytes += maxBytes ?? HANDOFF_LIMITS.defaultBytes;
    if (aggregateBytes > HANDOFF_LIMITS.maxAggregateBytes) {
      manifestInvalid(
        `aggregate handoff maxBytes (${aggregateBytes}) exceeds ${HANDOFF_LIMITS.maxAggregateBytes} bytes`,
        itemPath,
      );
    }

    let required: boolean | undefined;
    if (Object.hasOwn(rec, 'required') && rec['required'] !== undefined) {
      required = requireBoolean(rec['required'], `${itemPath}/required`);
    }

    selectors.push(Object.freeze({
      ...(id === undefined ? {} : { id }),
      fromStep,
      source,
      select,
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(required === undefined ? {} : { required }),
    }));
  }

  return Object.freeze(selectors);
}

function validateToolchainPath(value: unknown, path: string): string {
  const text = requireString(value, path, 1, 512);
  if (text !== text.trim()) {
    manifestInvalid('toolchainPaths entry must not have leading or trailing whitespace', path);
  }
  if (text.includes(':') || text.includes('\\')) {
    manifestInvalid('toolchainPaths entry must not contain ":" or "\\"', path);
  }
  if (text.startsWith('/')) {
    if (text === '/') {
      manifestInvalid('toolchainPaths entry must not be root "/"', path);
    }
    const segments = text.slice(1).split('/');
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '..') {
        manifestInvalid(`toolchainPaths entry "${text}" contains forbidden segment "${segment}"`, path);
      }
    }
    return text;
  }
  return normalizeRelativePath(text, path);
}

function validateVersionPath(value: unknown, path: string): string {
  const text = requireString(value, path, 1, 256);
  if (!VERSION_PATH_PATTERN.test(text)) {
    manifestInvalid(`invalid versionPath selector "${text}"`, path);
  }
  for (const forbidden of FORBIDDEN_KEYS) {
    const segRe = new RegExp(`(?:^|[.\\['"])${forbidden}(?:$|[.\\]'"])`);
    if (segRe.test(text)) {
      manifestInvalid(`versionPath must not reference forbidden property "${forbidden}"`, path);
    }
  }
  return text;
}

function parseBaselineAlignmentObject(
  raw: unknown,
  path: string,
  errorCode: 'TASKPACK_MANIFEST_INVALID' | 'ACTION_INPUT_INVALID',
  defaults: ResolvedBaselineAlignmentConfig,
): ResolvedBaselineAlignmentConfig {
  function fail(message: string, fieldPath = path): never {
    throw new TaskpackError(errorCode, message, fieldPath);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('expected an object');
  }
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    fail('expected an object');
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      !Object.hasOwn(record, key)
      || FORBIDDEN_KEYS.has(key)
      || (key !== 'policy' && key !== 'maxConflictFiles' && key !== 'maxConflictBytes')
    ) {
      fail(`unknown field "${key}"`);
    }
  }

  let policy: BaselineAlignmentPolicy = defaults.policy;
  if (Object.hasOwn(record, 'policy') && record['policy'] !== undefined) {
    const rawPolicy = record['policy'];
    if (typeof rawPolicy !== 'string' || !(BASELINE_ALIGNMENT_POLICIES as readonly string[]).includes(rawPolicy)) {
      fail('spec.baselineAlignment.policy must be "off", "fail-fast", or "extract-context"', `${path}/policy`);
    }
    policy = rawPolicy as BaselineAlignmentPolicy;
  }

  let maxConflictFiles: number = defaults.maxConflictFiles;
  if (Object.hasOwn(record, 'maxConflictFiles') && record['maxConflictFiles'] !== undefined) {
    const rawMaxFiles = record['maxConflictFiles'];
    if (typeof rawMaxFiles !== 'number') {
      fail(
        `spec.baselineAlignment.maxConflictFiles must be an integer in [${MIN_BASELINE_MAX_CONFLICT_FILES}, ${MAX_BASELINE_MAX_CONFLICT_FILES}]`,
        `${path}/maxConflictFiles`,
      );
    }
    const numMaxFiles: number = rawMaxFiles;
    if (
      !Number.isSafeInteger(numMaxFiles)
      || Object.is(numMaxFiles, -0)
      || numMaxFiles < MIN_BASELINE_MAX_CONFLICT_FILES
      || numMaxFiles > MAX_BASELINE_MAX_CONFLICT_FILES
    ) {
      fail(
        `spec.baselineAlignment.maxConflictFiles must be an integer in [${MIN_BASELINE_MAX_CONFLICT_FILES}, ${MAX_BASELINE_MAX_CONFLICT_FILES}]`,
        `${path}/maxConflictFiles`,
      );
    }
    maxConflictFiles = numMaxFiles;
  }

  let maxConflictBytes: number = defaults.maxConflictBytes;
  if (Object.hasOwn(record, 'maxConflictBytes') && record['maxConflictBytes'] !== undefined) {
    const rawMaxBytes = record['maxConflictBytes'];
    if (typeof rawMaxBytes !== 'number') {
      fail(
        `spec.baselineAlignment.maxConflictBytes must be an integer in [${MIN_BASELINE_MAX_CONFLICT_BYTES}, ${MAX_BASELINE_MAX_CONFLICT_BYTES}]`,
        `${path}/maxConflictBytes`,
      );
    }
    const numMaxBytes: number = rawMaxBytes;
    if (
      !Number.isSafeInteger(numMaxBytes)
      || Object.is(numMaxBytes, -0)
      || numMaxBytes < MIN_BASELINE_MAX_CONFLICT_BYTES
      || numMaxBytes > MAX_BASELINE_MAX_CONFLICT_BYTES
    ) {
      fail(
        `spec.baselineAlignment.maxConflictBytes must be an integer in [${MIN_BASELINE_MAX_CONFLICT_BYTES}, ${MAX_BASELINE_MAX_CONFLICT_BYTES}]`,
        `${path}/maxConflictBytes`,
      );
    }
    maxConflictBytes = numMaxBytes;
  }

  return Object.freeze({ policy, maxConflictFiles, maxConflictBytes });
}

/** Validate `spec.baselineAlignment` (`off | fail-fast | extract-context`, file/byte bounds, null-prototype-safe closed keys). */
export function validateBaselineAlignmentDeclaration(
  raw: unknown,
  path = '/spec/baselineAlignment',
): ResolvedBaselineAlignmentConfig {
  return parseBaselineAlignmentObject(raw, path, 'TASKPACK_MANIFEST_INVALID', {
    policy: DEFAULT_BASELINE_ALIGNMENT_POLICY,
    maxConflictFiles: DEFAULT_BASELINE_MAX_CONFLICT_FILES,
    maxConflictBytes: DEFAULT_BASELINE_MAX_CONFLICT_BYTES,
  });
}

/** Parse a CLI/Action runtime baseline alignment policy string (`off | fail-fast | extract-context`). */
export function parseBaselineAlignmentPolicy(
  raw: unknown,
  path = '/baselineAlignment',
): BaselineAlignmentPolicy {
  if (typeof raw !== 'string' || !(BASELINE_ALIGNMENT_POLICIES as readonly string[]).includes(raw)) {
    throw new TaskpackError(
      'ACTION_INPUT_INVALID',
      'baselineAlignment policy must be "off", "fail-fast", or "extract-context"',
      path,
    );
  }
  return raw as BaselineAlignmentPolicy;
}

/** Resolve effective `ResolvedBaselineAlignmentConfig` from manifest declaration plus optional CLI/Action runtime override. */
export function resolveBaselineAlignmentConfig(
  manifestConfig?: BaselineAlignmentConfig | undefined,
  override?: BaselineAlignmentOverride | undefined,
): ResolvedBaselineAlignmentConfig {
  const base: ResolvedBaselineAlignmentConfig = manifestConfig !== undefined
    ? validateBaselineAlignmentDeclaration(manifestConfig, '/spec/baselineAlignment')
    : Object.freeze({
      policy: DEFAULT_BASELINE_ALIGNMENT_POLICY,
      maxConflictFiles: DEFAULT_BASELINE_MAX_CONFLICT_FILES,
      maxConflictBytes: DEFAULT_BASELINE_MAX_CONFLICT_BYTES,
    });
  if (override === undefined) {
    return base;
  }
  if (typeof override === 'string') {
    const policy = parseBaselineAlignmentPolicy(override, '/baselineAlignment');
    return Object.freeze({
      policy,
      maxConflictFiles: base.maxConflictFiles,
      maxConflictBytes: base.maxConflictBytes,
    });
  }
  return parseBaselineAlignmentObject(override, '/baselineAlignment', 'ACTION_INPUT_INVALID', base);
}

function validateExecutionSection(
  rawExecution: unknown,
  controlRoot: string,
): TaskpackExecutionDeclaration {
  const exec = requireObject(rawExecution, '/spec/execution', ['mode', 'capabilities', 'digests']);
  let mode: TaskpackExecutionMode = 'strict';
  if (exec['mode'] !== undefined) {
    const modeStr = requireString(exec['mode'], '/spec/execution/mode', 1, 16);
    if (modeStr !== 'strict' && modeStr !== 'privileged') {
      manifestInvalid('spec.execution.mode must be "strict" or "privileged"', '/spec/execution/mode');
    }
    mode = modeStr;
  }
  const overrides: {
    allowHostEnv?: boolean;
    allowHostPath?: boolean;
    mountReadOnlyGit?: boolean;
    allowCheckNetwork?: boolean;
    allowWorkflowWrites?: boolean;
    allowAgentNetwork?: boolean;
    allowUnisolatedWeb?: boolean;
  } = {};
  if (exec['capabilities'] !== undefined) {
    const rawCaps = requireObject(exec['capabilities'], '/spec/execution/capabilities', [
      'allowHostEnv', 'allowHostPath', 'mountReadOnlyGit',
      'allowCheckNetwork', 'allowWorkflowWrites', 'allowAgentNetwork', 'allowUnisolatedWeb',
    ]);
    if (rawCaps['allowHostEnv'] !== undefined) overrides.allowHostEnv = requireBoolean(rawCaps['allowHostEnv'], '/spec/execution/capabilities/allowHostEnv');
    if (rawCaps['allowHostPath'] !== undefined) overrides.allowHostPath = requireBoolean(rawCaps['allowHostPath'], '/spec/execution/capabilities/allowHostPath');
    if (rawCaps['mountReadOnlyGit'] !== undefined) overrides.mountReadOnlyGit = requireBoolean(rawCaps['mountReadOnlyGit'], '/spec/execution/capabilities/mountReadOnlyGit');
    if (rawCaps['allowCheckNetwork'] !== undefined) overrides.allowCheckNetwork = requireBoolean(rawCaps['allowCheckNetwork'], '/spec/execution/capabilities/allowCheckNetwork');
    if (rawCaps['allowWorkflowWrites'] !== undefined) overrides.allowWorkflowWrites = requireBoolean(rawCaps['allowWorkflowWrites'], '/spec/execution/capabilities/allowWorkflowWrites');
    if (rawCaps['allowAgentNetwork'] !== undefined) overrides.allowAgentNetwork = requireBoolean(rawCaps['allowAgentNetwork'], '/spec/execution/capabilities/allowAgentNetwork');
    if (rawCaps['allowUnisolatedWeb'] !== undefined) overrides.allowUnisolatedWeb = requireBoolean(rawCaps['allowUnisolatedWeb'], '/spec/execution/capabilities/allowUnisolatedWeb');
  }
  const capabilities = resolveExecutionCapabilities(mode, overrides);

  let pinDigests = false;
  let lockfile: string | undefined;
  if (exec['digests'] !== undefined) {
    const rawDigests = requireObject(exec['digests'], '/spec/execution/digests', ['pinDigests', 'lockfile']);
    if (rawDigests['pinDigests'] !== undefined) {
      pinDigests = requireBoolean(rawDigests['pinDigests'], '/spec/execution/digests/pinDigests');
    }
    if (rawDigests['lockfile'] !== undefined) {
      lockfile = normalizeRelativePath(rawDigests['lockfile'], '/spec/execution/digests/lockfile');
    }
  }
  if (pinDigests && lockfile === undefined) {
    lockfile = `${controlRoot}/digests.lock.json`;
  }
  const digests: TaskpackExecutionDigestsDeclaration = Object.freeze({
    pinDigests,
    ...(lockfile === undefined ? {} : { lockfile }),
  });
  return Object.freeze({ mode, capabilities, digests });
}

function collectStrictAncestors(
  startId: string,
  getDeps: (id: string) => readonly string[] | undefined,
): ReadonlySet<string> {
  const visited = new Set<string>();
  const stack = [...(getDeps(startId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const parent of getDeps(current) ?? []) {
      stack.push(parent);
    }
  }
  return visited;
}

function validateStepsDag(
  rawSteps: unknown,
  roles: readonly TaskpackRoleDeclaration[],
  roleById: ReadonlyMap<string, TaskpackRoleDeclaration>,
  checkIds: ReadonlySet<string>,
  executionMode: 'pi' | 'delegated' | undefined,
): readonly TaskpackStepDeclaration[] {
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MAX_TASKPACK_STEPS) {
    manifestInvalid(`spec.steps must contain 1..${MAX_TASKPACK_STEPS} entries`, '/spec/steps');
  }
  const reservedStepIds = new Set(['controller.scope', 'controller.no-change']);
  const stepIds = new Set<string>();
  const steps: TaskpackStepDeclaration[] = [];

  for (const [idx, item] of rawSteps.entries()) {
    const sPath = `/spec/steps/${idx}`;
    const rawStep = requireObject(item, sPath, ['id', 'kind', 'role', 'check', 'dependsOn', 'onRework', 'handoffs']);
    const id = requireIdentifier(rawStep['id'], `${sPath}/id`);
    if (stepIds.has(id)) manifestInvalid(`duplicate step id "${id}"`, `${sPath}/id`);
    if (reservedStepIds.has(id)) manifestInvalid(`step id "${id}" is reserved`, `${sPath}/id`);
    stepIds.add(id);

    const kindStr = requireString(rawStep['kind'], `${sPath}/kind`, 1, 16);
    if (kindStr !== 'agent' && kindStr !== 'check' && kindStr !== 'compact') {
      manifestInvalid('step kind must be "agent", "check", or "compact"', `${sPath}/kind`);
    }
    const kind: TaskpackStepKind = kindStr;

    let role: string | undefined;
    let check: string | undefined;
    if (kind === 'agent' || kind === 'compact') {
      if (rawStep['check'] !== undefined) {
        manifestInvalid(`step "${id}" of kind "${kind}" must not specify "check"`, `${sPath}/check`);
      }
      role = requireIdentifier(rawStep['role'], `${sPath}/role`);
      const declaredRole = roleById.get(role);
      if (declaredRole === undefined) {
        manifestInvalid(`step "${id}" references unknown role "${role}"`, `${sPath}/role`);
      }
      if (kind === 'compact') {
        if (executionMode === 'delegated' || declaredRole.provider === 'delegated') {
          manifestInvalid(
            `compact step "${id}" cannot target delegated role "${role}"`,
            `${sPath}/role`,
          );
        }
      }
    } else {
      if (rawStep['role'] !== undefined) {
        manifestInvalid(`check step "${id}" must not specify "role"`, `${sPath}/role`);
      }
      check = requireIdentifier(rawStep['check'], `${sPath}/check`);
      if (!checkIds.has(check)) {
        manifestInvalid(`check step "${id}" references unknown check "${check}"`, `${sPath}/check`);
      }
    }

    let dependsOn: readonly string[] = Object.freeze([]);
    if (rawStep['dependsOn'] !== undefined) {
      const deps = requireStringList(rawStep['dependsOn'], `${sPath}/dependsOn`, 0, MAX_TASKPACK_STEPS - 1);
      for (const [dIdx, depId] of deps.entries()) {
        requireIdentifier(depId, `${sPath}/dependsOn/${dIdx}`);
      }
      dependsOn = Object.freeze([...deps]);
    }

    let onRework: ReworkPolicy | undefined;
    if (rawStep['onRework'] !== undefined) {
      if (kind === 'compact') {
        manifestInvalid(`compact step "${id}" must not declare onRework`, `${sPath}/onRework`);
      }
      const rawRework = requireObject(rawStep['onRework'], `${sPath}/onRework`, ['rejectTo', 'maxReworks']);
      const rejectTo = requireIdentifier(rawRework['rejectTo'], `${sPath}/onRework/rejectTo`);
      const maxReworks = requireSafeIntInRange(
        rawRework['maxReworks'],
        `${sPath}/onRework/maxReworks`,
        1,
        Math.min(MAX_STEP_REWORKS, LIMITS.maxReworks),
      );
      onRework = Object.freeze({ rejectTo, maxReworks });
    }

    let handoffs: readonly StepHandoffSelector[] | undefined;
    if (Object.hasOwn(rawStep, 'handoffs') && rawStep['handoffs'] !== undefined) {
      if (kind !== 'agent') {
        manifestInvalid(`step "${id}" of kind "${kind}" must not declare handoffs`, `${sPath}/handoffs`);
      }
      handoffs = validateHandoffSelectors(rawStep['handoffs'], `${sPath}/handoffs`);
    }

    steps.push(Object.freeze({
      id,
      kind,
      ...(role === undefined ? {} : { role }),
      ...(check === undefined ? {} : { check }),
      dependsOn,
      ...(onRework === undefined ? {} : { onRework }),
      ...(handoffs === undefined ? {} : { handoffs }),
    }));
  }

  const stepById = new Map<string, TaskpackStepDeclaration>(steps.map(s => [s.id, s]));
  for (const [idx, step] of steps.entries()) {
    for (const [dIdx, depId] of step.dependsOn.entries()) {
      if (!stepById.has(depId)) {
        manifestInvalid(`step "${step.id}" dependsOn unknown step "${depId}"`, `/spec/steps/${idx}/dependsOn/${dIdx}`);
      }
      if (depId === step.id) {
        manifestInvalid(`step "${step.id}" cannot depend on itself`, `/spec/steps/${idx}/dependsOn/${dIdx}`);
      }
    }
    if (step.onRework !== undefined && !stepById.has(step.onRework.rejectTo)) {
      manifestInvalid(`step "${step.id}" onRework.rejectTo references unknown step "${step.onRework.rejectTo}"`, `/spec/steps/${idx}/onRework/rejectTo`);
    }
  }

  const state = new Map<string, 0 | 1 | 2>();
  const dfsCycle = (id: string): void => {
    const cur = state.get(id) ?? 0;
    if (cur === 2) return;
    if (cur === 1) {
      manifestInvalid(`spec.steps contains a dependency cycle involving "${id}"`, '/spec/steps');
    }
    state.set(id, 1);
    const node = stepById.get(id)!;
    for (const dep of node.dependsOn) {
      dfsCycle(dep);
    }
    state.set(id, 2);
  };
  for (const step of steps) dfsCycle(step.id);

  const strictAncestors = (startId: string): ReadonlySet<string> => (
    collectStrictAncestors(startId, id => stepById.get(id)?.dependsOn)
  );

  for (const [roleIdx, roleDecl] of roles.entries()) {
    if (roleDecl.handoffs === undefined) continue;
    for (const [hIdx, handoff] of roleDecl.handoffs.entries()) {
      const diagPath = `/spec/roles/${roleIdx}/handoffs/${hIdx}/fromStep`;
      const sourceStep = stepById.get(handoff.fromStep);
      if (sourceStep === undefined) {
        manifestInvalid(
          `role "${roleDecl.id}" handoff fromStep references unknown step "${handoff.fromStep}"`,
          diagPath,
        );
      }
      if (sourceStep.kind === 'compact') {
        manifestInvalid(
          `role "${roleDecl.id}" handoff fromStep "${handoff.fromStep}" must not reference a compact step`,
          diagPath,
        );
      }
      if (sourceStep.kind === 'check' && handoff.source.kind === 'artifact') {
        manifestInvalid(
          `role "${roleDecl.id}" handoff fromStep "${handoff.fromStep}" is a check step and cannot supply an artifact handoff`,
          `/spec/roles/${roleIdx}/handoffs/${hIdx}/source/kind`,
        );
      }
    }
  }

  for (const [idx, step] of steps.entries()) {
    if (step.onRework !== undefined) {
      const ancestors = strictAncestors(step.id);
      if (!ancestors.has(step.onRework.rejectTo)) {
        manifestInvalid(
          `step "${step.id}" onRework.rejectTo "${step.onRework.rejectTo}" must be a strict ancestor in spec.steps`,
          `/spec/steps/${idx}/onRework/rejectTo`,
        );
      }
      const targetStep = stepById.get(step.onRework.rejectTo)!;
      const targetRole = targetStep.role !== undefined ? roleById.get(targetStep.role) : undefined;
      if (targetStep.kind !== 'agent' || targetRole?.purpose !== 'task') {
        manifestInvalid(
          `step "${step.id}" onRework.rejectTo "${step.onRework.rejectTo}" must target an agent step with role purpose "task"`,
          `/spec/steps/${idx}/onRework/rejectTo`,
        );
      }
    }
    if (step.kind === 'agent') {
      const inheritedRoleHandoffs = step.handoffs === undefined && step.role !== undefined
        ? roleById.get(step.role)?.handoffs
        : undefined;
      const effectiveHandoffs = step.handoffs ?? inheritedRoleHandoffs;
      if (effectiveHandoffs !== undefined) {
        const ancestors = strictAncestors(step.id);
        for (const [hIdx, handoff] of effectiveHandoffs.entries()) {
          const diagPath = step.handoffs !== undefined
            ? `/spec/steps/${idx}/handoffs/${hIdx}/fromStep`
            : `/spec/steps/${idx}/role`;
          const sourceStep = stepById.get(handoff.fromStep);
          if (sourceStep === undefined) {
            manifestInvalid(
              `step "${step.id}" handoff fromStep references unknown step "${handoff.fromStep}"`,
              diagPath,
            );
          }
          if (handoff.fromStep === step.id || !ancestors.has(handoff.fromStep)) {
            manifestInvalid(
              `step "${step.id}" handoff fromStep "${handoff.fromStep}" must be a strict ancestor in spec.steps`,
              diagPath,
            );
          }
          if (sourceStep.kind === 'compact') {
            manifestInvalid(
              `step "${step.id}" handoff fromStep "${handoff.fromStep}" must not reference a compact step`,
              diagPath,
            );
          }
          if (sourceStep.kind === 'check' && handoff.source.kind === 'artifact') {
            manifestInvalid(
              `step "${step.id}" handoff fromStep "${handoff.fromStep}" is a check step and cannot supply an artifact handoff`,
              step.handoffs !== undefined ? `/spec/steps/${idx}/handoffs/${hIdx}/source/kind` : diagPath,
            );
          }
        }
      }
    }
    if (step.kind === 'compact') {
      const ancestors = strictAncestors(step.id);
      const sameRoleAgents = steps.filter(
        candidate => ancestors.has(candidate.id) && candidate.kind === 'agent' && candidate.role === step.role,
      );
      const maximal = sameRoleAgents.filter(candidate => !sameRoleAgents.some(
        other => other.id !== candidate.id && strictAncestors(other.id).has(candidate.id),
      ));
      if (maximal.length !== 1) {
        manifestInvalid(
          `compact step "${step.id}" must have exactly one maximal ancestor agent step for role "${step.role}" (found ${maximal.length})`,
          `/spec/steps/${idx}`,
        );
      }
    }
  }

  return Object.freeze(steps);
}

function requireUniqueTriggerStrings(
  value: unknown,
  path: string,
  min: number,
  max: number,
  maxLen: number,
  allowWhitespace: boolean,
): readonly string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    manifestInvalid(`expected an array of ${min}..${max} entries`, path);
  }
  const seen = new Set<string>();
  return Object.freeze(value.map((item, idx) => {
    const itemPath = `${path}/${idx}`;
    const text = requireString(item, itemPath, 1, maxLen);
    if (!allowWhitespace && /[\s\p{C}]/u.test(text)) {
      manifestInvalid('entry must not contain whitespace or control characters', itemPath);
    }
    if (seen.has(text)) {
      manifestInvalid(`duplicate entry "${text}"`, itemPath);
    }
    seen.add(text);
    return text;
  }));
}

/** Validate `spec.triggers.events` declarative GitHub event matchers (including null-prototype records). */
export function validateTriggerEventsDeclaration(
  value: unknown,
  path: string,
): readonly TaskpackTriggerEventMatcher[] {
  if (!Array.isArray(value) || value.length > MAX_TASKPACK_TRIGGER_EVENTS) {
    manifestInvalid(`spec.triggers.events must contain 0..${MAX_TASKPACK_TRIGGER_EVENTS} entries`, path);
  }
  return Object.freeze(value.map((item, idx) => {
    const ePath = `${path}/${idx}`;
    const rec = requireObject(item, ePath, ['on', 'where']);
    const onVal = requireString(rec['on'], `${ePath}/on`, 1, 32);
    switch (onVal) {
      case 'pull_request.merged': {
        let where: PullRequestMergedTriggerWhere | undefined;
        if (rec['where'] !== undefined) {
          const wPath = `${ePath}/where`;
          const rawWhere = requireObject(rec['where'], wPath, [
            'baseBranches', 'headBranchPrefixes', 'titlePrefixes', 'labels', 'paths',
          ]);
          const baseBranches = rawWhere['baseBranches'] === undefined
            ? undefined
            : requireUniqueTriggerStrings(rawWhere['baseBranches'], `${wPath}/baseBranches`, 1, MAX_TRIGGER_FILTER_ITEMS, 128, false);
          const headBranchPrefixes = rawWhere['headBranchPrefixes'] === undefined
            ? undefined
            : requireUniqueTriggerStrings(rawWhere['headBranchPrefixes'], `${wPath}/headBranchPrefixes`, 1, MAX_TRIGGER_FILTER_ITEMS, 128, false);
          const titlePrefixes = rawWhere['titlePrefixes'] === undefined
            ? undefined
            : requireUniqueTriggerStrings(rawWhere['titlePrefixes'], `${wPath}/titlePrefixes`, 1, MAX_TRIGGER_FILTER_ITEMS, 256, true);
          const labels = rawWhere['labels'] === undefined
            ? undefined
            : requireUniqueTriggerStrings(rawWhere['labels'], `${wPath}/labels`, 1, MAX_TRIGGER_FILTER_ITEMS, 128, true);
          let paths: readonly string[] | undefined;
          if (rawWhere['paths'] !== undefined) {
            if (!Array.isArray(rawWhere['paths']) || rawWhere['paths'].length < 1 || rawWhere['paths'].length > MAX_TRIGGER_FILTER_ITEMS) {
              manifestInvalid(`paths must contain 1..${MAX_TRIGGER_FILTER_ITEMS} entries`, `${wPath}/paths`);
            }
            const seenPaths = new Set<string>();
            paths = Object.freeze(rawWhere['paths'].map((p, pIdx) => {
              const norm = normalizeScopePattern(p, `${wPath}/paths/${pIdx}`);
              if (seenPaths.has(norm)) manifestInvalid(`duplicate path pattern "${norm}"`, `${wPath}/paths/${pIdx}`);
              seenPaths.add(norm);
              return norm;
            }));
          }
          where = Object.freeze({
            ...(baseBranches === undefined ? {} : { baseBranches }),
            ...(headBranchPrefixes === undefined ? {} : { headBranchPrefixes }),
            ...(titlePrefixes === undefined ? {} : { titlePrefixes }),
            ...(labels === undefined ? {} : { labels }),
            ...(paths === undefined ? {} : { paths }),
          });
        }
        return Object.freeze({
          on: 'pull_request.merged' as const,
          ...(where === undefined ? {} : { where }),
        });
      }
      case 'tag.pushed': {
        const wPath = `${ePath}/where`;
        const rawWhere = requireObject(rec['where'], wPath, ['tagPrefixes']);
        const tagPrefixes = requireUniqueTriggerStrings(
          rawWhere['tagPrefixes'],
          `${wPath}/tagPrefixes`,
          1,
          MAX_TRIGGER_FILTER_ITEMS,
          128,
          false,
        );
        return Object.freeze({
          on: 'tag.pushed' as const,
          where: Object.freeze({ tagPrefixes }),
        });
      }
      case 'workflow_run.completed': {
        const wPath = `${ePath}/where`;
        const rawWhere = requireObject(rec['where'], wPath, [
          'workflowPaths', 'events', 'conclusions', 'branches', 'headBranchPrefixes',
        ]);
        const rawWorkflowPaths = requireUniqueTriggerStrings(
          rawWhere['workflowPaths'],
          `${wPath}/workflowPaths`,
          1,
          MAX_TRIGGER_FILTER_ITEMS,
          256,
          false,
        );
        for (const [wpIdx, wfPath] of rawWorkflowPaths.entries()) {
          if (!WORKFLOW_FILE_PATH_PATTERN.test(wfPath)) {
            manifestInvalid(
              `workflowPaths entry "${wfPath}" must be an exact .github/workflows/<file>.yml|yaml path`,
              `${wPath}/workflowPaths/${wpIdx}`,
            );
          }
          normalizeRelativePath(wfPath, `${wPath}/workflowPaths/${wpIdx}`);
        }
        let events: readonly string[] = DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS;
        if (rawWhere['events'] !== undefined) {
          const parsedEvents = requireUniqueTriggerStrings(rawWhere['events'], `${wPath}/events`, 1, 16, 64, false);
          for (const [evIdx, evName] of parsedEvents.entries()) {
            if (!GITHUB_TRIGGER_EVENT_NAME_PATTERN.test(evName)) {
              manifestInvalid(`invalid GitHub workflow_run event "${evName}"`, `${wPath}/events/${evIdx}`);
            }
          }
          events = parsedEvents;
        }
        let conclusions: readonly WorkflowRunTriggerConclusion[] = DEFAULT_WORKFLOW_RUN_TRIGGER_CONCLUSIONS;
        if (rawWhere['conclusions'] !== undefined) {
          const parsedConclusions = requireUniqueTriggerStrings(
            rawWhere['conclusions'],
            `${wPath}/conclusions`,
            1,
            WORKFLOW_RUN_TRIGGER_CONCLUSIONS.length,
            16,
            false,
          );
          for (const [cIdx, conc] of parsedConclusions.entries()) {
            if (!(WORKFLOW_RUN_TRIGGER_CONCLUSIONS as readonly string[]).includes(conc)) {
              manifestInvalid(`unsupported workflow_run conclusion "${conc}"`, `${wPath}/conclusions/${cIdx}`);
            }
          }
          conclusions = parsedConclusions as readonly WorkflowRunTriggerConclusion[];
        }
        const branches = rawWhere['branches'] === undefined
          ? undefined
          : requireUniqueTriggerStrings(rawWhere['branches'], `${wPath}/branches`, 1, MAX_TRIGGER_FILTER_ITEMS, 128, false);
        const headBranchPrefixes = rawWhere['headBranchPrefixes'] === undefined
          ? undefined
          : requireUniqueTriggerStrings(rawWhere['headBranchPrefixes'], `${wPath}/headBranchPrefixes`, 1, MAX_TRIGGER_FILTER_ITEMS, 128, false);
        const where: WorkflowRunCompletedTriggerWhere = Object.freeze({
          workflowPaths: rawWorkflowPaths,
          events,
          conclusions,
          ...(branches === undefined ? {} : { branches }),
          ...(headBranchPrefixes === undefined ? {} : { headBranchPrefixes }),
        });
        return Object.freeze({
          on: 'workflow_run.completed' as const,
          where,
        });
      }
      default:
        manifestInvalid(
          `unsupported trigger event "${onVal}"; expected pull_request.merged, tag.pushed, or workflow_run.completed`,
          `${ePath}/on`,
        );
    }
  }));
}

function validateSliceRecordObject(value: unknown, path: string): TaskpackSliceRecord {
  if (!isPlainObjectRecord(value)) {
    manifestInvalid('slice record must be a plain object', path);
  }
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > MAX_SLICE_KEYS_PER_ENTRY) {
    manifestInvalid(`slice record must contain 1..${MAX_SLICE_KEYS_PER_ENTRY} entries`, path);
  }
  const sortedKeys = [...keys].sort();
  const out: Record<string, string> = {};
  for (const key of sortedKeys) {
    const kPath = `${path}/${key}`;
    if (FORBIDDEN_KEYS.has(key) || !SLICE_IDENTIFIER_PATTERN.test(key)) {
      manifestInvalid(`slice key "${key}" must match ${SLICE_IDENTIFIER_PATTERN.source}`, kPath);
    }
    const rawVal = value[key];
    if (typeof rawVal !== 'string' || !SLICE_IDENTIFIER_PATTERN.test(rawVal)) {
      manifestInvalid(`slice value for "${key}" must match ${SLICE_IDENTIFIER_PATTERN.source}`, kPath);
    }
    out[key] = rawVal;
  }
  return Object.freeze(out);
}

/** Validate `spec.outputs` (deterministic `slices` via `path-map` or protected `script`). */
export function validateOutputsDeclaration(
  value: unknown,
  path: string,
  scriptPlacementProtected?: readonly string[],
): TaskpackOutputsDeclaration {
  const rawOutputs = requireObject(value, path, ['slices']);
  let slices: TaskpackSliceOutputDeclaration | undefined;
  if (rawOutputs['slices'] !== undefined) {
    const sPath = `${path}/slices`;
    if (!isPlainObjectRecord(rawOutputs['slices'])) {
      manifestInvalid('expected an object', sPath);
    }
    const kind = requireString(rawOutputs['slices']['kind'], `${sPath}/kind`, 1, 16);
    if (kind === 'path-map') {
      const rawMap = requireObject(rawOutputs['slices'], sPath, ['kind', 'rules']);
      const rawRules = rawMap['rules'];
      if (!Array.isArray(rawRules) || rawRules.length < 1 || rawRules.length > MAX_SLICE_PATH_MAP_RULES) {
        manifestInvalid(`path-map rules must contain 1..${MAX_SLICE_PATH_MAP_RULES} entries`, `${sPath}/rules`);
      }
      const rules: TaskpackSlicePathMapRule[] = rawRules.map((ruleItem, rIdx) => {
        const rPath = `${sPath}/rules/${rIdx}`;
        const ruleRec = requireObject(ruleItem, rPath, ['match', 'slice']);
        const rawMatch = ruleRec['match'];
        if (!Array.isArray(rawMatch) || rawMatch.length < 1 || rawMatch.length > MAX_TRIGGER_FILTER_ITEMS) {
          manifestInvalid(`rule match must contain 1..${MAX_TRIGGER_FILTER_ITEMS} patterns`, `${rPath}/match`);
        }
        const seenPatterns = new Set<string>();
        const match = Object.freeze(rawMatch.map((pat, pIdx) => {
          const norm = normalizeScopePattern(pat, `${rPath}/match/${pIdx}`);
          if (seenPatterns.has(norm)) manifestInvalid(`duplicate match pattern "${norm}"`, `${rPath}/match/${pIdx}`);
          seenPatterns.add(norm);
          return norm;
        }));
        const slice = validateSliceRecordObject(ruleRec['slice'], `${rPath}/slice`);
        return Object.freeze({ match, slice });
      });
      const decl: TaskpackPathMapSliceOutputDeclaration = Object.freeze({
        kind: 'path-map' as const,
        rules: Object.freeze(rules),
      });
      slices = decl;
    } else if (kind === 'script') {
      const rawScript = requireObject(rawOutputs['slices'], sPath, ['kind', 'script', 'timeoutSeconds']);
      const script = normalizeRelativePath(rawScript['script'], `${sPath}/script`);
      if (
        scriptPlacementProtected !== undefined
        && !scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(script, asProtectedSubtreePattern(protectedPath), false))
      ) {
        throw new TaskpackError(
          'TASKPACK_SCOPE_VIOLATION',
          `outputs.slices script "${script}" must reside inside a protected path`,
          `${sPath}/script`,
        );
      }
      const timeoutSeconds = rawScript['timeoutSeconds'] === undefined
        ? undefined
        : requireSafeIntInRange(rawScript['timeoutSeconds'], `${sPath}/timeoutSeconds`, 1, SLICE_SCRIPT_MAX_TIMEOUT_SECONDS);
      const decl: TaskpackScriptSliceOutputDeclaration = Object.freeze({
        kind: 'script' as const,
        script,
        ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      });
      slices = decl;
    } else {
      manifestInvalid(`unsupported outputs.slices kind "${kind}"; expected "path-map" or "script"`, `${sPath}/kind`);
    }
  }
  return Object.freeze({
    ...(slices === undefined ? {} : { slices }),
  });
}

/** Validate `spec.repairChain` with strict ceilings (`maxRepairIterations` 1..5, `maxRepairPrsPer24h` 1..20). */
export function validateRepairChainDeclaration(
  value: unknown,
  path: string,
): TaskpackRepairChainDeclaration {
  const raw = requireObject(value, path, [
    'enabled',
    'maxRepairIterations',
    'maxRepairPrsPer24h',
    'branchPrefix',
    'requireDisplayTitleChain',
    'emitBreakoutArtifact',
  ]);
  const enabled = requireBoolean(raw['enabled'], `${path}/enabled`);
  const maxRepairIterations = raw['maxRepairIterations'] === undefined
    ? DEFAULT_REPAIR_CHAIN_MAX_ITERATIONS
    : requireSafeIntInRange(raw['maxRepairIterations'], `${path}/maxRepairIterations`, 1, MAX_REPAIR_CHAIN_ITERATIONS_CEILING);
  const maxRepairPrsPer24h = raw['maxRepairPrsPer24h'] === undefined
    ? DEFAULT_REPAIR_CHAIN_MAX_PRS_PER_24H
    : requireSafeIntInRange(raw['maxRepairPrsPer24h'], `${path}/maxRepairPrsPer24h`, 1, MAX_REPAIR_CHAIN_PRS_PER_24H_CEILING);
  let branchPrefix: string = DEFAULT_REPAIR_CHAIN_BRANCH_PREFIX;
  if (raw['branchPrefix'] !== undefined) {
    const bp = requireString(raw['branchPrefix'], `${path}/branchPrefix`, 2, 64);
    const trimmed = bp.replace(/\/$/, '');
    const segments = trimmed.split('/');
    if (
      !bp.endsWith('/')
      || bp.includes('//')
      || bp.startsWith('/')
      || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/.test(trimmed)
      || segments.some(seg => seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.lock'))
    ) {
      manifestInvalid('branchPrefix must be a valid slash-terminated git branch prefix', `${path}/branchPrefix`);
    }
    branchPrefix = bp;
  }
  const requireDisplayTitleChain = raw['requireDisplayTitleChain'] === undefined
    ? true
    : requireBoolean(raw['requireDisplayTitleChain'], `${path}/requireDisplayTitleChain`);
  const emitBreakoutArtifact = raw['emitBreakoutArtifact'] === undefined
    ? true
    : requireBoolean(raw['emitBreakoutArtifact'], `${path}/emitBreakoutArtifact`);
  return Object.freeze({
    enabled,
    maxRepairIterations,
    maxRepairPrsPer24h,
    branchPrefix,
    requireDisplayTitleChain,
    emitBreakoutArtifact,
  });
}

function validateTaskpackManifestInternal(
  value: Json,
  options: ValidateTaskpackManifestOptions,
  schemaMode: 'v1-compat' | 'v2',
): TaskpackV2Manifest {
  const policyProfile = resolvePolicyProfile(options.policyProfile, options.hostPolicy?.policyProfile);
  const controlRoot = options.controlRoot !== undefined ? normalizeRelativePath(options.controlRoot, '/') : '.loopwright';
  const manifestPath = options.manifestPath !== undefined ? normalizeRelativePath(options.manifestPath, '/') : undefined;
  const rawRoot = requireObject(value, '/', ['apiVersion', 'kind', 'metadata', 'spec']);
  if (rawRoot['apiVersion'] !== TASKPACK_MANIFEST_API_VERSION) manifestInvalid('unsupported apiVersion', '/apiVersion');
  if (rawRoot['kind'] !== 'Taskpack') manifestInvalid('kind must be Taskpack', '/kind');

  const rawSpecBeforeInterp = requireObject(rawRoot['spec'], '/spec', [
    'goal', 'scope', 'instructions', 'skills', 'execution', 'preflight', 'vars', 'target',
    'upstreams', 'upstreamGroups', 'proposal', 'submission', 'verification',
    'publication', 'memory', 'triggers', 'baselineAlignment', 'sandbox', 'decisions', 'models', 'mcp', 'web', 'limits', 'roles', 'steps', 'output',
    'outputs', 'repairChain',
  ]);
  const vars: Readonly<Record<string, string>> | undefined = rawSpecBeforeInterp['vars'] === undefined
    ? undefined
    : validateSpecVarsRecord(rawSpecBeforeInterp['vars'], '/spec/vars');
  const activeVars: Readonly<Record<string, string>> = vars ?? Object.freeze(Object.create(null) as Record<string, string>);
  const interpolatedRoot = walkAstForInterpolation(rawRoot, activeVars, '', true, vars !== undefined) as Record<string, Json>;

  const metadata = requireObject(interpolatedRoot['metadata'], '/metadata', ['name']);
  const name = requireIdentifier(metadata['name'], '/metadata/name');
  const spec = interpolatedRoot['spec'] as Record<string, Json>;

  const hasExplicitExecution = spec['execution'] !== undefined;
  const resolvedExecution: TaskpackExecutionDeclaration = hasExplicitExecution
    ? validateExecutionSection(spec['execution'], controlRoot)
    : Object.freeze({
      mode: 'strict' as const,
      capabilities: resolveExecutionCapabilities('strict'),
      digests: Object.freeze({ pinDigests: false }),
    });
  if (options.enforceHostAuthority !== false) {
    validateExecutionAuthority(resolvedExecution, options.hostPolicy);
  }
  const allowWorkflowWrites = (
    policyProfile === 'github'
    && resolvedExecution.capabilities.allowWorkflowWrites
    && (options.enforceHostAuthority === false || options.hostPolicy?.allowWorkflowWrites === true)
  );
  const digestsLockfile = resolvedExecution.digests.lockfile;

  const limits: TaskpackLimitsDeclaration | undefined = spec['limits'] === undefined
    ? undefined
    : validateTaskpackLimitsDeclaration(spec['limits'], '/spec/limits');
  const goal = requireObject(spec['goal'], '/spec/goal', ['candidate', 'noChange']);
  const goalCandidate = requireString(goal['candidate'], '/spec/goal/candidate', 1, 1024);
  const goalNoChange = requireString(goal['noChange'], '/spec/goal/noChange', 1, 1024);

  const instructions = spec['instructions'] === undefined
    ? undefined
    : validateResourceEntryOrList(spec['instructions'], '/spec/instructions');
  const skills = spec['skills'] === undefined
    ? undefined
    : validateResourceEntryOrList(spec['skills'], '/spec/skills');

  let writable: readonly string[] = [];
  let manifestProtected: readonly string[] = [];
  if (spec['scope'] !== undefined) {
    const scope = requireObject(spec['scope'], '/spec/scope', ['writable', 'protected']);
    if (scope['writable'] !== undefined) {
      writable = requireStringList(scope['writable'], '/spec/scope/writable', 1, 128)
        .map((entry, index) => normalizeScopePattern(entry, `/spec/scope/writable/${index}`));
    }
    if (scope['protected'] !== undefined) {
      manifestProtected = requireStringList(scope['protected'], '/spec/scope/protected', 0, 128)
        .map((entry, index) => normalizeScopePattern(entry, `/spec/scope/protected/${index}`));
    }
  }
  const rawProposalObj = spec['proposal'];
  const candidateProposalPath = (
    rawProposalObj !== null
    && typeof rawProposalObj === 'object'
    && !Array.isArray(rawProposalObj)
    && Object.hasOwn(rawProposalObj, 'path')
  )
    ? tryNormalizeRelativePath((rawProposalObj as Record<string, unknown>)['path'])
    : undefined;
  const scriptPlacementProtected = effectiveProtectedPaths(manifestProtected, {
    policyProfile,
    controlRoot,
    manifestPath,
    instructions,
    skills,
    allowWorkflowWrites,
    githubSiblings: options.githubSiblings,
  });
  if (digestsLockfile !== undefined) {
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(digestsLockfile, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `digest lockfile "${digestsLockfile}" must reside inside a protected path`,
        '/spec/execution/digests/lockfile',
      );
    }
  }

  let preflight: TaskpackPreflightDeclaration | undefined;
  if (spec['preflight'] !== undefined) {
    const rawPre = requireObject(spec['preflight'], '/spec/preflight', ['script', 'timeoutSeconds', 'env']);
    const script = normalizeRelativePath(rawPre['script'], '/spec/preflight/script');
    if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(script, asProtectedSubtreePattern(protectedPath), false))) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `preflight script "${script}" must reside inside a protected path`,
        '/spec/preflight/script',
      );
    }
    const timeoutSeconds = rawPre['timeoutSeconds'] === undefined
      ? undefined
      : requireSafeIntInRange(rawPre['timeoutSeconds'], '/spec/preflight/timeoutSeconds', 1, 3_600);
    let env: readonly string[] | undefined;
    if (rawPre['env'] !== undefined) {
      const rawEnv = requireStringList(rawPre['env'], '/spec/preflight/env', 0, 32);
      for (const [eIdx, envName] of rawEnv.entries()) {
        if (!COMMAND_ENV_NAME_PATTERN.test(envName)) {
          manifestInvalid(`preflight env "${envName}" must match ^[A-Z][A-Z0-9_]{0,63}$`, `/spec/preflight/env/${eIdx}`);
        }
        if (isReservedCommandEnvName(envName)) {
          manifestInvalid(`preflight env "${envName}" is reserved`, `/spec/preflight/env/${eIdx}`);
        }
      }
      env = Object.freeze([...rawEnv]);
    }
    preflight = Object.freeze({
      script,
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
      ...(env === undefined ? {} : { env }),
    });
  }

  let target: TaskpackTargetDeclaration | undefined;
  if (spec['target'] !== undefined) {
    const rawTarget = requireObject(spec['target'], '/spec/target', ['matrix']);
    if (rawTarget['matrix'] === undefined) {
      target = Object.freeze({});
    } else if (rawTarget['matrix'] === null) {
      target = Object.freeze({ matrix: null });
    } else {
      const rawMatrix = rawTarget['matrix'];
      if (!Array.isArray(rawMatrix) || rawMatrix.length < 1 || rawMatrix.length > LIMITS.targets) {
        manifestInvalid(`spec.target.matrix must contain 1..${LIMITS.targets} cells`, '/spec/target/matrix');
      }
      const seenCellIds = new Set<string>();
      const cells: TargetMatrixCell[] = rawMatrix.map((item, idx) => {
        const cPath = `/spec/target/matrix/${idx}`;
        const rawCell = requireNullProtoObject(item, cPath, ['id', 'platform', 'variant', 'hardware']);
        const id = requireIdentifier(rawCell['id'], `${cPath}/id`);
        if (seenCellIds.has(id)) manifestInvalid(`duplicate target matrix cell id "${id}"`, `${cPath}/id`);
        seenCellIds.add(id);
        const platform = requireLabel(rawCell['platform'], `${cPath}/platform`);
        const variant = requireLabel(rawCell['variant'], `${cPath}/variant`);
        const hardware = rawCell['hardware'] === undefined
          ? undefined
          : validateHardwareTargetSpec(rawCell['hardware'], `${cPath}/hardware`);
        return Object.freeze({
          id,
          platform,
          variant,
          ...(hardware === undefined ? {} : { hardware }),
        });
      });
      target = Object.freeze({ matrix: Object.freeze(cells) });
    }
  }

  const manifestProtectedSet = new Set(manifestProtected);
  const earlyProtected = resolveProtectedPathSets(manifestProtected, {
    policyProfile,
    controlRoot,
    manifestPath,
    digestsLockfile,
    instructions,
    skills,
    preflightScript: preflight?.script,
    proposalPath: candidateProposalPath,
    allowWorkflowWrites,
    githubSiblings: options.githubSiblings,
  });
  const protectedPaths = earlyProtected.allProtected;
  assertWritablesDisjointFromProtected(
    writable,
    protectedPaths,
    earlyProtected.mandatoryProtectedSet,
    controlRoot,
    candidateProposalPath,
    policyProfile,
    allowWorkflowWrites,
  );

  const rawUpstreams = spec['upstreams'];
  const minUpstreams = (schemaMode === 'v2' || preflight !== undefined) ? 0 : 1;
  const upstreamsValue = (schemaMode === 'v2' && rawUpstreams === undefined) ? [] : rawUpstreams;
  if (!Array.isArray(upstreamsValue) || upstreamsValue.length < minUpstreams || upstreamsValue.length > 32) {
    manifestInvalid(`spec.upstreams must contain ${minUpstreams}..32 entries`, '/spec/upstreams');
  }
  const upstreamIds = new Set<string>();
  const upstreams: TaskpackUpstreamDescriptor[] = upstreamsValue.map((item, index): TaskpackUpstreamDescriptor => {
    const uPath = `/spec/upstreams/${index}`;
    const upstream = requireObject(item, uPath, [
      'id', 'kind', 'source', 'watchedPaths', 'allowPrerelease', 'versionPath', 'monotonicSemver',
      'ref', 'filePath', 'extract',
    ]);
    const upstreamId = requireIdentifier(upstream['id'], `${uPath}/id`);
    if (upstreamIds.has(upstreamId)) manifestInvalid('duplicate upstream id', `${uPath}/id`);
    upstreamIds.add(upstreamId);
    const kindText = requireString(upstream['kind'], `${uPath}/kind`, 1, 32);
    if (!LEGACY_UPSTREAM_KINDS.has(kindText) && kindText !== 'git-file' && kindText !== 'http-page') {
      manifestInvalid('unsupported upstream kind', `${uPath}/kind`);
    }
    const source = requireString(upstream['source'], `${uPath}/source`, 1, 512);
    const watchedPaths = requireStringList(upstream['watchedPaths'], `${uPath}/watchedPaths`, 0, 64)
      .map((entry, entryIndex) => normalizeRelativePath(entry, `${uPath}/watchedPaths/${entryIndex}`));
    const allowPrerelease = upstream['allowPrerelease'] === undefined
      ? undefined
      : requireBoolean(upstream['allowPrerelease'], `${uPath}/allowPrerelease`);

    if (kindText === 'git-file') {
      if (!REPOSITORY_FULL_NAME_PATTERN.test(source)) {
        manifestInvalid('git-file upstream source must be "<owner>/<repo>"', `${uPath}/source`);
      }
      if (upstream['versionPath'] !== undefined) {
        manifestInvalid('versionPath is only supported on http-json upstreams', `${uPath}/versionPath`);
      }
      if (upstream['monotonicSemver'] !== undefined) {
        manifestInvalid('monotonicSemver is only supported on http-json upstreams', `${uPath}/monotonicSemver`);
      }
      const ref = upstream['ref'] === undefined
        ? undefined
        : validateUpstreamGitRef(upstream['ref'], `${uPath}/ref`);
      if (upstream['filePath'] === undefined) {
        manifestInvalid('git-file upstream requires filePath', `${uPath}/filePath`);
      }
      const filePath = normalizeRelativePath(upstream['filePath'], `${uPath}/filePath`);
      if (filePath.length > 512) {
        manifestInvalid('git-file filePath must be at most 512 characters', `${uPath}/filePath`);
      }
      const extract = upstream['extract'] === undefined
        ? undefined
        : validateExtractSpec(upstream['extract'], `${uPath}/extract`);
      const descriptor: TaskpackGitFileUpstreamDescriptor = Object.freeze({
        id: upstreamId,
        kind: 'git-file',
        source,
        ...(ref === undefined ? {} : { ref }),
        filePath,
        ...(extract === undefined ? {} : { extract }),
        watchedPaths,
        ...(allowPrerelease === undefined ? {} : { allowPrerelease }),
      });
      return descriptor;
    }

    if (kindText === 'http-page') {
      validateHttpsEndpointUrl(source, `${uPath}/source`, 'http-page source', false);
      if (upstream['versionPath'] !== undefined) {
        manifestInvalid('versionPath is only supported on http-json upstreams', `${uPath}/versionPath`);
      }
      if (upstream['monotonicSemver'] !== undefined) {
        manifestInvalid('monotonicSemver is not supported on http-page upstreams', `${uPath}/monotonicSemver`);
      }
      if (upstream['ref'] !== undefined) {
        manifestInvalid('ref is only supported on git-file upstreams', `${uPath}/ref`);
      }
      if (upstream['filePath'] !== undefined) {
        manifestInvalid('filePath is only supported on git-file upstreams', `${uPath}/filePath`);
      }
      if (upstream['extract'] === undefined) {
        manifestInvalid('http-page upstream requires extract', `${uPath}/extract`);
      }
      const extract = validateExtractSpec(upstream['extract'], `${uPath}/extract`);
      const descriptor: TaskpackHttpPageUpstreamDescriptor = Object.freeze({
        id: upstreamId,
        kind: 'http-page',
        source,
        extract,
        watchedPaths,
        ...(allowPrerelease === undefined ? {} : { allowPrerelease }),
      });
      return descriptor;
    }

    if (upstream['ref'] !== undefined) {
      manifestInvalid('ref is only supported on git-file upstreams', `${uPath}/ref`);
    }
    if (upstream['filePath'] !== undefined) {
      manifestInvalid('filePath is only supported on git-file upstreams', `${uPath}/filePath`);
    }
    if (upstream['extract'] !== undefined) {
      manifestInvalid('extract is only supported on git-file and http-page upstreams', `${uPath}/extract`);
    }
    let versionPath: string | undefined;
    if (upstream['versionPath'] !== undefined) {
      if (kindText !== 'http-json') {
        manifestInvalid('versionPath is only supported on http-json upstreams', `${uPath}/versionPath`);
      }
      versionPath = validateVersionPath(upstream['versionPath'], `${uPath}/versionPath`);
    }
    let monotonicSemver: boolean | undefined;
    if (upstream['monotonicSemver'] !== undefined) {
      if (kindText !== 'http-json') {
        manifestInvalid('monotonicSemver is only supported on http-json upstreams', `${uPath}/monotonicSemver`);
      }
      monotonicSemver = requireBoolean(upstream['monotonicSemver'], `${uPath}/monotonicSemver`);
    }
    const descriptor: TaskpackLegacyUpstreamDescriptor = Object.freeze({
      id: upstreamId,
      kind: kindText as TaskpackLegacyUpstreamKind,
      source,
      watchedPaths,
      ...(allowPrerelease === undefined ? {} : { allowPrerelease }),
      ...(versionPath === undefined ? {} : { versionPath }),
      ...(monotonicSemver === undefined ? {} : { monotonicSemver }),
    });
    return descriptor;
  });

  let upstreamGroups: readonly TaskpackUpstreamGroupDeclaration[] | undefined;
  if (spec['upstreamGroups'] !== undefined) {
    const rawGroups = spec['upstreamGroups'];
    if (!Array.isArray(rawGroups) || rawGroups.length > 32) {
      manifestInvalid('spec.upstreamGroups must contain 0..32 entries', '/spec/upstreamGroups');
    }
    const seenGroupIds = new Set<string>();
    const lockstepMemberOwner = new Map<string, string>();
    const parsedGroups: TaskpackUpstreamGroupDeclaration[] = rawGroups.map((item, idx) => {
      const gPath = `/spec/upstreamGroups/${idx}`;
      const rawGroup = requireObject(item, gPath, ['id', 'members', 'policy']);
      const groupId = requireIdentifier(rawGroup['id'], `${gPath}/id`);
      if (seenGroupIds.has(groupId)) manifestInvalid(`duplicate upstreamGroup id "${groupId}"`, `${gPath}/id`);
      seenGroupIds.add(groupId);
      const policyStr = requireString(rawGroup['policy'], `${gPath}/policy`, 1, 16);
      if (policyStr !== 'lockstep' && policyStr !== 'independent') {
        manifestInvalid('upstreamGroup policy must be "lockstep" or "independent"', `${gPath}/policy`);
      }
      const policy: TaskpackUpstreamGroupPolicy = policyStr;
      const members = requireStringList(rawGroup['members'], `${gPath}/members`, 1, 32);
      for (const [mIdx, memberId] of members.entries()) {
        requireIdentifier(memberId, `${gPath}/members/${mIdx}`);
        if (!upstreamIds.has(memberId)) {
          manifestInvalid(`upstreamGroup "${groupId}" references unknown upstream "${memberId}"`, `${gPath}/members/${mIdx}`);
        }
        if (policy === 'lockstep') {
          const existingOwner = lockstepMemberOwner.get(memberId);
          if (existingOwner !== undefined) {
            manifestInvalid(
              `upstream "${memberId}" cannot belong to multiple lockstep groups ("${existingOwner}" and "${groupId}")`,
              `${gPath}/members/${mIdx}`,
            );
          }
          lockstepMemberOwner.set(memberId, groupId);
        }
      }
      return Object.freeze({ id: groupId, members: Object.freeze([...members]), policy });
    });
    upstreamGroups = Object.freeze(parsedGroups);
  }

  const legacyPrefixFallback = schemaMode === 'v1-compat';

  let proposalDecl: TaskpackProposalDeclaration | undefined;
  let proposalPath: string | undefined;
  if (spec['proposal'] !== undefined || schemaMode === 'v1-compat') {
    const proposal = requireObject(spec['proposal'], '/spec/proposal', ['path', 'requiredFields', 'schemaVersion']);
    proposalPath = normalizeRelativePath(proposal['path'], '/spec/proposal/path');
    pathInsideWritable(proposalPath, writable, protectedPaths, '/spec/proposal/path', legacyPrefixFallback, policyProfile, allowWorkflowWrites, manifestProtectedSet);
    if (
      (pathCoveredBy(proposalPath, controlRoot) || pathCoveredByCaseInsensitive(proposalPath, controlRoot))
      && !isControlRootProposalWritableAllowed(
        proposalPath,
        writable,
        controlRoot,
        earlyProtected.explicitWithManifest,
      )
    ) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `spec.proposal.path "${proposalPath}" inside control root "${controlRoot}" must be listed as an exact file in spec.scope.writable without overlapping protected control-plane paths`,
        '/spec/proposal/path',
      );
    }
    if (!/\.(?:yaml|yml|json)$/i.test(proposalPath)) {
      manifestInvalid('spec.proposal.path must end in .yaml, .yml, or .json', '/spec/proposal/path');
    }
    const requiredFields = requireStringList(proposal['requiredFields'], '/spec/proposal/requiredFields', 1, 32);
    for (const [index, field] of requiredFields.entries()) {
      if (!FIELD_NAME_PATTERN.test(field)) manifestInvalid(`required field "${field}" is not a valid field name`, `/spec/proposal/requiredFields/${index}`);
    }
    const schemaVersion = proposal['schemaVersion'];
    if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      manifestInvalid('schemaVersion must be a positive integer', '/spec/proposal/schemaVersion');
    }
    proposalDecl = Object.freeze({ path: proposalPath, requiredFields: Object.freeze(requiredFields), schemaVersion });
  }

  let submissionDecl: TaskpackSubmissionDeclaration | undefined;
  if (spec['submission'] !== undefined) {
    const rawSub = requireObject(spec['submission'], '/spec/submission', ['path', 'required']);
    const subPath = normalizeRelativePath(rawSub['path'], '/spec/submission/path');
    if (!/\.json$/i.test(subPath)) {
      manifestInvalid('spec.submission.path must end in .json', '/spec/submission/path');
    }
    pathInsideWritable(subPath, writable, protectedPaths, '/spec/submission/path', legacyPrefixFallback, policyProfile, allowWorkflowWrites, manifestProtectedSet);
    const required = rawSub['required'] === undefined
      ? false
      : requireBoolean(rawSub['required'], '/spec/submission/required');
    submissionDecl = Object.freeze({ path: subPath, required });
  }

  const verification = requireObject(spec['verification'], '/spec/verification', ['localChecks', 'externalGates']);
  const localChecksValue = verification['localChecks'];
  if (!Array.isArray(localChecksValue) || localChecksValue.length > 32) manifestInvalid('spec.verification.localChecks must contain 0..32 entries', '/spec/verification/localChecks');
  const externalGatesValue = verification['externalGates'];
  if (!Array.isArray(externalGatesValue) || externalGatesValue.length > 32) manifestInvalid('spec.verification.externalGates must contain 0..32 entries', '/spec/verification/externalGates');
  const checkIds = new Set<string>();
  const reservedIds = new Set(['scope', 'no-change', 'taskpack-author', 'taskpack-no-change']);
  const allowedLocalCheckImpls = schemaMode === 'v2'
    ? ['json-artifact.v1', 'scope.v1', 'no-change.v1', 'command.v1', 'json-keys-guard.v1', 'line-section-guard.v1', 'evolve-block-guard.v1']
    : ['json-artifact.v1', 'scope.v1', 'no-change.v1', 'command.v1'];

  const relativeToolchainPaths: string[] = [];
  const localChecks: TaskpackV2CheckDeclaration[] = localChecksValue.map((item, index) => {
    const check = requireObject(item, `/spec/verification/localChecks/${index}`, ['id', 'implementation', 'parameters']);
    const checkId = requireIdentifier(check['id'], `/spec/verification/localChecks/${index}/id`);
    if (checkIds.has(checkId)) manifestInvalid('duplicate check id across localChecks and externalGates', `/spec/verification/localChecks/${index}/id`);
    if (reservedIds.has(checkId)) manifestInvalid(`check id "${checkId}" is reserved by the compiler`, `/spec/verification/localChecks/${index}/id`);
    checkIds.add(checkId);
    const implementation = requireString(check['implementation'], `/spec/verification/localChecks/${index}/implementation`, 1, 32);
    if (!allowedLocalCheckImpls.includes(implementation)) {
      manifestInvalid('unsupported local check implementation', `/spec/verification/localChecks/${index}/implementation`);
    }
    if (implementation === 'command.v1') {
      const paramPath = `/spec/verification/localChecks/${index}/parameters`;
      const params = requireObject(check['parameters'], paramPath, [
        'script', 'args', 'timeoutSeconds', 'allowReadOnlyGitHubToken', 'env',
        'toolchainPaths', 'preserveRepoDirName', 'mountReadOnlyGit', 'networkMode', 'mounts',
      ]);
      const script = normalizeRelativePath(params['script'], `${paramPath}/script`);
      if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(script, asProtectedSubtreePattern(protectedPath), false))) {
        throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `command.v1 script "${script}" must reside inside a protected path`, `${paramPath}/script`);
      }
      let args: readonly string[] | undefined;
      if (params['args'] !== undefined) {
        if (!Array.isArray(params['args']) || params['args'].length > 64) {
          manifestInvalid('command.v1 args must be an array of 0..64 strings', `${paramPath}/args`);
        }
        args = Object.freeze(params['args'].map((arg, aIdx) => requireString(arg, `${paramPath}/args/${aIdx}`, 0, 1024)));
      }
      let explicitTimeoutSeconds: number | undefined;
      if (params['timeoutSeconds'] !== undefined) {
        explicitTimeoutSeconds = requireSafeIntInRange(params['timeoutSeconds'], `${paramPath}/timeoutSeconds`, 1, 3_600);
      }
      const allowReadOnlyGitHubToken = params['allowReadOnlyGitHubToken'] === undefined
        ? false
        : requireBoolean(params['allowReadOnlyGitHubToken'], `${paramPath}/allowReadOnlyGitHubToken`);
      let env: readonly string[] | Readonly<Record<string, string>> = Object.freeze([]);
      if (params['env'] !== undefined) {
        if (Array.isArray(params['env'])) {
          const rawEnv = requireStringList(params['env'], `${paramPath}/env`, 0, 16);
          for (const [envIdx, envName] of rawEnv.entries()) {
            if (!COMMAND_ENV_NAME_PATTERN.test(envName)) {
              manifestInvalid(`command.v1 env "${envName}" must match ^[A-Z][A-Z0-9_]{0,63}$`, `${paramPath}/env/${envIdx}`);
            }
            if (isReservedCommandEnvName(envName)) {
              manifestInvalid(`command.v1 env "${envName}" is reserved`, `${paramPath}/env/${envIdx}`);
            }
          }
          env = Object.freeze([...rawEnv]);
        } else if (isPlainObjectRecord(params['env'])) {
          const entries = Object.entries(params['env']);
          if (entries.length > 32) {
            manifestInvalid('command.v1 env map exceeds 32 entries', `${paramPath}/env`);
          }
          const envMap: Record<string, string> = Object.create(null) as Record<string, string>;
          for (const [k, v] of entries) {
            if (FORBIDDEN_KEYS.has(k) || !COMMAND_ENV_NAME_PATTERN.test(k)) {
              manifestInvalid(`command.v1 env "${k}" must match ^[A-Z][A-Z0-9_]{0,63}$`, `${paramPath}/env/${k}`);
            }
            if (isReservedCommandEnvName(k) || FORBIDDEN_LITERAL_COMMAND_ENV_NAMES.has(k)) {
              manifestInvalid(`command.v1 env "${k}" is reserved`, `${paramPath}/env/${k}`);
            }
            envMap[k] = requireString(v, `${paramPath}/env/${k}`, 0, 1024);
          }
          env = Object.freeze(envMap);
        } else {
          manifestInvalid('command.v1 env must be an array of env names or an object of string values', `${paramPath}/env`);
        }
      }
      let toolchainPaths: readonly string[] | undefined;
      if (params['toolchainPaths'] !== undefined) {
        const rawToolchain = requireStringList(params['toolchainPaths'], `${paramPath}/toolchainPaths`, 0, 32);
        toolchainPaths = Object.freeze(rawToolchain.map((entry, tIdx) => {
          const tPath = `${paramPath}/toolchainPaths/${tIdx}`;
          const validated = validateToolchainPath(entry, tPath);
          if (!validated.startsWith('/')) {
            if (!scriptPlacementProtected.some(protectedPath => scopePatternsMayIntersect(validated, asProtectedSubtreePattern(protectedPath), false))) {
              throw new TaskpackError(
                'TASKPACK_SCOPE_VIOLATION',
                `command.v1 toolchainPaths entry "${validated}" must reside inside a protected path`,
                tPath,
              );
            }
            const overlapWritable = writable.find(w => (
              scopePatternsMayIntersect(w, asProtectedSubtreePattern(validated), false)
              || scopePatternsMayIntersect(w, asProtectedSubtreePattern(validated), true)
            ));
            if (overlapWritable !== undefined) {
              throw new TaskpackError(
                'TASKPACK_SCOPE_VIOLATION',
                `command.v1 toolchainPaths entry "${validated}" must not overlap spec.scope.writable "${overlapWritable}"`,
                tPath,
              );
            }
            relativeToolchainPaths.push(validated);
          }
          return validated;
        }));
      }
      const preserveRepoDirName = params['preserveRepoDirName'] === undefined
        ? undefined
        : requireBoolean(params['preserveRepoDirName'], `${paramPath}/preserveRepoDirName`);
      const mountReadOnlyGit = params['mountReadOnlyGit'] === undefined
        ? undefined
        : requireBoolean(params['mountReadOnlyGit'], `${paramPath}/mountReadOnlyGit`);
      if (mountReadOnlyGit === true && options.enforceHostAuthority !== false && options.hostPolicy?.allowPrivileged !== true) {
        throw new TaskpackError(
          'TASKPACK_HOST_BINDING_INVALID',
          'command.v1 parameters.mountReadOnlyGit: true requires operator host authorization (allowPrivileged)',
          `${paramPath}/mountReadOnlyGit`,
        );
      }
      let checkNetworkMode: 'none' | 'loopback-only' | undefined;
      if (params['networkMode'] !== undefined) {
        const nm = requireString(params['networkMode'], `${paramPath}/networkMode`, 1, 32);
        if (nm !== 'none' && nm !== 'loopback-only') {
          manifestInvalid('command.v1 networkMode must be "none" or "loopback-only"', `${paramPath}/networkMode`);
        }
        if (nm === 'loopback-only') {
          if (!resolvedExecution.capabilities.allowCheckNetwork) {
            throw new TaskpackError(
              'TASKPACK_SCOPE_VIOLATION',
              'command.v1 parameters.networkMode: "loopback-only" requires spec.execution.capabilities.allowCheckNetwork: true',
              `${paramPath}/networkMode`,
            );
          }
          if (options.enforceHostAuthority !== false && options.hostPolicy?.allowPrivileged !== true) {
            throw new TaskpackError(
              'TASKPACK_HOST_BINDING_INVALID',
              'command.v1 parameters.networkMode: "loopback-only" requires operator host authorization (allowPrivileged)',
              `${paramPath}/networkMode`,
            );
          }
        }
        checkNetworkMode = nm;
      }

      let mounts: readonly ResolvedCommandMount[] | undefined;
      if (params['mounts'] !== undefined) {
        mounts = normalizeCommandMountList(params['mounts'], `${paramPath}/mounts`);
        if (mounts.length > 0 && options.enforceHostAuthority !== false) {
          if (options.hostPolicy?.allowPrivileged !== true) {
            throw new TaskpackError(
              'TASKPACK_HOST_BINDING_INVALID',
              'command.v1 parameters.mounts requires operator host authorization (allowPrivileged)',
              `${paramPath}/mounts`,
            );
          }
          for (const [mIdx, mount] of mounts.entries()) {
            if (!isHostMountAuthorized(mount.source, options.hostPolicy?.allowedHostMounts)) {
              throw new TaskpackError(
                'TASKPACK_HOST_BINDING_INVALID',
                `command.v1 mount source "${mount.source}" is not authorized by operator hostPolicy.allowedHostMounts`,
                `${paramPath}/mounts/${mIdx}/source`,
              );
            }
          }
        }
      }

      const compiledParams: Record<string, TaskpackCheckParameterValue> = {
        script,
        ...(args !== undefined ? { args } : {}),
        ...(explicitTimeoutSeconds !== undefined ? { timeoutSeconds: explicitTimeoutSeconds } : {}),
        allowReadOnlyGitHubToken,
        env,
        ...(toolchainPaths !== undefined ? { toolchainPaths } : {}),
        ...(preserveRepoDirName !== undefined ? { preserveRepoDirName } : {}),
        ...(mountReadOnlyGit !== undefined ? { mountReadOnlyGit } : {}),
        ...(checkNetworkMode !== undefined ? { networkMode: checkNetworkMode } : {}),
        ...(mounts !== undefined && mounts.length > 0 ? { mounts } : {}),
      };
      return Object.freeze({
        id: checkId,
        implementation: 'command.v1' as const,
        parameters: Object.freeze(compiledParams),
      });
    }
    if (implementation === 'json-keys-guard.v1') {
      const paramPath = `/spec/verification/localChecks/${index}/parameters`;
      const params = requireObject(check['parameters'], paramPath, ['path', 'allowedPointers']);
      const targetPath = normalizeRelativePath(params['path'], `${paramPath}/path`);
      const rawPointers = requireStringList(params['allowedPointers'], `${paramPath}/allowedPointers`, 1, 128);
      const rfc6901PointerPattern = /^(?:\/(?:[^~/]|~[01])*)+$/;
      for (const [pIdx, pointer] of rawPointers.entries()) {
        if (pointer.length > 256 || !rfc6901PointerPattern.test(pointer)) {
          manifestInvalid(`json-keys-guard.v1 allowedPointer "${pointer}" must be a valid non-root RFC 6901 JSON Pointer of at most 256 characters`, `${paramPath}/allowedPointers/${pIdx}`);
        }
      }
      return Object.freeze({
        id: checkId,
        implementation: 'json-keys-guard.v1' as const,
        parameters: Object.freeze({
          path: targetPath,
          allowedPointers: Object.freeze([...rawPointers]),
        }),
      });
    }
    if (implementation === 'line-section-guard.v1') {
      const paramPath = `/spec/verification/localChecks/${index}/parameters`;
      const params = requireObject(check['parameters'], paramPath, ['path', 'startMarker', 'endMarker']);
      const targetPath = normalizeRelativePath(params['path'], `${paramPath}/path`);
      const startMarker = requireString(params['startMarker'], `${paramPath}/startMarker`, 1, 256);
      const endMarker = requireString(params['endMarker'], `${paramPath}/endMarker`, 1, 256);
      if (/[\r\n]/.test(startMarker)) {
        manifestInvalid('line-section-guard.v1 startMarker must not contain newline characters', `${paramPath}/startMarker`);
      }
      if (/[\r\n]/.test(endMarker)) {
        manifestInvalid('line-section-guard.v1 endMarker must not contain newline characters', `${paramPath}/endMarker`);
      }
      if (startMarker === endMarker) {
        manifestInvalid('line-section-guard.v1 startMarker and endMarker must be distinct', paramPath);
      }
      return Object.freeze({
        id: checkId,
        implementation: 'line-section-guard.v1' as const,
        parameters: Object.freeze({
          path: targetPath,
          startMarker,
          endMarker,
        }),
      });
    }
    if (implementation === 'evolve-block-guard.v1') {
      const paramPath = `/spec/verification/localChecks/${index}/parameters`;
      const params = requireNullProtoObject(check['parameters'], paramPath, ['files', 'allowedBlockIds', 'maxBlockBytes']);
      const rawFiles = params['files'];
      if (!Array.isArray(rawFiles) || rawFiles.length < 1 || rawFiles.length > EVOLVE_BLOCK_MAX_FILES) {
        manifestInvalid(`evolve-block-guard.v1 files must contain 1..${EVOLVE_BLOCK_MAX_FILES} repo-relative paths`, `${paramPath}/files`);
      }
      const seenFiles = new Set<string>();
      const files = Object.freeze(rawFiles.map((entry, fIdx) => {
        const fPath = `${paramPath}/files/${fIdx}`;
        const file = requireString(entry, fPath, 1, 1024);
        const folded = file.normalize('NFC').toLowerCase();
        if (!isValidEvolveGuardPath(file)) {
          manifestInvalid(`evolve-block-guard.v1 file "${file}" must be a safe repo-relative path outside .git and .github/workflows`, fPath);
        }
        if (seenFiles.has(folded)) {
          manifestInvalid(`duplicate evolve-block-guard.v1 file "${file}"`, fPath);
        }
        seenFiles.add(folded);
        return file;
      }));
      let allowedBlockIds: readonly string[] | undefined;
      if (params['allowedBlockIds'] !== undefined) {
        const rawBlockIds = params['allowedBlockIds'];
        if (!Array.isArray(rawBlockIds) || rawBlockIds.length < 1 || rawBlockIds.length > EVOLVE_BLOCK_MAX_ALLOWED_IDS) {
          manifestInvalid(`evolve-block-guard.v1 allowedBlockIds must contain 1..${EVOLVE_BLOCK_MAX_ALLOWED_IDS} block IDs`, `${paramPath}/allowedBlockIds`);
        }
        const seenBlockIds = new Set<string>();
        allowedBlockIds = Object.freeze(rawBlockIds.map((entry, bIdx) => {
          const bPath = `${paramPath}/allowedBlockIds/${bIdx}`;
          const blockId = requireString(entry, bPath, 1, EVOLVE_BLOCK_MAX_ID_LENGTH);
          if (!isValidEvolveBlockId(blockId)) {
            manifestInvalid(`evolve-block-guard.v1 block ID "${blockId}" is invalid`, bPath);
          }
          if (seenBlockIds.has(blockId)) {
            manifestInvalid(`duplicate evolve-block-guard.v1 block ID "${blockId}"`, bPath);
          }
          seenBlockIds.add(blockId);
          return blockId;
        }));
      }
      let maxBlockBytes: number | undefined;
      if (params['maxBlockBytes'] !== undefined) {
        maxBlockBytes = requireSafeIntInRange(params['maxBlockBytes'], `${paramPath}/maxBlockBytes`, 1, Number.MAX_SAFE_INTEGER);
      }
      return Object.freeze({
        id: checkId,
        implementation: 'evolve-block-guard.v1' as const,
        parameters: Object.freeze({
          files,
          ...(allowedBlockIds !== undefined ? { allowedBlockIds } : {}),
          ...(maxBlockBytes !== undefined ? { maxBlockBytes } : {}),
        }),
      });
    }
    const parametersKey = Object.hasOwn(check, 'parameters') ? 'parameters' : '';
    const record: {
      id: string;
      implementation: 'json-artifact.v1' | 'scope.v1' | 'no-change.v1';
      parameters?: Readonly<Record<string, string | number | boolean | null>>;
    } = {
      id: checkId,
      implementation: implementation as 'json-artifact.v1' | 'scope.v1' | 'no-change.v1',
    };
    if (parametersKey !== '') record.parameters = requireParameters(check['parameters'], `/spec/verification/localChecks/${index}/parameters`);
    return Object.freeze(record);
  });

  const commandScripts = localChecks
    .filter(c => c.implementation === 'command.v1')
    .map(c => String(c.parameters?.['script'] ?? ''))
    .filter(s => s.length > 0);

  const targetMatrixById = new Map<string, TargetMatrixCell>(
    (target?.matrix ?? []).map(cell => [cell.id, cell] as const),
  );

  const externalGates: TaskpackExternalGateDeclaration[] = externalGatesValue.map((item, index) => {
    const gPath = `/spec/verification/externalGates/${index}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      manifestInvalid('expected an object', gPath);
    }
    const proto: unknown = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) {
      manifestInvalid('expected an object', gPath);
    }
    const rawGateRecord = item as Record<string, Json>;
    let declaredImplementation: TaskpackExternalGateImplementation | undefined;
    if (Object.hasOwn(rawGateRecord, 'implementation') && rawGateRecord['implementation'] !== undefined) {
      const rawImpl = rawGateRecord['implementation'];
      if (rawImpl !== 'gate.v1' && rawImpl !== 'benchmark-gate.v1') {
        manifestInvalid('external gate implementation must be "gate.v1" or "benchmark-gate.v1"', `${gPath}/implementation`);
      }
      declaredImplementation = rawImpl;
    }
    const effectiveImplementation: TaskpackExternalGateImplementation = declaredImplementation ?? 'gate.v1';

    if (effectiveImplementation === 'benchmark-gate.v1') {
      for (const forbidden of ['url', 'signingCredentialRef', 'authCredentialRef'] as const) {
        if (Object.hasOwn(rawGateRecord, forbidden)) {
          manifestInvalid(
            `benchmark-gate.v1 external gate forbids manifest-level "${forbidden}" override; bind endpoints via host gateEndpoints`,
            `${gPath}/${forbidden}`,
          );
        }
      }
      const gate = requireNullProtoObject(item, gPath, [
        'id',
        'implementation',
        'gateId',
        'endpointId',
        'required',
        'targetCellId',
        'heldOutWorkloadId',
        'maxPreemptions',
        'allowSyntheticHardwareProbe',
        'metricThresholds',
      ]);
      const gateCheckId = requireIdentifier(gate['id'], `${gPath}/id`);
      if (checkIds.has(gateCheckId)) manifestInvalid('duplicate check id across localChecks and externalGates', `${gPath}/id`);
      if (reservedIds.has(gateCheckId)) manifestInvalid(`check id "${gateCheckId}" is reserved by the compiler`, `${gPath}/id`);
      checkIds.add(gateCheckId);
      const endpointId = requireIdentifier(gate['endpointId'], `${gPath}/endpointId`);
      if (endpointId === LOCAL_COMMAND_GATE_ENDPOINT_ID) {
        manifestInvalid(
          `endpointId "${LOCAL_COMMAND_GATE_ENDPOINT_ID}" is reserved for command.v1 local checks`,
          `${gPath}/endpointId`,
        );
      }
      const gateId = requirePrintableAscii(gate['gateId'], `${gPath}/gateId`, 1, 128);
      const required = requireBoolean(gate['required'], `${gPath}/required`);
      const targetCellId = requireIdentifier(gate['targetCellId'], `${gPath}/targetCellId`);
      const matchedCell = targetMatrixById.get(targetCellId);
      if (matchedCell === undefined) {
        manifestInvalid(
          `benchmark-gate.v1 targetCellId "${targetCellId}" does not match any declared spec.target.matrix cell`,
          `${gPath}/targetCellId`,
        );
      }
      if (matchedCell.hardware === undefined) {
        manifestInvalid(
          `benchmark-gate.v1 targetCellId "${targetCellId}" references a spec.target.matrix cell without hardware metadata`,
          `${gPath}/targetCellId`,
        );
      }
      const heldOutWorkloadId = requireIdentifier(gate['heldOutWorkloadId'], `${gPath}/heldOutWorkloadId`);
      const maxPreemptions = gate['maxPreemptions'] === undefined
        ? undefined
        : requireSafeIntInRange(gate['maxPreemptions'], `${gPath}/maxPreemptions`, 0, 16);
      const allowSyntheticHardwareProbe = gate['allowSyntheticHardwareProbe'] === undefined
        ? undefined
        : requireBoolean(gate['allowSyntheticHardwareProbe'], `${gPath}/allowSyntheticHardwareProbe`);
      let metricThresholds: readonly MetricThresholdRule[] | undefined;
      if (gate['metricThresholds'] !== undefined) {
        const rawThresholds = gate['metricThresholds'];
        if (!Array.isArray(rawThresholds) || rawThresholds.length > LIMITS.metricThresholds) {
          manifestInvalid(
            `benchmark-gate.v1 metricThresholds must contain 0..${LIMITS.metricThresholds} entries`,
            `${gPath}/metricThresholds`,
          );
        }
        metricThresholds = Object.freeze(
          rawThresholds.map((rule, rIdx) => validateMetricThresholdRule(rule, `${gPath}/metricThresholds/${rIdx}`)),
        );
      }
      return Object.freeze({
        id: gateCheckId,
        implementation: 'benchmark-gate.v1' as const,
        gateId,
        endpointId,
        required,
        targetCellId,
        heldOutWorkloadId,
        ...(maxPreemptions === undefined ? {} : { maxPreemptions }),
        ...(allowSyntheticHardwareProbe === undefined ? {} : { allowSyntheticHardwareProbe }),
        ...(metricThresholds === undefined ? {} : { metricThresholds }),
      });
    }

    const gate = requireNullProtoObject(item, gPath, [
      'id', 'implementation', 'gateId', 'endpointId', 'required', 'signingCredentialRef', 'authCredentialRef', 'url',
    ]);
    const gateCheckId = requireIdentifier(gate['id'], `${gPath}/id`);
    if (checkIds.has(gateCheckId)) manifestInvalid('duplicate check id across localChecks and externalGates', `${gPath}/id`);
    if (reservedIds.has(gateCheckId)) manifestInvalid(`check id "${gateCheckId}" is reserved by the compiler`, `${gPath}/id`);
    checkIds.add(gateCheckId);
    const endpointId = requireIdentifier(gate['endpointId'], `${gPath}/endpointId`);
    if (endpointId === LOCAL_COMMAND_GATE_ENDPOINT_ID) {
      manifestInvalid(
        `endpointId "${LOCAL_COMMAND_GATE_ENDPOINT_ID}" is reserved for command.v1 local checks`,
        `${gPath}/endpointId`,
      );
    }
    let signingCredentialRef: string | undefined;
    if (gate['signingCredentialRef'] !== undefined) {
      signingCredentialRef = requireString(gate['signingCredentialRef'], `${gPath}/signingCredentialRef`, 1, 64);
      if (!isValidCredentialRef(signingCredentialRef)) {
        manifestInvalid('invalid signingCredentialRef', `${gPath}/signingCredentialRef`);
      }
    }
    let authCredentialRef: string | undefined;
    if (gate['authCredentialRef'] !== undefined) {
      authCredentialRef = requireString(gate['authCredentialRef'], `${gPath}/authCredentialRef`, 1, 64);
      if (!isValidCredentialRef(authCredentialRef)) {
        manifestInvalid('invalid authCredentialRef', `${gPath}/authCredentialRef`);
      }
    }
    let url: string | undefined;
    if (gate['url'] !== undefined) {
      const urlStr = requireString(gate['url'], `${gPath}/url`, 1, 2048);
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        manifestInvalid('external gate url is not a valid URL', `${gPath}/url`);
      }
      if (
        parsedUrl.href !== urlStr
        || parsedUrl.username !== ''
        || parsedUrl.password !== ''
        || parsedUrl.hash !== ''
        || parsedUrl.search !== ''
      ) {
        manifestInvalid('external gate url must be a normalized URL without credentials, query strings, or fragments', `${gPath}/url`);
      }
      const isLoopback = (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === '[::1]') && parsedUrl.port !== '';
      if (parsedUrl.protocol !== 'https:' && !(options.allowLoopbackHttp === true && parsedUrl.protocol === 'http:' && isLoopback)) {
        manifestInvalid('external gate url must use https:// or explicit-port loopback http:// when allowLoopbackHttp is enabled', `${gPath}/url`);
      }
      url = urlStr;
    }
    return Object.freeze({
      id: gateCheckId,
      ...(declaredImplementation === undefined ? {} : { implementation: declaredImplementation }),
      gateId: requireIdentifier(gate['gateId'], `${gPath}/gateId`),
      endpointId,
      required: requireBoolean(gate['required'], `${gPath}/required`),
      ...(signingCredentialRef === undefined ? {} : { signingCredentialRef }),
      ...(authCredentialRef === undefined ? {} : { authCredentialRef }),
      ...(url === undefined ? {} : { url }),
    });
  });

  // Optional `spec.publication` (defaults to `{ mode: 'disabled' }`; branch/title required only for `pull_request`).
  let publicationRecord: TaskpackPublicationDeclaration;
  if (spec['publication'] === undefined) {
    publicationRecord = Object.freeze({ mode: 'disabled' as const });
  } else {
    const publication = requireObject(spec['publication'], '/spec/publication', [
      'mode', 'targetBranch', 'headBranchPrefix', 'titleTemplate', 'bodyTemplate',
    ]);
    const publicationMode = requireString(publication['mode'], '/spec/publication/mode', 1, 16);
    if (publicationMode !== 'pull_request' && publicationMode !== 'disabled') {
      manifestInvalid('publication mode must be pull_request or disabled', '/spec/publication/mode');
    }
    const validateTargetBranch = (val: unknown): string => {
      const tb = requireString(val, '/spec/publication/targetBranch', 1, 128);
      if (!TARGET_BRANCH_PATTERN.test(tb)) manifestInvalid('targetBranch is not a valid branch name', '/spec/publication/targetBranch');
      return tb;
    };
    const validateHeadBranchPrefix = (val: unknown): string => {
      const hbp = requireString(val, '/spec/publication/headBranchPrefix', 1, 64);
      const trimmed = hbp.replace(/\/$/, '');
      const segments = trimmed.split('/');
      if (
        hbp.includes('//')
        || hbp.startsWith('/')
        || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/.test(trimmed)
        || segments.some(seg => seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.lock'))
      ) {
        manifestInvalid('headBranchPrefix is not a valid branch prefix', '/spec/publication/headBranchPrefix');
      }
      return hbp;
    };
    const bodyTemplate = publication['bodyTemplate'] === undefined
      ? undefined
      : requireMultilineString(publication['bodyTemplate'], '/spec/publication/bodyTemplate', 1, MAX_STRING);

    if (publicationMode === 'pull_request') {
      const targetBranch = validateTargetBranch(publication['targetBranch']);
      const headBranchPrefix = validateHeadBranchPrefix(publication['headBranchPrefix']);
      const titleTemplate = requireString(publication['titleTemplate'], '/spec/publication/titleTemplate', 1, 256);
      publicationRecord = Object.freeze({
        mode: 'pull_request' as const,
        targetBranch,
        headBranchPrefix,
        titleTemplate,
        ...(bodyTemplate === undefined ? {} : { bodyTemplate }),
      });
    } else {
      const targetBranch = publication['targetBranch'] === undefined
        ? undefined
        : validateTargetBranch(publication['targetBranch']);
      const headBranchPrefix = publication['headBranchPrefix'] === undefined
        ? undefined
        : validateHeadBranchPrefix(publication['headBranchPrefix']);
      const titleTemplate = publication['titleTemplate'] === undefined
        ? undefined
        : requireString(publication['titleTemplate'], '/spec/publication/titleTemplate', 1, 256);
      publicationRecord = Object.freeze({
        mode: 'disabled' as const,
        ...(targetBranch === undefined ? {} : { targetBranch }),
        ...(headBranchPrefix === undefined ? {} : { headBranchPrefix }),
        ...(titleTemplate === undefined ? {} : { titleTemplate }),
        ...(bodyTemplate === undefined ? {} : { bodyTemplate }),
      });
    }
  }

  // Optional `spec.memory` (defaults to `<controlRoot>/memory/default`, `apply: 'disabled'`, `onNoModelBudget: 'skip'`).
  const memoryRoot = `${controlRoot}/memory`;
  let memoryRecord: TaskpackMemoryDeclaration;
  if (spec['memory'] === undefined) {
    const defaultDirectory = `${memoryRoot}/default`;
    const memoryOverlap = writable.find(entry => scopePatternsMayIntersect(entry, `${defaultDirectory}/**`, false));
    if (memoryOverlap !== undefined) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `memory directory "${defaultDirectory}" overlaps writable path "${memoryOverlap}"`, '/spec/memory/directory');
    }
    memoryRecord = Object.freeze({
      directory: defaultDirectory,
      apply: 'disabled' as const,
      onNoModelBudget: 'skip' as const,
      ttlDays: DEFAULT_MEMORY_TTL_DAYS,
      maxEntries: DEFAULT_MEMORY_MAX_ENTRIES,
      maxPromptEntries: DEFAULT_MEMORY_MAX_PROMPT_ENTRIES,
      checkCodeFingerprint: false,
      checkUpstreamVersions: false,
      publishOnFailure: false,
      skipCi: true,
    });
  } else {
    const memory = requireObject(spec['memory'], '/spec/memory', [
      'directory', 'apply', 'onNoModelBudget', 'ttlDays', 'maxEntries', 'maxPromptEntries',
      'checkCodeFingerprint', 'checkUpstreamVersions', 'publishOnFailure', 'skipCi',
    ]);
    const memoryDirectory = normalizeRelativePath(memory['directory'], '/spec/memory/directory');
    if (!pathCoveredBy(memoryDirectory, memoryRoot)) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `memory directory must be under ${memoryRoot}`, '/spec/memory/directory');
    }
    const memoryOverlap = writable.find(entry => scopePatternsMayIntersect(entry, `${memoryDirectory}/**`, false));
    if (memoryOverlap !== undefined) {
      throw new TaskpackError('TASKPACK_SCOPE_VIOLATION', `memory directory "${memoryDirectory}" overlaps writable path "${memoryOverlap}"`, '/spec/memory/directory');
    }
    const applyRaw = requireString(memory['apply'], '/spec/memory/apply', 1, 32);
    if (
      applyRaw !== 'separate-pull-request'
      && applyRaw !== 'inline-with-candidate'
      && applyRaw !== 'local-only'
      && applyRaw !== 'disabled'
    ) {
      manifestInvalid('memory apply must be separate-pull-request, inline-with-candidate, local-only, or disabled', '/spec/memory/apply');
    }
    const apply: TaskpackMemoryApplyMode = applyRaw;
    let onNoModelBudget: TaskpackMemoryNoBudgetMode;
    if (memory['onNoModelBudget'] === undefined) {
      if (apply === 'disabled') {
        onNoModelBudget = 'skip';
      } else {
        manifestInvalid('onNoModelBudget must be deterministic-observations-only or skip', '/spec/memory/onNoModelBudget');
      }
    } else {
      const rawNoBudget = requireString(memory['onNoModelBudget'], '/spec/memory/onNoModelBudget', 1, 48);
      if (rawNoBudget !== 'deterministic-observations-only' && rawNoBudget !== 'skip') {
        manifestInvalid('onNoModelBudget must be deterministic-observations-only or skip', '/spec/memory/onNoModelBudget');
      }
      onNoModelBudget = rawNoBudget;
    }
    const ttlDays = memory['ttlDays'] === undefined
      ? DEFAULT_MEMORY_TTL_DAYS
      : requireSafeIntInRange(memory['ttlDays'], '/spec/memory/ttlDays', 1, 365);
    const maxEntries = memory['maxEntries'] === undefined
      ? DEFAULT_MEMORY_MAX_ENTRIES
      : requireSafeIntInRange(memory['maxEntries'], '/spec/memory/maxEntries', 1, 512);
    const maxPromptEntries = memory['maxPromptEntries'] === undefined
      ? DEFAULT_MEMORY_MAX_PROMPT_ENTRIES
      : requireSafeIntInRange(memory['maxPromptEntries'], '/spec/memory/maxPromptEntries', 1, 128);
    const checkCodeFingerprint = memory['checkCodeFingerprint'] === undefined
      ? false
      : requireBoolean(memory['checkCodeFingerprint'], '/spec/memory/checkCodeFingerprint');
    const checkUpstreamVersions = memory['checkUpstreamVersions'] === undefined
      ? false
      : requireBoolean(memory['checkUpstreamVersions'], '/spec/memory/checkUpstreamVersions');
    const publishOnFailure = memory['publishOnFailure'] === undefined
      ? false
      : requireBoolean(memory['publishOnFailure'], '/spec/memory/publishOnFailure');
    const skipCi = memory['skipCi'] === undefined
      ? apply !== 'inline-with-candidate'
      : requireBoolean(memory['skipCi'], '/spec/memory/skipCi');

    memoryRecord = Object.freeze({
      directory: memoryDirectory,
      apply,
      onNoModelBudget,
      ttlDays,
      maxEntries,
      maxPromptEntries,
      checkCodeFingerprint,
      checkUpstreamVersions,
      publishOnFailure,
      skipCi,
    });
  }

  // Optional `spec.triggers` (omitted normalizes to all-false and empty arrays).
  let triggersRecord: TaskpackTriggersDeclaration;
  if (spec['triggers'] === undefined) {
    triggersRecord = Object.freeze({
      schedule: false,
      workflowDispatch: false,
      releasePublished: false,
      commentCommands: Object.freeze([] as readonly TaskpackCommentCommand[]),
      commentPrefixes: Object.freeze([] as readonly string[]),
    });
  } else {
    const triggers = requireObject(spec['triggers'], '/spec/triggers', [
      'schedule', 'workflowDispatch', 'releasePublished', 'commentCommands', 'commentPrefixes', 'events',
    ]);
    const hasEvents = triggers['events'] !== undefined;
    const schedule = hasEvents && triggers['schedule'] === undefined
      ? false
      : requireBoolean(triggers['schedule'], '/spec/triggers/schedule');
    const workflowDispatch = hasEvents && triggers['workflowDispatch'] === undefined
      ? false
      : requireBoolean(triggers['workflowDispatch'], '/spec/triggers/workflowDispatch');
    const releasePublished = hasEvents && triggers['releasePublished'] === undefined
      ? false
      : requireBoolean(triggers['releasePublished'], '/spec/triggers/releasePublished');
    const commentCommandsValue = hasEvents && triggers['commentCommands'] === undefined
      ? []
      : triggers['commentCommands'];
    if (!Array.isArray(commentCommandsValue) || commentCommandsValue.length > TASKPACK_COMMENT_COMMANDS.length) {
      manifestInvalid(`commentCommands must contain 0..${TASKPACK_COMMENT_COMMANDS.length} entries`, '/spec/triggers/commentCommands');
    }
    const seenCommands = new Set<string>();
    const commentCommands = commentCommandsValue.map((item, index) => {
      const command = requireString(item, `/spec/triggers/commentCommands/${index}`, 1, 8);
      if (!(TASKPACK_COMMENT_COMMANDS as readonly string[]).includes(command)) manifestInvalid(`unsupported comment command "${command}"`, '/spec/triggers/commentCommands');
      if (seenCommands.has(command)) manifestInvalid('duplicate comment command', '/spec/triggers/commentCommands');
      seenCommands.add(command);
      return command as TaskpackCommentCommand;
    });
    const commentPrefixesValue = triggers['commentPrefixes'];
    const commentPrefixes = commentPrefixesValue === undefined
      ? (hasEvents && commentCommands.length === 0 ? Object.freeze([] as readonly string[]) : DEFAULT_COMMENT_PREFIXES)
      : requireStringList(commentPrefixesValue, '/spec/triggers/commentPrefixes', 1, 8).map((entry, index) => {
        if (!COMMENT_PREFIX_PATTERN.test(entry)) manifestInvalid(`comment prefix "${entry}" must match /<token>`, `/spec/triggers/commentPrefixes/${index}`);
        return entry;
      });
    const events = hasEvents
      ? validateTriggerEventsDeclaration(triggers['events'], '/spec/triggers/events')
      : undefined;
    triggersRecord = Object.freeze({
      schedule,
      workflowDispatch,
      releasePublished,
      commentCommands: Object.freeze(commentCommands),
      commentPrefixes: Object.freeze(commentPrefixes),
      ...(events === undefined ? {} : { events }),
    });
  }

  if (policyProfile === 'github' && options.requireDeclaredTrigger === true && !hasAnyDeclaredGitHubTrigger(triggersRecord)) {
    throw new TaskpackError(
      'TASKPACK_TRIGGER_UNSUPPORTED',
      'manifest declares no enabled GitHub triggers under policyProfile "github"',
      '/spec/triggers',
    );
  }

  const baselineAlignment: ResolvedBaselineAlignmentConfig | undefined =
    Object.hasOwn(spec, 'baselineAlignment') && spec['baselineAlignment'] !== undefined
      ? validateBaselineAlignmentDeclaration(spec['baselineAlignment'], '/spec/baselineAlignment')
      : undefined;

  let sandbox: TaskpackSandboxDeclaration | undefined;
  if (spec['sandbox'] !== undefined) {
    const rawSandbox = requireObject(spec['sandbox'], '/spec/sandbox', ['preferredBackends', 'networkMode', 'requiredCapabilities', 'deniedReadPaths']);
    const allowedBackends: readonly SandboxBackendId[] = ['macos-seatbelt', 'linux-bwrap', 'linux-landlock', 'docker', 'direct-dedicated'];
    const allowedCapabilities: readonly SandboxCapability[] = [
      'filesystemReadContainment', 'filesystemWriteContainment', 'protectedPathReadOnlyMask',
      'networkIsolation', 'processTreeCleanup', 'syscallFiltering',
    ];
    let preferredBackends: readonly SandboxBackendId[] | undefined;
    if (rawSandbox['preferredBackends'] !== undefined) {
      preferredBackends = Object.freeze(
        requireStringList(rawSandbox['preferredBackends'], '/spec/sandbox/preferredBackends', 1, 5).map((item, idx) => {
          if (!(allowedBackends as readonly string[]).includes(item)) {
            manifestInvalid(`unsupported sandbox backend "${item}"`, `/spec/sandbox/preferredBackends/${idx}`);
          }
          return item as SandboxBackendId;
        }),
      );
    }
    let networkMode: SandboxNetworkMode | undefined;
    if (rawSandbox['networkMode'] !== undefined) {
      const modeStr = requireString(rawSandbox['networkMode'], '/spec/sandbox/networkMode', 1, 32);
      if (modeStr !== 'none' && modeStr !== 'loopback-only' && modeStr !== 'allow-outbound') {
        manifestInvalid(`unsupported sandbox networkMode "${modeStr}"`, '/spec/sandbox/networkMode');
      }
      if (modeStr === 'allow-outbound' && !resolvedExecution.capabilities.allowAgentNetwork) {
        throw new TaskpackError(
          'TASKPACK_SCOPE_VIOLATION',
          'spec.sandbox.networkMode "allow-outbound" requires spec.execution.capabilities.allowAgentNetwork: true',
          '/spec/sandbox/networkMode',
        );
      }
      networkMode = modeStr;
    }
    let requiredCapabilities: readonly SandboxCapability[] | undefined;
    if (rawSandbox['requiredCapabilities'] !== undefined) {
      requiredCapabilities = Object.freeze(
        requireStringList(rawSandbox['requiredCapabilities'], '/spec/sandbox/requiredCapabilities', 0, 6).map((item, idx) => {
          if (!(allowedCapabilities as readonly string[]).includes(item)) {
            manifestInvalid(`unsupported sandbox capability "${item}"`, `/spec/sandbox/requiredCapabilities/${idx}`);
          }
          return item as SandboxCapability;
        }),
      );
    }
    let deniedReadPaths: readonly string[] | undefined;
    if (rawSandbox['deniedReadPaths'] !== undefined) {
      deniedReadPaths = Object.freeze(
        requireStringList(rawSandbox['deniedReadPaths'], '/spec/sandbox/deniedReadPaths', 0, 64).map((entry, idx) => {
          const itemPath = `/spec/sandbox/deniedReadPaths/${idx}`;
          if (entry.startsWith('~/')) {
            return `~/${normalizeRelativePath(entry.slice(2), itemPath)}`;
          }
          return normalizeRelativePath(entry, itemPath);
        }),
      );
    }
    const sandboxObj: {
      preferredBackends?: readonly SandboxBackendId[];
      networkMode?: SandboxNetworkMode;
      requiredCapabilities?: readonly SandboxCapability[];
      deniedReadPaths?: readonly string[];
    } = {};
    if (networkMode !== undefined) sandboxObj.networkMode = networkMode;
    if (preferredBackends !== undefined) sandboxObj.preferredBackends = preferredBackends;
    if (requiredCapabilities !== undefined) sandboxObj.requiredCapabilities = requiredCapabilities;
    if (deniedReadPaths !== undefined) sandboxObj.deniedReadPaths = deniedReadPaths;
    sandbox = Object.freeze(sandboxObj);
  }

  let decisions: TaskpackDecisionsDeclaration | undefined;
  if (spec['decisions'] !== undefined) {
    const rawDecisions = requireObject(spec['decisions'], '/spec/decisions', [
      'enabled', 'provider', 'disclosurePolicy', 'minConfidence', 'confirmThreshold',
      'hardDeadlineMs', 'maxAttempts', 'allowImages', 'triageRules',
    ]);
    const enabled = requireBoolean(rawDecisions['enabled'], '/spec/decisions/enabled');
    const allowedProviders: readonly TaskpackDecisionProviderKind[] = [
      'typesafe-jev', 'openai-decisions', 'startlux-decision', 'microsoft-decision',
      'perplexity-decider', 'cloudflare-clef', 'liquid-d1',
    ];
    const allowedDisclosures: readonly TaskpackDecisionDisclosurePolicy[] = [
      'disabled', 'repo-approved-redacted-evidence', 'public-metadata-only',
    ];
    const decisionsObj: {
      enabled: boolean;
      provider?: TaskpackDecisionProviderKind;
      disclosurePolicy?: TaskpackDecisionDisclosurePolicy;
      minConfidence?: number;
      confirmThreshold?: number;
      hardDeadlineMs?: number;
      maxAttempts?: 1 | 2;
      allowImages?: boolean;
      triageRules?: readonly TaskpackDecisionTriageRule[];
    } = { enabled };
    if (rawDecisions['provider'] !== undefined) {
      const providerStr = requireString(rawDecisions['provider'], '/spec/decisions/provider', 1, 64);
      if (!(allowedProviders as readonly string[]).includes(providerStr)) {
        manifestInvalid(`unsupported decisions provider "${providerStr}"`, '/spec/decisions/provider');
      }
      decisionsObj.provider = providerStr as TaskpackDecisionProviderKind;
    }
    if (rawDecisions['disclosurePolicy'] !== undefined) {
      const disclosureStr = requireString(rawDecisions['disclosurePolicy'], '/spec/decisions/disclosurePolicy', 1, 64);
      if (!(allowedDisclosures as readonly string[]).includes(disclosureStr)) {
        manifestInvalid(`unsupported decisions disclosurePolicy "${disclosureStr}"`, '/spec/decisions/disclosurePolicy');
      }
      decisionsObj.disclosurePolicy = disclosureStr as TaskpackDecisionDisclosurePolicy;
    }
    if (rawDecisions['minConfidence'] !== undefined) {
      const minConf = rawDecisions['minConfidence'];
      if (typeof minConf !== 'number' || !Number.isFinite(minConf) || minConf < 0.5 || minConf > 1) {
        manifestInvalid('decisions.minConfidence must be a finite number in [0.5, 1.0]', '/spec/decisions/minConfidence');
      }
      decisionsObj.minConfidence = minConf;
    }
    if (rawDecisions['confirmThreshold'] !== undefined) {
      const confirmThresh = rawDecisions['confirmThreshold'];
      if (typeof confirmThresh !== 'number' || !Number.isFinite(confirmThresh) || confirmThresh < 0 || confirmThresh > 1) {
        manifestInvalid('decisions.confirmThreshold must be a finite number in [0.0, 1.0]', '/spec/decisions/confirmThreshold');
      }
      decisionsObj.confirmThreshold = confirmThresh;
    }
    const effectiveConfirmThresh = decisionsObj.confirmThreshold ?? DEFAULT_DECISION_CONFIRM_THRESHOLD;
    const effectiveMinConf = decisionsObj.minConfidence ?? DEFAULT_DECISION_MIN_CONFIDENCE;
    if (effectiveConfirmThresh > effectiveMinConf) {
      manifestInvalid('decisions.confirmThreshold must not exceed minConfidence', '/spec/decisions/confirmThreshold');
    }
    if (rawDecisions['hardDeadlineMs'] !== undefined) {
      const deadline = rawDecisions['hardDeadlineMs'];
      if (typeof deadline !== 'number' || !Number.isSafeInteger(deadline) || deadline < 100 || deadline > 30_000) {
        manifestInvalid('decisions.hardDeadlineMs must be an integer in [100, 30000]', '/spec/decisions/hardDeadlineMs');
      }
      decisionsObj.hardDeadlineMs = deadline;
    }
    if (rawDecisions['maxAttempts'] !== undefined) {
      const attempts = rawDecisions['maxAttempts'];
      if (attempts !== 1 && attempts !== 2) {
        manifestInvalid('decisions.maxAttempts must be 1 or 2', '/spec/decisions/maxAttempts');
      }
      decisionsObj.maxAttempts = attempts;
    }
    if (rawDecisions['allowImages'] !== undefined) {
      decisionsObj.allowImages = requireBoolean(rawDecisions['allowImages'], '/spec/decisions/allowImages');
    }
    if (rawDecisions['triageRules'] !== undefined) {
      const rawRules = rawDecisions['triageRules'];
      if (!Array.isArray(rawRules) || rawRules.length > MAX_DECISION_TRIAGE_RULES) {
        manifestInvalid(`decisions.triageRules must be an array of 0..${MAX_DECISION_TRIAGE_RULES} entries`, '/spec/decisions/triageRules');
      }
      const seenRuleIds = new Set<string>();
      const rules: TaskpackDecisionTriageRule[] = rawRules.map((item, rIdx) => {
        const rulePath = `/spec/decisions/triageRules/${rIdx}`;
        const rawRule = requireObject(item, rulePath, ['id', 'description', 'severity', 'kind', 'threshold']);
        const ruleId = requireIdentifier(rawRule['id'], `${rulePath}/id`);
        if (seenRuleIds.has(ruleId)) manifestInvalid(`duplicate triage rule id "${ruleId}"`, `${rulePath}/id`);
        seenRuleIds.add(ruleId);
        const description = requireString(rawRule['description'], `${rulePath}/description`, 1, 512);
        const sevStr = requireString(rawRule['severity'], `${rulePath}/severity`, 1, 16);
        if (sevStr !== 'blocking' && sevStr !== 'important' && sevStr !== 'nit') {
          manifestInvalid('triage rule severity must be "blocking", "important", or "nit"', `${rulePath}/severity`);
        }
        const kindStr = requireString(rawRule['kind'], `${rulePath}/kind`, 1, 16);
        if (kindStr !== 'noul' && kindStr !== 'score') {
          manifestInvalid('triage rule kind must be "noul" or "score"', `${rulePath}/kind`);
        }
        let threshold: number | undefined;
        if (rawRule['threshold'] !== undefined) {
          const t = rawRule['threshold'];
          if (typeof t !== 'number' || !Number.isFinite(t) || Object.is(t, -0) || t < 0 || t > 1) {
            manifestInvalid('triage rule threshold must be a finite number in [0.0, 1.0]', `${rulePath}/threshold`);
          }
          threshold = t;
        }
        return Object.freeze({
          id: ruleId,
          description,
          severity: sevStr as TaskpackDecisionTriageSeverity,
          kind: kindStr as TaskpackDecisionTriageRuleKind,
          ...(threshold === undefined ? {} : { threshold }),
        });
      });
      decisionsObj.triageRules = Object.freeze(rules);
    }
    decisions = Object.freeze(decisionsObj);
  }

  const checkEnvConflict = (secretEnvs: ReadonlySet<string>, sourceLabel: string): void => {
    if (secretEnvs.size === 0) return;
    if (preflight?.env !== undefined) {
      for (const [eIdx, envName] of preflight.env.entries()) {
        if (secretEnvs.has(envName)) {
          manifestInvalid(`preflight env "${envName}" conflicts with ${sourceLabel}`, `/spec/preflight/env/${eIdx}`);
        }
      }
    }
    for (const [checkIdx, check] of localChecks.entries()) {
      if (check.implementation !== 'command.v1') continue;
      const envVal = check.parameters?.['env'];
      if (Array.isArray(envVal)) {
        for (const [envIdx, envName] of envVal.entries()) {
          if (typeof envName === 'string' && secretEnvs.has(envName)) {
            manifestInvalid(
              `command.v1 env "${envName}" conflicts with ${sourceLabel}`,
              `/spec/verification/localChecks/${checkIdx}/parameters/env/${envIdx}`,
            );
          }
        }
      } else if (envVal !== undefined && envVal !== null && typeof envVal === 'object') {
        for (const envName of Object.keys(envVal)) {
          if (secretEnvs.has(envName)) {
            manifestInvalid(
              `command.v1 env "${envName}" conflicts with ${sourceLabel}`,
              `/spec/verification/localChecks/${checkIdx}/parameters/env/${envName}`,
            );
          }
        }
      }
    }
  };

  let models: readonly TaskpackModelDeclaration[] | undefined;
  const modelApiKeyEnvs = new Set<string>();
  if (spec['models'] !== undefined) {
    models = validateTaskpackModelsDeclaration(spec['models'], '/spec/models');
    for (const m of models) {
      if (m.apiKeyEnv !== undefined) modelApiKeyEnvs.add(m.apiKeyEnv);
    }
    checkEnvConflict(modelApiKeyEnvs, 'spec.models apiKeyEnv');
  }
  const externalGateSecretEnvs = new Set<string>();
  for (const gate of externalGates) {
    for (const ref of [gate.signingCredentialRef, gate.authCredentialRef]) {
      if (typeof ref === 'string' && COMMAND_ENV_NAME_PATTERN.test(ref)) {
        externalGateSecretEnvs.add(ref);
      }
    }
  }
  checkEnvConflict(externalGateSecretEnvs, 'spec.verification.externalGates credential ref');
  checkEnvConflict(new Set(Object.values(DECISION_PROVIDER_API_KEY_ENV).flat()), 'spec.decisions provider api key');

  let mcp: TaskpackMcpDeclaration | undefined;
  if (spec['mcp'] !== undefined) {
    const rawMcp = Array.isArray(spec['mcp'])
      ? { servers: spec['mcp'] }
      : requireObject(spec['mcp'], '/spec/mcp', ['servers']);
    const servers = validateMcpServerDeclarations(
      rawMcp['servers'],
      Array.isArray(spec['mcp']) ? '/spec/mcp' : '/spec/mcp/servers',
      { allowLoopbackHttp: options.allowLoopbackHttp },
    );
    mcp = Object.freeze({ servers });
    checkEnvConflict(collectMcpReferencedEnvNames(servers), 'spec.mcp secret env binding');
  }

  let web: TaskpackWebDeclaration | undefined;
  if (spec['web'] !== undefined) {
    const forbiddenWebSearchEnvs = new Set<string>([
      ...modelApiKeyEnvs,
      ...externalGateSecretEnvs,
    ]);
    for (const envName of [
      ...modelApiKeyEnvs,
      ...externalGateSecretEnvs,
      ...Object.values(STANDARD_PI_PROVIDER_ENV),
      ...Object.values(DECISION_PROVIDER_API_KEY_ENV).flat(),
    ]) {
      for (let poolIdx = 1; poolIdx <= 16; poolIdx += 1) {
        forbiddenWebSearchEnvs.add(`${envName}_${poolIdx}`);
      }
    }
    web = validateWebDeclaration(spec['web'], '/spec/web', forbiddenWebSearchEnvs);
    checkEnvConflict(collectWebReferencedEnvNames(web), 'spec.web.search apiKeyEnv');
  }
  const webEnabled = web?.fetch?.enabled === true || web?.search?.enabled === true;

  const mcpServerById = new Map<string, TaskpackMcpServerDeclaration>(mcp?.servers.map(s => [s.id, s]) ?? []);
  let roles: readonly TaskpackRoleDeclaration[] | undefined;
  const roleById = new Map<string, TaskpackRoleDeclaration>();
  const allRoleInstructions: TaskpackResourceEntry[] = [];
  const allRoleSkills: TaskpackResourceEntry[] = [];
  if (spec['roles'] !== undefined) {
    const rawRoles = spec['roles'];
    if (!Array.isArray(rawRoles) || rawRoles.length < 1 || rawRoles.length > MAX_TASKPACK_ROLES) {
      manifestInvalid(`spec.roles must contain 1..${MAX_TASKPACK_ROLES} entries`, '/spec/roles');
    }
    const roleIds = new Set<string>();
    const reservedRoleIds = new Set([
      ...reservedIds,
      'controller.scope',
      'controller.no-change',
      'author-candidate',
      'author-assessment',
    ]);
    const roleIndexById = new Map<string, number>();
    const parsedRoles: TaskpackRoleDeclaration[] = rawRoles.map((item, idx) => {
      const rPath = `/spec/roles/${idx}`;
      const rawRole = requireObject(item, rPath, [
        'id', 'purpose', 'provider', 'model', 'thinking', 'tools', 'dependsOn',
        'instructions', 'skills', 'prompt', 'mcpServers', 'models', 'handoffs',
      ]);
      const roleId = requireIdentifier(rawRole['id'], `${rPath}/id`);
      if (roleIds.has(roleId)) manifestInvalid(`duplicate role id "${roleId}"`, `${rPath}/id`);
      if (checkIds.has(roleId)) manifestInvalid(`role id "${roleId}" collides with check id`, `${rPath}/id`);
      if (reservedRoleIds.has(roleId)) manifestInvalid(`role id "${roleId}" is reserved`, `${rPath}/id`);
      roleIds.add(roleId);

      let purpose: TaskpackRolePurpose = 'task';
      if (rawRole['purpose'] !== undefined) {
        const pStr = requireString(rawRole['purpose'], `${rPath}/purpose`, 1, 16);
        if (pStr !== 'task' && pStr !== 'review') {
          manifestInvalid('role purpose must be "task" or "review"', `${rPath}/purpose`);
        }
        purpose = pStr;
      }

      const provider = requireLabel(rawRole['provider'], `${rPath}/provider`);
      const model = requireLabel(rawRole['model'], `${rPath}/model`);
      const thinking = rawRole['thinking'] === undefined
        ? 'medium'
        : requireLabel(rawRole['thinking'], `${rPath}/thinking`);

      let tools: readonly TaskpackToolName[];
      if (rawRole['tools'] === undefined) {
        tools = purpose === 'review'
          ? Object.freeze(['read'] as const)
          : Object.freeze(['read', 'write', 'edit', 'bash'] as const);
      } else {
        const rawTools = requireStringList(rawRole['tools'], `${rPath}/tools`, 1, TASKPACK_TOOL_NAMES.length);
        const validatedTools: TaskpackToolName[] = [];
        for (const [tIdx, toolStr] of rawTools.entries()) {
          if (!(TASKPACK_TOOL_NAMES as readonly string[]).includes(toolStr)) {
            manifestInvalid(`unsupported role tool "${toolStr}"`, `${rPath}/tools/${tIdx}`);
          }
          if (purpose === 'review' && (toolStr === 'write' || toolStr === 'edit' || toolStr === 'delete')) {
            manifestInvalid(
              `review role "${roleId}" must not declare mutating tool "${toolStr}"`,
              `${rPath}/tools/${tIdx}`,
            );
          }
          validatedTools.push(toolStr as TaskpackToolName);
        }
        tools = Object.freeze(validatedTools);
      }

      let dependsOn: readonly string[] = Object.freeze([]);
      if (rawRole['dependsOn'] !== undefined) {
        const rawDeps = requireStringList(rawRole['dependsOn'], `${rPath}/dependsOn`, 0, MAX_TASKPACK_ROLES - 1);
        for (const [dIdx, depId] of rawDeps.entries()) {
          requireIdentifier(depId, `${rPath}/dependsOn/${dIdx}`);
          const parentIdx = roleIndexById.get(depId);
          if (parentIdx === undefined || parentIdx >= idx) {
            manifestInvalid(
              `role "${roleId}" dependsOn "${depId}" must reference a prior role id`,
              `${rPath}/dependsOn/${dIdx}`,
            );
          }
        }
        dependsOn = Object.freeze([...rawDeps]);
      }

      const roleInstructions = rawRole['instructions'] === undefined
        ? undefined
        : validateResourceEntryOrList(rawRole['instructions'], `${rPath}/instructions`);
      if (roleInstructions !== undefined) allRoleInstructions.push(...roleInstructions);

      const roleSkills = rawRole['skills'] === undefined
        ? undefined
        : validateResourceEntryOrList(rawRole['skills'], `${rPath}/skills`);
      if (roleSkills !== undefined) allRoleSkills.push(...roleSkills);

      const prompt = rawRole['prompt'] === undefined
        ? undefined
        : requireMultilineString(rawRole['prompt'], `${rPath}/prompt`, 1, MAX_STRING);

      let mcpServers: readonly string[] | undefined;
      if (rawRole['mcpServers'] !== undefined) {
        const rawServers = requireStringList(rawRole['mcpServers'], `${rPath}/mcpServers`, 0, 16);
        for (const [mIdx, serverId] of rawServers.entries()) {
          if (serverId === 'web') {
            if (!webEnabled) {
              manifestInvalid(
                `role "${roleId}" mcpServers references undeclared MCP server "web"`,
                `${rPath}/mcpServers/${mIdx}`,
              );
            }
            continue;
          }
          const declaredServer = MCP_SERVER_ID_PATTERN.test(serverId) ? mcpServerById.get(serverId) : undefined;
          if (declaredServer === undefined) {
            manifestInvalid(
              `role "${roleId}" mcpServers references undeclared MCP server "${serverId}"`,
              `${rPath}/mcpServers/${mIdx}`,
            );
          }
          if (purpose === 'review' && declaredServer.readOnly !== true) {
            manifestInvalid(
              `review role "${roleId}" mcpServers entry "${serverId}" must reference a readOnly MCP server`,
              `${rPath}/mcpServers/${mIdx}`,
            );
          }
        }
        mcpServers = Object.freeze([...rawServers]);
      } else if (purpose === 'review') {
        mcpServers = Object.freeze([]);
      }

      let roleModels: readonly string[] | undefined;
      if (rawRole['models'] !== undefined) {
        const rawRoleModels = requireStringList(rawRole['models'], `${rPath}/models`, 1, 8);
        roleModels = Object.freeze(rawRoleModels.map((m, mIdx) => requireLabel(m, `${rPath}/models/${mIdx}`)));
      }

      let roleHandoffs: readonly StepHandoffSelector[] | undefined;
      if (Object.hasOwn(rawRole, 'handoffs') && rawRole['handoffs'] !== undefined) {
        roleHandoffs = validateHandoffSelectors(rawRole['handoffs'], `${rPath}/handoffs`);
      }

      roleIndexById.set(roleId, idx);
      const roleDecl: TaskpackRoleDeclaration = Object.freeze({
        id: roleId,
        purpose,
        provider,
        model,
        thinking,
        tools,
        dependsOn,
        ...(roleInstructions === undefined ? {} : { instructions: roleInstructions }),
        ...(roleSkills === undefined ? {} : { skills: roleSkills }),
        ...(prompt === undefined ? {} : { prompt }),
        ...(mcpServers === undefined ? {} : { mcpServers }),
        ...(roleModels === undefined ? {} : { models: roleModels }),
        ...(roleHandoffs === undefined ? {} : { handoffs: roleHandoffs }),
      });
      roleById.set(roleId, roleDecl);
      return roleDecl;
    });

    roles = Object.freeze(parsedRoles);
  }

  // Enforce manifest-wide consistency for same-path resource `when` predicates (preserving first-wins cross-kind dedup).
  const declaredResourceByPath = new Map<
    string,
    { readonly whenKey: string; readonly firstPath: string }
  >();
  const registerManifestResource = (
    entry: TaskpackResourceEntry,
    diagPath: string,
  ): void => {
    const normalizedPath = resolveTaskpackResourcePath(entry);
    const whenKey = canonicalizeResourceActivationRule(resolveTaskpackResourceWhen(entry));
    const prior = declaredResourceByPath.get(normalizedPath);
    if (prior === undefined) {
      declaredResourceByPath.set(normalizedPath, { whenKey, firstPath: diagPath });
      return;
    }
    if (prior.whenKey !== whenKey) {
      manifestInvalid(
        `conflicting "when" predicate for resource path "${normalizedPath}" (previously declared at ${prior.firstPath})`,
        diagPath,
      );
    }
  };
  for (const [idx, entry] of (instructions ?? []).entries()) {
    registerManifestResource(entry, `/spec/instructions/${idx}`);
  }
  for (const [idx, entry] of (skills ?? []).entries()) {
    registerManifestResource(entry, `/spec/skills/${idx}`);
  }
  for (const [rIdx, role] of (roles ?? []).entries()) {
    for (const [iIdx, entry] of (role.instructions ?? []).entries()) {
      registerManifestResource(entry, `/spec/roles/${rIdx}/instructions/${iIdx}`);
    }
    for (const [sIdx, entry] of (role.skills ?? []).entries()) {
      registerManifestResource(entry, `/spec/roles/${rIdx}/skills/${sIdx}`);
    }
  }

  let steps: readonly TaskpackStepDeclaration[] | undefined;
  if (spec['steps'] !== undefined) {
    steps = validateStepsDag(spec['steps'], roles ?? [], roleById, checkIds, options.executionMode);
  } else if (roles !== undefined) {
    for (const [rIdx, role] of roles.entries()) {
      if (role.handoffs === undefined) continue;
      const ancestors = collectStrictAncestors(role.id, id => roleById.get(id)?.dependsOn);
      for (const [hIdx, handoff] of role.handoffs.entries()) {
        const diagPath = `/spec/roles/${rIdx}/handoffs/${hIdx}/fromStep`;
        if (!roleById.has(handoff.fromStep)) {
          manifestInvalid(
            `role "${role.id}" handoff fromStep references unknown role "${handoff.fromStep}"`,
            diagPath,
          );
        }
        if (handoff.fromStep === role.id || !ancestors.has(handoff.fromStep)) {
          manifestInvalid(
            `role "${role.id}" handoff fromStep "${handoff.fromStep}" must be a strict ancestor in spec.roles`,
            diagPath,
          );
        }
      }
    }
  }

  const outputs: TaskpackOutputsDeclaration | undefined = spec['outputs'] === undefined
    ? undefined
    : validateOutputsDeclaration(spec['outputs'], '/spec/outputs', scriptPlacementProtected);

  const repairChain: TaskpackRepairChainDeclaration | undefined = spec['repairChain'] === undefined
    ? undefined
    : validateRepairChainDeclaration(spec['repairChain'], '/spec/repairChain');

  // Final effective protected-path check including command scripts, preflight script, slice script, lockfile, toolchainPaths, and per-role assets.
  const combinedInstructions = [...(instructions ?? []), ...allRoleInstructions];
  const combinedSkills = [...(skills ?? []), ...allRoleSkills];
  const extraProtectedPaths = options.extraProtectedPaths?.map((entry, idx) => (
    normalizeScopePattern(entry, `/extraProtectedPaths/${idx}`)
  ));
  const finalProtected = resolveProtectedPathSets(manifestProtected, {
    policyProfile,
    controlRoot,
    manifestPath,
    digestsLockfile,
    instructions: combinedInstructions.length > 0 ? combinedInstructions : undefined,
    skills: combinedSkills.length > 0 ? combinedSkills : undefined,
    preflightScript: preflight?.script,
    sliceScript: outputs?.slices?.kind === 'script' ? outputs.slices.script : undefined,
    commandScripts,
    toolchainPaths: relativeToolchainPaths.length > 0 ? relativeToolchainPaths : undefined,
    proposalPath,
    extraProtectedPaths,
    allowWorkflowWrites,
    githubSiblings: options.githubSiblings,
  });
  const allProtected = finalProtected.allProtected;
  if (allProtected.length > 128) {
    manifestInvalid('effective protected path set exceeds 128 entries', '/spec/scope/protected');
  }
  assertWritablesDisjointFromProtected(
    writable,
    allProtected,
    finalProtected.mandatoryProtectedSet,
    controlRoot,
    proposalPath,
    policyProfile,
    allowWorkflowWrites,
  );
  if (proposalPath !== undefined) {
    pathInsideWritable(proposalPath, writable, allProtected, '/spec/proposal/path', legacyPrefixFallback, policyProfile, allowWorkflowWrites, manifestProtectedSet);
    if (
      (pathCoveredBy(proposalPath, controlRoot) || pathCoveredByCaseInsensitive(proposalPath, controlRoot))
      && !isControlRootProposalWritableAllowed(
        proposalPath,
        writable,
        controlRoot,
        finalProtected.explicitWithManifest,
      )
    ) {
      throw new TaskpackError(
        'TASKPACK_SCOPE_VIOLATION',
        `spec.proposal.path "${proposalPath}" inside control root "${controlRoot}" must be listed as an exact file in spec.scope.writable without overlapping protected control-plane paths`,
        '/spec/proposal/path',
      );
    }
  }
  if (submissionDecl !== undefined) {
    pathInsideWritable(submissionDecl.path, writable, allProtected, '/spec/submission/path', legacyPrefixFallback, policyProfile, allowWorkflowWrites, manifestProtectedSet);
  }

  let output: TaskpackOutputDeclaration | undefined;
  if (spec['output'] !== undefined) {
    const parseOutputFormats = (rawFormats: unknown, fmtPath: string): readonly TaskpackOutputFormat[] => {
      const asOutputFormat = (token: string, tokenPath: string): TaskpackOutputFormat => {
        const matched = TASKPACK_OUTPUT_FORMATS.find(fmt => fmt === token);
        if (matched === undefined) {
          manifestInvalid(`unsupported output format "${token}"`, tokenPath);
        }
        return matched;
      };
      if (typeof rawFormats === 'string') {
        if (rawFormats.length === 0 || /[\0\r\n]/.test(rawFormats)) {
          manifestInvalid('output formats string must be non-empty without control characters', fmtPath);
        }
        const parts = rawFormats.split(',').map(part => part.trim());
        if (parts.length > TASKPACK_OUTPUT_FORMATS.length) {
          manifestInvalid(`expected 1..${TASKPACK_OUTPUT_FORMATS.length} output formats`, fmtPath);
        }
        const seen = new Set<TaskpackOutputFormat>();
        const parsed: TaskpackOutputFormat[] = [];
        for (const part of parts) {
          if (part.length === 0) {
            manifestInvalid('output formats must not contain empty tokens', fmtPath);
          }
          const fmt = asOutputFormat(part, fmtPath);
          if (seen.has(fmt)) {
            manifestInvalid(`duplicate output format "${fmt}"`, fmtPath);
          }
          seen.add(fmt);
          parsed.push(fmt);
        }
        return Object.freeze(parsed);
      }
      const list = requireStringList(rawFormats, fmtPath, 1, TASKPACK_OUTPUT_FORMATS.length);
      const seen = new Set<string>();
      const formats: TaskpackOutputFormat[] = [];
      for (const [idx, fmt] of list.entries()) {
        const normalized = asOutputFormat(fmt, `${fmtPath}/${idx}`);
        if (seen.has(normalized)) {
          manifestInvalid(`duplicate output format "${normalized}"`, `${fmtPath}/${idx}`);
        }
        seen.add(normalized);
        formats.push(normalized);
      }
      return Object.freeze(formats);
    };

    const rawSpecOutput = spec['output'];
    const formats = typeof rawSpecOutput === 'string' || Array.isArray(rawSpecOutput)
      ? parseOutputFormats(rawSpecOutput, '/spec/output')
      : parseOutputFormats(requireObject(rawSpecOutput, '/spec/output', ['formats'])['formats'], '/spec/output/formats');
    output = Object.freeze({ formats });
  }

  const baseSpec: TaskpackV2Manifest['spec'] = Object.freeze({
    goal: Object.freeze({ candidate: goalCandidate, noChange: goalNoChange }),
    scope: Object.freeze({ writable: Object.freeze(writable), protected: Object.freeze(manifestProtected) }),
    ...(instructions === undefined ? {} : { instructions }),
    ...(skills === undefined ? {} : { skills }),
    ...(schemaMode === 'v2' || hasExplicitExecution ? { execution: resolvedExecution } : {}),
    ...(preflight === undefined ? {} : { preflight }),
    ...(vars === undefined ? {} : { vars }),
    ...(target === undefined ? {} : { target }),
    upstreams: Object.freeze(upstreams),
    ...(upstreamGroups === undefined ? {} : { upstreamGroups }),
    ...(proposalDecl === undefined ? {} : { proposal: proposalDecl }),
    ...(submissionDecl === undefined ? {} : { submission: submissionDecl }),
    verification: Object.freeze({ localChecks: Object.freeze(localChecks), externalGates: Object.freeze(externalGates) }),
    publication: publicationRecord,
    memory: memoryRecord,
    triggers: triggersRecord,
    ...(baselineAlignment === undefined ? {} : { baselineAlignment }),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(decisions === undefined ? {} : { decisions }),
    ...(models === undefined ? {} : { models }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(web === undefined ? {} : { web }),
    ...(limits === undefined ? {} : { limits }),
    ...(roles === undefined ? {} : { roles }),
    ...(steps === undefined ? {} : { steps }),
    ...(output === undefined ? {} : { output }),
    ...(outputs === undefined ? {} : { outputs }),
    ...(repairChain === undefined ? {} : { repairChain }),
  });

  const manifest: TaskpackV2Manifest = {
    apiVersion: TASKPACK_MANIFEST_API_VERSION,
    kind: 'Taskpack',
    metadata: Object.freeze({ name }),
    spec: baseSpec,
  };
  // Keep controlRoot and manifestPath non-enumerable so JSON.stringify round-trips cleanly.
  Object.defineProperty(manifest, 'controlRoot', { value: controlRoot, enumerable: false });
  if (manifestPath !== undefined) {
    Object.defineProperty(manifest, 'manifestPath', { value: manifestPath, enumerable: false });
  }
  return Object.freeze(manifest);
}

/**
 * Validate a parsed Taskpack 2.0 manifest document (defaulting `policyProfile` to `'local'`).
 */
export function validateTaskpackV2Manifest(value: Json, options: ValidateTaskpackManifestOptions = {}): TaskpackV2Manifest {
  return validateTaskpackManifestInternal(value, options, 'v2');
}

/** Alias for `validateTaskpackV2Manifest` validating a parsed Taskpack manifest object. */
export function validateTaskpackManifestObject(raw: Json, options: ValidateTaskpackManifestOptions = {}): TaskpackV2Manifest {
  return validateTaskpackManifestInternal(raw, options, 'v2');
}

/** Parse YAML text/bytes and validate as a Taskpack 2.0 manifest (defaulting `policyProfile` to `'local'`). */
export function parseTaskpackManifest(
  rawYaml: string | Uint8Array,
  options: ValidateTaskpackManifestOptions = {},
): TaskpackV2Manifest {
  const bytes = typeof rawYaml === 'string' ? Buffer.from(rawYaml, 'utf8') : rawYaml;
  const parsed = parseTaskpackDocument(bytes, 'yaml');
  return validateTaskpackV2Manifest(parsed, options);
}

/**
 * Validate a parsed manifest document and return the compile-compatible `TaskpackManifestWithProposal`
 * (requiring `spec.proposal` and v1 check implementations for legacy callers while supporting all additive
 * Taskpack 2.0 fields).
 */
export function validateTaskpackManifest(value: Json, options: ValidateTaskpackManifestOptions = {}): TaskpackManifestWithProposal {
  const v2 = validateTaskpackManifestInternal(value, options, 'v1-compat');
  if (v2.spec.proposal === undefined) {
    manifestInvalid('spec.proposal is required', '/spec/proposal');
  }
  return v2 as unknown as TaskpackManifestWithProposal;
}

// ---------------------------------------------------------------------------
// Shared candidate path & scope pattern helpers
// ---------------------------------------------------------------------------

/** Compile manifest `writable` or `protected` path entries into `@loopwright/core` scope patterns. */
export function compileScopePatterns(
  entries: readonly string[] | undefined,
  mode: 'writable' | 'protected',
  options?: { readonly exactEntries?: ReadonlySet<string> | undefined },
): readonly string[] {
  if (entries === undefined || entries.length === 0) {
    return mode === 'writable' ? Object.freeze(['**']) : Object.freeze([]);
  }
  const exactEntries = options?.exactEntries;
  const compiled: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const diagPath = `/spec/scope/${mode}/${index}`;
    const check = validateScopePattern(entry);
    if (!check.ok) {
      manifestInvalid(`invalid scope pattern "${entry}": ${check.errors[0]?.code ?? 'PATTERN_UNSUPPORTED'}`, diagPath);
    }
    if (mode === 'writable') {
      compiled.push(check.value);
    } else if (
      exactEntries?.has(check.value)
      || check.value === '**'
      || check.value.endsWith('/**')
      || check.value.includes('*')
      || check.value.includes('?')
      || check.value.length > LIMITS.path - 3
    ) {
      compiled.push(check.value);
    } else {
      compiled.push(`${check.value}/**`);
    }
  }
  return Object.freeze([...new Set(compiled)]);
}

function normalizeProtectedCandidatePrefix(protectedEntry: string): string {
  const withoutGlob = protectedEntry.endsWith('/**') ? protectedEntry.slice(0, -3) : protectedEntry;
  return withoutGlob.replace(/\/+$/, '');
}

/** True when `name` matches or sits beneath any entry in `protectedPaths`. */
export function isProtectedCandidatePath(name: string, protectedPaths: readonly string[]): boolean {
  for (const protectedEntry of protectedPaths) {
    if (protectedEntry === '**') return true;
    const directMatch = matchesScopePattern(protectedEntry, name);
    if (directMatch.ok && directMatch.value) return true;
    const clean = normalizeProtectedCandidatePrefix(protectedEntry);
    if (clean.length === 0) continue;
    if (!clean.includes('*') && !clean.includes('?')) {
      if (name === clean || name.startsWith(`${clean}/`)) {
        return true;
      }
    } else {
      const subtreeMatch = matchesScopePattern(`${clean}/**`, name);
      if (subtreeMatch.ok && subtreeMatch.value) {
        return true;
      }
    }
  }
  return false;
}

/** True when `name` is outside `protectedPaths` (including NFC case-insensitive checks) and within `writable` scope. */
export function isAllowedCandidateWrite(
  name: string,
  snapshot: CandidateScopeSnapshot,
): boolean {
  if (isProtectedCandidatePath(name, snapshot.protectedPaths)) {
    return false;
  }
  const lowerName = name.normalize('NFC').toLowerCase();
  const lowerProtected = snapshot.protectedPaths.map(entry => entry.normalize('NFC').toLowerCase());
  if (isProtectedCandidatePath(lowerName, lowerProtected)) {
    return false;
  }
  if (snapshot.contract !== undefined) {
    const writableCheck = isWritablePath(snapshot.contract, name);
    return writableCheck.ok && writableCheck.value === true;
  }
  if (snapshot.writablePaths !== undefined) {
    if (!validateRelativePath(name).ok) return false;
    const isProt = snapshot.protectedPaths.some(pattern => {
      const res = matchesScopePattern(pattern, name);
      return res.ok && res.value;
    });
    if (isProt) return false;
    return snapshot.writablePaths.some(pattern => {
      const res = matchesScopePattern(pattern, name);
      return res.ok && res.value;
    });
  }
  return false;
}

/** Validate a non-empty POSIX candidate relative path without NUL, backslashes, leading `/`, `.`, or `..`. */
export function normalizeCandidateRelativePath(name: string): string {
  if (
    typeof name !== 'string'
    || name.length === 0
    || name.includes('\0')
    || name.includes('\\')
    || name.startsWith('/')
  ) {
    throw new TaskpackError('ACTION_INPUT_INVALID', `invalid candidate relative file path "${name}"`);
  }
  const parts = name.split('/');
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') {
      throw new TaskpackError('ACTION_INPUT_INVALID', `invalid candidate path segment in "${name}"`);
    }
  }
  return name;
}
