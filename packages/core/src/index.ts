export { API_VERSION } from './boundary.js';
export {
  LIMITS, OVERLAY_LIMITS, HANDOFF_LIMITS, VERIFIER_ARTIFACT_LIMITS, EXEC_LIMITS, LOCAL_CHECK_LIMITS,
  type OverlayLimits, type OverlayLimitsInput, type OverlayLimitOptions,
} from './limits.js';
export {
  DIAGNOSTIC_CODES, STAGE_A_STATIC_AUDIT_FAILED, TEAM_ENVELOPE_VIOLATION, EXPORT_UNVERIFIED_FORBIDDEN,
  type DiagnosticCode, type Diagnostic, type Result,
} from './diagnostics.js';
export {
  matchesScopePattern, validateScopePattern, validateRelativePath,
  isVerifierNamespacePath, parseVerifierArtifactPath, type VerifierArtifactPath,
} from './scope.js';
export {
  isWritablePath, resolveOverlayLimits, matchesDriverConstraint, handlerCapability,
  type HandlerCapability, type TaskContract, type ReworkPolicy, type Digest, type ArtifactRef, type EvidenceLevel, type CheckStatus,
  type MetricValue, type MetricsMap, type FindingSeverity, type StructuredFinding,
  type StepHandoffSource, type StepHandoffSelect, type StepHandoffSelector,
  type ResourceActivationPhase, type ResourceActivationRule,
  type HardwareTargetSpec, type MetricBucketScope, type MetricBoundsRule, type MetricComparativeRule,
  type MetricThresholdRule,
} from './contracts.js';
export { admitTask, identifyManifest, bindSubject, type TaskLock, type Subject } from './identity.js';
export {
  digestArtifact, digestArtifactFromMetadata, resolveInventory,
  type ArtifactManifest, type ArtifactMetadataInput, type ArtifactRefOptions, type ArtifactBytes,
  type BaseTreeAnchor, type ResolvedArtifact, type ResolvedArtifactInput, type VerifiedArtifactDescriptor,
} from './artifacts.js';
export {
  evaluateAcceptance, evaluateMetricThresholds, matchesHardwareTarget,
  type VerificationResult, type EvaluatedCheck,
} from './acceptance.js';
export {
  HARDWARE_BOUND_PIPELINES, validateBucketMetrics, validateHardwareDiagnostics,
  type Evidence, type HardwareProvenance, type SubmittedCheck,
  type BucketDimensionValue, type BucketDimensionsMap, type BucketMetricEntry,
  type HardwareBoundPipeline, type HardwareStallReason, type HardwareDiagnostics,
} from './evidence.js';
export { aggregateUsage, type RequestUsage, type Quantity, type Aggregate, type UsageSummary } from './usage.js';
export { SecretScrubber } from './scrubber.js';
export {
  DEFAULT_AUTH_FAILED_TOKEN_COOLDOWN_MS,
  DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS,
  DEFAULT_RATE_LIMITED_TOKEN_COOLDOWN_MS,
  DEFAULT_TOKEN_FAILOVER_WALL_BUDGET_MARGIN_MS,
  DEFAULT_TOKEN_PROBE_SLOT_TIMEOUT_MS,
  DEFAULT_TOKEN_PROBE_TOTAL_TIMEOUT_MS,
  DEFAULT_TRANSIENT_PROBE_COOLDOWN_MS,
  MAX_TOKEN_BYTES,
  MAX_TOKEN_POOL_SIZE,
  MIN_TOKEN_FAILOVER_USABLE_BUDGET_MS,
  ProviderTokenPool,
  ProviderTokenPoolRegistry,
  QUOTA_OR_BALANCE_ERROR_CODES,
  classifyTokenFailoverError,
  classifyTokenFailoverResponse,
  executeWithTokenFailover,
  isQuotaOrBalanceExhaustedMessage,
  parseRetryAfterMs,
  parseTokenPoolInput,
  shouldSkipRateLimitRetry,
  type ExecuteWithTokenFailoverOptions,
  type ExecuteWithTokenFailoverResult,
  type ParseTokenPoolOptions,
  type ProbeTokenPoolOptions,
  type ProbeTokenPoolResult,
  type ProviderTokenPoolOptions,
  type ProviderTokenPoolRegistryOptions,
  type ProviderTokenPoolSnapshot,
  type TokenFailoverClassification,
  type TokenFailoverEvent,
  type TokenFailoverResponseInput,
  type TokenFailoverSeverity,
  type TokenPoolRotationOptions,
  type TokenPoolRotationResult,
  type TokenSecretScrubber,
  type TokenSlotProbeAttempt,
  type TokenSlotProbeOutcome,
  type TokenSlotSelection,
  type TokenSlotStatus,
} from './token-pool.js';
export {
  LOCAL_CHECK_ENV_NAMES, LOCAL_CHECK_ENV_FIXED, LOCAL_CHECK_PATH_BASE, isLocalCheckEnvName, parseLocalCheckOut,
  type LocalCheckSpec, type LocalCheckOutput,
} from './local-check-contract.js';
export { constructRunResult, type RunResult, type RunStatus, type MemoryObservation, type NoChangeVerification } from './results.js';
import { contractSchema, resolveOverlayOptions, type TaskContract } from './contracts.js';
import { lockSchema, type TaskLock } from './identity.js';
import { manifestSchema, type ArtifactManifest } from './artifacts.js';
import { overlaySnapshotBounds, snapshot } from './boundary.js';
import { attempt, fail, type Result } from './diagnostics.js';
import { evidenceSchema, type Evidence } from './evidence.js';
import { verificationSchema, type VerificationResult } from './acceptance.js';
import { runSchema, type RunResult } from './results.js';
import type { OverlayLimitOptions } from './limits.js';
export interface DocumentByKind { TaskContract: TaskContract; TaskLock: TaskLock; ArtifactManifest: ArtifactManifest; Evidence: Evidence; VerificationResult: VerificationResult; RunResult: RunResult }
export type DocumentKind = keyof DocumentByKind;
export function validateDocument<K extends DocumentKind>(
  input: unknown,
  kind: K,
  options?: OverlayLimitOptions,
): Result<DocumentByKind[K]> {
  return attempt(() => {
    const overlay = resolveOverlayOptions(options);
    const bounds = kind === 'ArtifactManifest' ? overlaySnapshotBounds(overlay?.maxFiles) : undefined;
    const value = snapshot(input, bounds);
    if (kind === 'TaskContract') return contractSchema(value);
    if (kind === 'TaskLock') return lockSchema(value);
    if (kind === 'ArtifactManifest') return manifestSchema(value, '', overlay?.maxFiles);
    if (kind === 'Evidence') return evidenceSchema(value);
    if (kind === 'VerificationResult') return verificationSchema(value);
    if (kind === 'RunResult') return runSchema(value);
    fail('KIND_MISMATCH', '/kind');
  }) as Result<DocumentByKind[K]>;
}
