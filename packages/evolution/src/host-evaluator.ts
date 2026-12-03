import { createHash } from 'node:crypto';
import {
  LIMITS,
  SecretScrubber,
  validateBucketMetrics,
  type ArtifactRef,
  type BucketDimensionsMap,
  type BucketMetricEntry,
  type Digest,
  type Evidence,
  type EvidenceLevel,
  type MetricsMap,
  type StructuredFinding,
  type VerificationResult,
} from '@loopwright/core';
import {
  canonicalizeJson,
  parseStructuredFindingsJson,
  sanitizeUntrustedValue,
} from './schema.js';
import type {
  CandidateEvaluationProposal,
  CandidateEvaluationResult,
  CandidateEvaluator,
} from './campaign.js';
import {
  EvolutionError,
  type IndividualStatus,
} from './types.js';

const DEFAULT_SECRET_SCRUBBER = new SecretScrubber();
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BUCKET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const METRIC_KEY_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export const HOST_EXECUTION_LOCAL_CHECK_PRODUCER_ID = 'loopwright.local-check.v1' as const;
export const HOST_EXECUTION_LOCAL_CHECK_METHOD = 'direct_script' as const;

export interface HostMetricBound {
  readonly min?: number;
  readonly max?: number;
  readonly minExclusive?: number;
  readonly maxExclusive?: number;
}

export interface HostExecutionBucketCheckInput {
  readonly storeId: string;
  readonly runId: string;
  readonly subjectDigest: Digest;
  readonly candidateId: string;
  readonly bucketId: string;
  readonly checkId: string;
  readonly status: 'passed' | 'failed' | 'blocked' | 'not_run' | 'unknown';
  readonly level: EvidenceLevel;
  readonly method?: string | undefined;
  readonly producerId?: string | undefined;
  readonly evidenceId?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly dimensions?: BucketDimensionsMap | undefined;
  readonly metrics?: MetricsMap | undefined;
  readonly findings?: readonly StructuredFinding[] | undefined;
  readonly parityOk?: boolean | undefined;
}

export interface HostExecutionAggregationInput {
  readonly storeId: string;
  readonly runId: string;
  readonly candidateId: string;
  readonly expectedSubjectDigest: Digest;
  readonly codeSlice: string;
  readonly checks: readonly HostExecutionBucketCheckInput[];
  readonly outputArtifacts?: readonly ArtifactRef[] | undefined;
  readonly completeWireRows?: boolean | undefined;
  readonly allowDuplicateTuple?: boolean | undefined;
}

export interface HostExecutionEvaluationResult extends CandidateEvaluationResult {
  readonly level: 'host_execution';
  readonly verdictReceiptCasDigest: null;
  readonly bucketMetrics: readonly BucketMetricEntry[];
  readonly measuredBucketCount: number;
  readonly parityPassed: boolean;
  readonly parityPassedByBucket: Readonly<Record<string, boolean>>;
  readonly completeWireRows: boolean;
  readonly evictedRecordedTuplesCount: number;
  readonly subjectDigest: Digest;
  readonly storeId: string;
  readonly runId: string;
  readonly candidateId: string;
}

export interface HostExecutionDispatchOutcome {
  readonly storeId: string;
  readonly runId: string;
  readonly codeSlice: string;
  readonly expectedSubjectDigest: Digest;
  readonly checks: readonly HostExecutionBucketCheckInput[];
  readonly outputArtifacts?: readonly ArtifactRef[] | undefined;
  readonly completeWireRows?: boolean | undefined;
}

export interface HostExecutionEvaluatorOptions {
  readonly metricBounds?: Readonly<Record<string, HostMetricBound>> | undefined;
  readonly summaryMetricAggregation?: 'mean' | 'min' | 'max' | 'weighted' | undefined;
  readonly bucketWeights?: Readonly<Record<string, number>> | undefined;
  readonly requireParityPass?: boolean | undefined;
  readonly maxRecordedTuples?: number | undefined;
  readonly scrubber?: SecretScrubber | undefined;
  readonly dispatchBucketChecks?: ((proposal: CandidateEvaluationProposal) => Promise<HostExecutionDispatchOutcome>) | undefined;
}

export interface ExtractHostExecutionBucketCheckInput {
  readonly storeId: string;
  readonly runId: string;
  readonly candidateId: string;
  readonly subjectDigest: Digest;
  readonly bucketId: string;
  readonly checkId: string;
  readonly verification: VerificationResult;
  readonly evidence?: Evidence | undefined;
  readonly dimensions?: BucketDimensionsMap | undefined;
  readonly parityOk?: boolean | undefined;
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertValidDigest(digest: Digest | undefined, path: string): Digest {
  if (
    digest === undefined
    || digest === null
    || typeof digest !== 'object'
    || digest.algorithm !== 'sha256'
    || typeof digest.hex !== 'string'
    || !SHA256_HEX_RE.test(digest.hex)
  ) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'expected valid sha256 digest', path);
  }
  return Object.freeze({ algorithm: 'sha256' as const, hex: digest.hex });
}

function assertSafeIdentifier(value: unknown, path: string): string {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > 128
    || FORBIDDEN_PROTOTYPE_KEYS.has(value)
    || !SAFE_ID_RE.test(value)
  ) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `invalid identifier "${String(value)}"`, path);
  }
  return value;
}

function assertBucketId(value: unknown, path: string): string {
  if (
    typeof value !== 'string'
    || value.length < 1
    || value.length > LIMITS.bucketId
    || FORBIDDEN_PROTOTYPE_KEYS.has(value)
    || !BUCKET_ID_RE.test(value)
  ) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `invalid bucketId "${String(value)}"`, path);
  }
  return value;
}

function assertNoSecrets(text: string, scrubber: SecretScrubber, path: string): void {
  if (scrubber.containsSecret(text)) {
    throw new EvolutionError('SECRET_LEAK_DETECTED', `secret material detected at ${path}`, path);
  }
}

function validateMetricBoundsMap(
  bounds: Readonly<Record<string, HostMetricBound>> | undefined,
): ReadonlyMap<string, HostMetricBound> {
  const out = new Map<string, HostMetricBound>();
  if (bounds === undefined) return out;
  for (const key of Object.keys(bounds)) {
    if (!Object.hasOwn(bounds, key)) continue;
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || !METRIC_KEY_RE.test(key)) {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `invalid metricBounds key "${key}"`, `/metricBounds/${key}`);
    }
    const b = bounds[key]!;
    const checkNum = (v: number | undefined, field: string): void => {
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || Object.is(v, -0))) {
        throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `invalid bound ${field} for "${key}"`, `/metricBounds/${key}/${field}`);
      }
    };
    checkNum(b.min, 'min');
    checkNum(b.max, 'max');
    checkNum(b.minExclusive, 'minExclusive');
    checkNum(b.maxExclusive, 'maxExclusive');
    if (b.min !== undefined && b.max !== undefined && b.min > b.max) {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `metricBounds "${key}" min > max`, `/metricBounds/${key}`);
    }
    out.set(key, b);
  }
  return out;
}

function enforceMetricBound(key: string, value: number, bound: HostMetricBound | undefined, path: string): void {
  if (key === 'parity_ok' && value !== 0 && value !== 1) {
    throw new EvolutionError(
      'EVOLUTION_SCHEMA_INVALID',
      `parity_ok must be 0 or 1 (received ${value})`,
      path,
    );
  }
  if (bound === undefined) return;
  if (bound.min !== undefined && value < bound.min) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `metric "${key}" value ${value} below min ${bound.min}`, path);
  }
  if (bound.minExclusive !== undefined && value <= bound.minExclusive) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `metric "${key}" value ${value} must be > ${bound.minExclusive}`, path);
  }
  if (bound.max !== undefined && value > bound.max) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `metric "${key}" value ${value} above max ${bound.max}`, path);
  }
  if (bound.maxExclusive !== undefined && value >= bound.maxExclusive) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `metric "${key}" value ${value} must be < ${bound.maxExclusive}`, path);
  }
}

function sha256DigestOfString(text: string): Digest {
  return Object.freeze({
    algorithm: 'sha256' as const,
    hex: createHash('sha256').update(text, 'utf8').digest('hex'),
  });
}

/**
 * Extract a validated `HostExecutionBucketCheckInput` from a real `@loopwright/controller`
 * `command.v1` verification row and optional authenticated `Evidence` document.
 */
export function extractHostExecutionBucketCheck(
  input: ExtractHostExecutionBucketCheckInput,
): HostExecutionBucketCheckInput {
  const storeId = assertSafeIdentifier(input.storeId, '/storeId');
  const runId = assertSafeIdentifier(input.runId, '/runId');
  const candidateId = assertSafeIdentifier(input.candidateId, '/candidateId');
  const subjectDigest = assertValidDigest(input.subjectDigest, '/subjectDigest');
  const bucketId = assertBucketId(input.bucketId, '/bucketId');
  const checkId = assertSafeIdentifier(input.checkId, '/checkId');

  const allRows = [
    ...input.verification.spec.required,
    ...input.verification.spec.optional,
  ];
  const row = allRows.find(item => item.checkId === checkId);
  if (row === undefined) {
    throw new EvolutionError(
      'EVOLUTION_NOT_FOUND',
      `verification result does not contain check "${checkId}"`,
      `/verification/${checkId}`,
    );
  }

  let level: EvidenceLevel = 'host_execution';
  let method: string | undefined;
  let producerId: string | undefined;

  if (input.evidence !== undefined) {
    const evSpec = input.evidence.spec;
    if (row.evidenceId !== null && input.evidence.metadata.id !== row.evidenceId) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `evidence id "${input.evidence.metadata.id}" does not match verification row evidenceId "${row.evidenceId}"`,
        '/evidence/metadata/id',
      );
    }
    if (evSpec.checkId !== checkId) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `evidence checkId "${evSpec.checkId}" does not match "${checkId}"`,
        '/evidence/spec/checkId',
      );
    }
    if (evSpec.subject.candidateDigest.hex !== subjectDigest.hex) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `unlinked subject: evidence candidateDigest ${evSpec.subject.candidateDigest.hex} does not match ${subjectDigest.hex}`,
        '/evidence/spec/subject/candidateDigest',
      );
    }
    if (evSpec.observedStatus !== row.status) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `evidence observedStatus "${evSpec.observedStatus}" disagrees with verification row status "${row.status}"`,
        '/evidence/spec/observedStatus',
      );
    }
    level = evSpec.level;
    method = evSpec.method;
    producerId = evSpec.producerId;
  }

  return Object.freeze({
    storeId,
    runId,
    subjectDigest,
    candidateId,
    bucketId,
    checkId,
    status: row.status,
    level,
    ...(method !== undefined ? { method } : {}),
    ...(producerId !== undefined ? { producerId } : {}),
    evidenceId: row.evidenceId,
    detail: row.detail,
    ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
    ...(row.metrics !== undefined ? { metrics: row.metrics } : {}),
    ...(row.findings !== undefined ? { findings: row.findings } : {}),
    ...(input.parityOk !== undefined ? { parityOk: input.parityOk } : {}),
  });
}

const DEFAULT_MAX_RECORDED_TUPLES = 65_536;

function validateBucketWeightsMap(
  weights: Readonly<Record<string, number>> | undefined,
  required: boolean,
): Readonly<Record<string, number>> | undefined {
  if (weights === undefined) {
    if (required) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        'bucketWeights must be provided when summaryMetricAggregation is "weighted"',
        '/bucketWeights',
      );
    }
    return undefined;
  }
  if (weights === null || typeof weights !== 'object' || Array.isArray(weights)) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'bucketWeights must be a plain object', '/bucketWeights');
  }
  const out = Object.create(null) as Record<string, number>;
  let positiveCount = 0;
  for (const key of Object.keys(weights)) {
    assertBucketId(key, `/bucketWeights/${key}`);
    const w = weights[key];
    if (typeof w !== 'number' || !Number.isFinite(w) || Object.is(w, -0) || w < 0) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `bucketWeights["${key}"] must be a finite non-negative number`,
        `/bucketWeights/${key}`,
      );
    }
    if (w > 0) positiveCount += 1;
    out[key] = w;
  }
  if (required && positiveCount === 0) {
    throw new EvolutionError(
      'EVOLUTION_SCHEMA_INVALID',
      'bucketWeights must contain at least one positive weight when summaryMetricAggregation is "weighted"',
      '/bucketWeights',
    );
  }
  return Object.freeze(out);
}

/**
 * Aggregates one or more scalar `command.v1` (`passed`, `host_execution`) check outputs per bucket
 * into bounded `(store, runId, subjectDigest, candidateId, bucketId)` `BucketMetricEntry[]` and a
 * `CandidateEvaluationResult` with `verdictReceiptCasDigest: null`, without altering `@loopwright/core`.
 */
export class HostExecutionEvaluator {
  readonly #metricBounds: ReadonlyMap<string, HostMetricBound>;
  readonly #summaryAggregation: 'mean' | 'min' | 'max' | 'weighted';
  readonly #bucketWeights: Readonly<Record<string, number>> | undefined;
  readonly #requireParityPass: boolean;
  readonly #maxRecordedTuples: number;
  readonly #scrubber: SecretScrubber;
  readonly #dispatchBucketChecks: ((proposal: CandidateEvaluationProposal) => Promise<HostExecutionDispatchOutcome>) | undefined;
  readonly #recordedTuples = new Set<string>();
  #evictedRecordedTuplesCount = 0;

  constructor(options: HostExecutionEvaluatorOptions = {}) {
    this.#metricBounds = validateMetricBoundsMap(options.metricBounds);
    this.#summaryAggregation = options.summaryMetricAggregation ?? 'mean';
    this.#bucketWeights = validateBucketWeightsMap(
      options.bucketWeights,
      this.#summaryAggregation === 'weighted',
    );
    this.#requireParityPass = options.requireParityPass === true;
    const maxTuples = options.maxRecordedTuples ?? DEFAULT_MAX_RECORDED_TUPLES;
    if (typeof maxTuples !== 'number' || !Number.isSafeInteger(maxTuples) || maxTuples < 1) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        'maxRecordedTuples must be a positive safe integer',
        '/maxRecordedTuples',
      );
    }
    this.#maxRecordedTuples = maxTuples;
    this.#scrubber = options.scrubber ?? DEFAULT_SECRET_SCRUBBER;
    this.#dispatchBucketChecks = options.dispatchBucketChecks;
  }

  /** Total count of recorded tuple keys evicted due to `maxRecordedTuples` FIFO bounding. */
  get evictedRecordedTuplesCount(): number {
    return this.#evictedRecordedTuplesCount;
  }

  /** Clear cross-call duplicate tuple memory and reset the eviction counter (e.g. after recovering from a transient host error). */
  clearRecordedTuples(): void {
    this.#recordedTuples.clear();
    this.#evictedRecordedTuplesCount = 0;
  }

  /**
   * Validate and aggregate per-bucket `command.v1` scalar check outputs into a bounded
   * `HostExecutionEvaluationResult` (`verdictReceiptCasDigest: null`, `level: 'host_execution'`).
   */
  aggregate(input: HostExecutionAggregationInput): HostExecutionEvaluationResult {
    const storeId = assertSafeIdentifier(input.storeId, '/storeId');
    const runId = assertSafeIdentifier(input.runId, '/runId');
    const candidateId = assertSafeIdentifier(input.candidateId, '/candidateId');
    const expectedSubjectDigest = assertValidDigest(input.expectedSubjectDigest, '/expectedSubjectDigest');

    if (typeof input.codeSlice !== 'string') {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'codeSlice must be a string', '/codeSlice');
    }
    if (input.completeWireRows !== undefined && typeof input.completeWireRows !== 'boolean') {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'completeWireRows must be a boolean when provided', '/completeWireRows');
    }
    if (input.allowDuplicateTuple !== undefined && typeof input.allowDuplicateTuple !== 'boolean') {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'allowDuplicateTuple must be a boolean when provided', '/allowDuplicateTuple');
    }
    assertNoSecrets(input.codeSlice, this.#scrubber, '/codeSlice');

    if (!Array.isArray(input.checks) || input.checks.length < 1 || input.checks.length > LIMITS.bucketMetrics) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        `checks must contain 1..${LIMITS.bucketMetrics} bucket check entries`,
        '/checks',
      );
    }

    const seenBuckets = new Set<string>();
    const pendingTuples: string[] = [];
    const validatedEntries: BucketMetricEntry[] = [];
    const allFindings: StructuredFinding[] = [];
    const parityByBucket = Object.create(null) as Record<string, boolean>;
    const checkEvidenceIds: string[] = [];

    let failedBucketId: string | null = null;
    let failedBucketStatus: string | null = null;
    let failedBucketDetail: string | null = null;

    for (let i = 0; i < input.checks.length; i++) {
      const check = input.checks[i]!;
      const cPath = `/checks/${i}`;

      if (check === null || typeof check !== 'object' || Array.isArray(check)) {
        throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'bucket check entry must be an object', cPath);
      }

      const checkStoreId = assertSafeIdentifier(check.storeId, `${cPath}/storeId`);
      const checkRunId = assertSafeIdentifier(check.runId, `${cPath}/runId`);
      const checkCandidateId = assertSafeIdentifier(check.candidateId, `${cPath}/candidateId`);
      const checkSubject = assertValidDigest(check.subjectDigest, `${cPath}/subjectDigest`);
      const bucketId = assertBucketId(check.bucketId, `${cPath}/bucketId`);
      const checkId = assertSafeIdentifier(check.checkId, `${cPath}/checkId`);

      assertNoSecrets(bucketId, this.#scrubber, `${cPath}/bucketId`);
      assertNoSecrets(checkId, this.#scrubber, `${cPath}/checkId`);

      // Enforce strict linking to (storeId, runId, subjectDigest, candidateId)
      if (checkStoreId !== storeId) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `unlinked check storeId "${checkStoreId}" (expected "${storeId}")`,
          `${cPath}/storeId`,
        );
      }
      if (checkRunId !== runId) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `unlinked check runId "${checkRunId}" (expected "${runId}")`,
          `${cPath}/runId`,
        );
      }
      if (checkCandidateId !== candidateId) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `unlinked check candidateId "${checkCandidateId}" (expected "${candidateId}")`,
          `${cPath}/candidateId`,
        );
      }
      if (checkSubject.hex !== expectedSubjectDigest.hex) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `unlinked subject: check subjectDigest ${checkSubject.hex} does not match expected ${expectedSubjectDigest.hex}`,
          `${cPath}/subjectDigest`,
        );
      }

      if (seenBuckets.has(bucketId)) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `duplicate bucketId "${bucketId}" in host-execution aggregation`,
          `${cPath}/bucketId`,
        );
      }
      seenBuckets.add(bucketId);

      const tupleKey = `${storeId}\0${runId}\0${expectedSubjectDigest.hex}\0${candidateId}\0${bucketId}`;
      if (input.allowDuplicateTuple !== true && this.#recordedTuples.has(tupleKey)) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `duplicate (storeId, runId, subjectDigest, candidateId, bucketId) tuple for bucket "${bucketId}"`,
          `${cPath}/bucketId`,
        );
      }
      pendingTuples.push(tupleKey);

      if (check.level !== 'host_execution') {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `host-execution evaluator requires level "host_execution" (received "${String(check.level)}")`,
          `${cPath}/level`,
        );
      }
      if (check.method !== undefined && check.method !== HOST_EXECUTION_LOCAL_CHECK_METHOD) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `host-execution evaluator requires method "${HOST_EXECUTION_LOCAL_CHECK_METHOD}" (received "${check.method}")`,
          `${cPath}/method`,
        );
      }
      if (check.producerId !== undefined && check.producerId !== HOST_EXECUTION_LOCAL_CHECK_PRODUCER_ID) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `host-execution evaluator requires producerId "${HOST_EXECUTION_LOCAL_CHECK_PRODUCER_ID}" (received "${check.producerId}")`,
          `${cPath}/producerId`,
        );
      }

      if (check.detail !== undefined && check.detail !== null) {
        if (typeof check.detail !== 'string') {
          throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'check detail must be a string or null', `${cPath}/detail`);
        }
        assertNoSecrets(check.detail, this.#scrubber, `${cPath}/detail`);
      }

      if (check.findings !== undefined) {
        const parsedFindings = parseStructuredFindingsJson(check.findings, `${cPath}/findings`);
        assertNoSecrets(canonicalizeJson(parsedFindings), this.#scrubber, `${cPath}/findings`);
        for (const f of parsedFindings) {
          if (allFindings.length < LIMITS.findings) {
            allFindings.push(f);
          }
        }
      }

      if (check.evidenceId !== undefined && check.evidenceId !== null) {
        assertNoSecrets(check.evidenceId, this.#scrubber, `${cPath}/evidenceId`);
        checkEvidenceIds.push(`${bucketId}:${check.evidenceId}`);
      } else {
        checkEvidenceIds.push(`${bucketId}:${checkId}`);
      }

      if (check.status !== 'passed') {
        parityByBucket[bucketId] = false;
        if (failedBucketId === null) {
          failedBucketId = bucketId;
          failedBucketStatus = check.status;
          failedBucketDetail = check.detail ?? null;
        }
        continue;
      }

      if (this.#summaryAggregation === 'weighted' && this.#bucketWeights !== undefined && !Object.hasOwn(this.#bucketWeights, bucketId)) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `weighted summary aggregation missing bucketWeights entry for bucket "${bucketId}"`,
          `/bucketWeights/${bucketId}`,
        );
      }

      // Passed bucket check: validate scalar numeric metrics strictly (<= 16 entries, finite, non-`-0`, in bounds).
      if (check.metrics === undefined || check.metrics === null || typeof check.metrics !== 'object' || Array.isArray(check.metrics)) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `passed bucket check "${bucketId}" must provide scalar numeric metrics`,
          `${cPath}/metrics`,
        );
      }
      const sanitizedMetrics = sanitizeUntrustedValue(check.metrics, {
        maxBytes: 16_384,
        maxCollection: LIMITS.bucketMetricEntries,
        path: `${cPath}/metrics`,
      });
      if (sanitizedMetrics === null || typeof sanitizedMetrics !== 'object' || Array.isArray(sanitizedMetrics)) {
        throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'metrics must be a key-value object', `${cPath}/metrics`);
      }
      const metricRecord = sanitizedMetrics as Record<string, unknown>;
      const metricKeys = Object.keys(metricRecord).sort(compareUtf16);
      if (metricKeys.length < 1 || metricKeys.length > LIMITS.bucketMetricEntries) {
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `bucket "${bucketId}" metrics must contain 1..${LIMITS.bucketMetricEntries} numeric entries`,
          `${cPath}/metrics`,
        );
      }
      const cleanMetrics = Object.create(null) as Record<string, number>;
      for (const mKey of metricKeys) {
        if (!Object.hasOwn(metricRecord, mKey)) continue;
        if (FORBIDDEN_PROTOTYPE_KEYS.has(mKey) || !METRIC_KEY_RE.test(mKey)) {
          throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `invalid metric key "${mKey}"`, `${cPath}/metrics/${mKey}`);
        }
        assertNoSecrets(mKey, this.#scrubber, `${cPath}/metrics/${mKey}`);
        const rawVal = metricRecord[mKey];
        if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || Object.is(rawVal, -0)) {
          throw new EvolutionError(
            'EVOLUTION_SCHEMA_INVALID',
            `bucket "${bucketId}" metric "${mKey}" must be a finite non-negative-zero number`,
            `${cPath}/metrics/${mKey}`,
          );
        }
        enforceMetricBound(mKey, rawVal, this.#metricBounds.get(mKey), `${cPath}/metrics/${mKey}`);
        cleanMetrics[mKey] = rawVal;
      }

      const bucketEntry = Object.create(null) as {
        bucketId: string;
        dimensions?: BucketDimensionsMap;
        metrics: Readonly<Record<string, number>>;
      };
      bucketEntry.bucketId = bucketId;
      if (check.dimensions !== undefined) {
        bucketEntry.dimensions = check.dimensions;
      }
      bucketEntry.metrics = cleanMetrics;
      validatedEntries.push(bucketEntry as BucketMetricEntry);

      const metricParityOk = Object.hasOwn(cleanMetrics, 'parity_ok')
        ? cleanMetrics['parity_ok'] === 1
        : true;
      parityByBucket[bucketId] = check.parityOk !== undefined
        ? (check.parityOk === true && metricParityOk)
        : metricParityOk;
    }

    // Re-validate final BucketMetricEntry[] through unmodified `@loopwright/core` validator!
    let finalBuckets: readonly BucketMetricEntry[] = Object.freeze([]);
    if (validatedEntries.length > 0) {
      validatedEntries.sort((a, b) => compareUtf16(a.bucketId, b.bucketId));
      const coreCheck = validateBucketMetrics(validatedEntries, this.#scrubber);
      if (!coreCheck.ok) {
        const firstErr = coreCheck.errors[0];
        throw new EvolutionError(
          'EVOLUTION_SCHEMA_INVALID',
          `bucketMetrics failed core contract validation: ${firstErr?.code ?? 'UNKNOWN'} at ${firstErr?.path ?? '/bucketMetrics'}`,
          firstErr?.path ?? '/bucketMetrics',
        );
      }
      finalBuckets = Object.freeze(coreCheck.value);
    }

    const summaryMetrics = this.#computeSummaryMetrics(finalBuckets);
    const allParityPassed = Object.values(parityByBucket).length > 0
      && Object.values(parityByBucket).every(v => v === true);

    let status: IndividualStatus;
    let failureReason: string | null = null;
    if (failedBucketId !== null) {
      status = 'failed';
      failureReason = failedBucketDetail !== null
        ? `HOST_CHECK_${String(failedBucketStatus).toUpperCase()}:${failedBucketId}:${failedBucketDetail.slice(0, 128)}`
        : `HOST_CHECK_${String(failedBucketStatus).toUpperCase()}:${failedBucketId}`;
    } else if (this.#requireParityPass && !allParityPassed) {
      status = 'failed';
      failureReason = 'HOST_CHECK_PARITY_FAILED';
    } else {
      status = 'passed';
    }

    // Commit recorded tuple keys only after full validation succeeds, bounding memory via FIFO eviction.
    for (const tupleKey of pendingTuples) {
      if (this.#recordedTuples.has(tupleKey)) {
        this.#recordedTuples.delete(tupleKey);
      } else if (this.#recordedTuples.size >= this.#maxRecordedTuples) {
        const oldest = this.#recordedTuples.values().next().value;
        if (oldest !== undefined) {
          this.#recordedTuples.delete(oldest);
          this.#evictedRecordedTuplesCount += 1;
        }
      }
      this.#recordedTuples.add(tupleKey);
    }

    const completeWireRows = input.completeWireRows !== false;
    const evidenceDigest = sha256DigestOfString(
      canonicalizeJson({
        level: 'host_execution',
        storeId,
        runId,
        candidateId,
        subjectDigest: expectedSubjectDigest,
        checkEvidenceIds: [...checkEvidenceIds].sort(compareUtf16),
        bucketMetrics: finalBuckets,
      }),
    );

    return Object.freeze({
      status,
      failureReason,
      codeSlice: input.codeSlice,
      metrics: summaryMetrics,
      bucketMetrics: finalBuckets,
      ...(allFindings.length > 0 ? { findings: Object.freeze(allFindings) } : {}),
      ...(input.outputArtifacts !== undefined ? { outputArtifacts: Object.freeze([...input.outputArtifacts]) } : {}),
      evidenceDigest,
      verdictReceiptCasDigest: null,
      level: 'host_execution' as const,
      measuredBucketCount: finalBuckets.length,
      parityPassed: allParityPassed,
      parityPassedByBucket: Object.freeze(parityByBucket),
      completeWireRows,
      evictedRecordedTuplesCount: this.#evictedRecordedTuplesCount,
      subjectDigest: expectedSubjectDigest,
      storeId,
      runId,
      candidateId,
    });
  }

  /**
   * Return a `CandidateEvaluator` compatible with `runEvolutionCampaign` using the configured
   * `dispatchBucketChecks` callback.
   */
  asCandidateEvaluator(): CandidateEvaluator {
    const dispatch = this.#dispatchBucketChecks;
    if (dispatch === undefined) {
      throw new EvolutionError(
        'EVOLUTION_SCHEMA_INVALID',
        'HostExecutionEvaluator.asCandidateEvaluator() requires dispatchBucketChecks option',
      );
    }
    return async (proposal: CandidateEvaluationProposal): Promise<HostExecutionEvaluationResult> => {
      const dispatched = await dispatch(proposal);
      return this.aggregate({
        storeId: dispatched.storeId,
        runId: dispatched.runId,
        candidateId: proposal.individualId,
        expectedSubjectDigest: dispatched.expectedSubjectDigest,
        codeSlice: dispatched.codeSlice,
        checks: dispatched.checks,
        ...(dispatched.outputArtifacts !== undefined ? { outputArtifacts: dispatched.outputArtifacts } : {}),
        ...(dispatched.completeWireRows !== undefined ? { completeWireRows: dispatched.completeWireRows } : {}),
      });
    };
  }

  #computeSummaryMetrics(buckets: readonly BucketMetricEntry[]): Readonly<Record<string, number>> {
    const out = Object.create(null) as Record<string, number>;
    if (buckets.length === 0) return Object.freeze(out);

    const metricKeysSet = new Set<string>();
    for (const bucket of buckets) {
      for (const k of Object.keys(bucket.metrics)) {
        if (Object.hasOwn(bucket.metrics, k)) metricKeysSet.add(k);
      }
    }
    const sortedKeys = [...metricKeysSet].sort(compareUtf16);

    for (const key of sortedKeys) {
      const pairs: Array<{ readonly bucketId: string; readonly value: number }> = [];
      for (const bucket of buckets) {
        if (!Object.hasOwn(bucket.metrics, key)) continue;
        const val = bucket.metrics[key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          pairs.push({ bucketId: bucket.bucketId, value: val });
        }
      }
      if (pairs.length === 0) continue;

      // Boolean indicator metrics (`*_ok`) aggregate conservatively via minimum (1 iff all 1).
      if (key === 'parity_ok' || key.endsWith('_ok')) {
        let minVal = pairs[0]!.value;
        for (const p of pairs) {
          if (p.value < minVal) minVal = p.value;
        }
        out[key] = Object.is(minVal, -0) ? 0 : minVal;
        continue;
      }

      if (this.#summaryAggregation === 'min') {
        let minVal = pairs[0]!.value;
        for (const p of pairs) if (p.value < minVal) minVal = p.value;
        out[key] = Object.is(minVal, -0) ? 0 : minVal;
      } else if (this.#summaryAggregation === 'max') {
        let maxVal = pairs[0]!.value;
        for (const p of pairs) if (p.value > maxVal) maxVal = p.value;
        out[key] = Object.is(maxVal, -0) ? 0 : maxVal;
      } else if (this.#summaryAggregation === 'weighted' && this.#bucketWeights !== undefined) {
        let wSum = 0;
        let vSum = 0;
        for (const p of pairs) {
          if (!Object.hasOwn(this.#bucketWeights, p.bucketId)) {
            throw new EvolutionError(
              'EVOLUTION_SCHEMA_INVALID',
              `weighted summary aggregation missing bucketWeights entry for bucket "${p.bucketId}"`,
              `/bucketWeights/${p.bucketId}`,
            );
          }
          const w = this.#bucketWeights[p.bucketId]!;
          if (Number.isFinite(w) && w > 0) {
            wSum += w;
            vSum += w * p.value;
          }
        }
        if (wSum <= 0) {
          throw new EvolutionError(
            'EVOLUTION_SCHEMA_INVALID',
            `weighted summary aggregation for metric "${key}" has zero total positive weight across measured buckets`,
            '/bucketWeights',
          );
        }
        const agg = vSum / wSum;
        out[key] = Object.is(agg, -0) ? 0 : agg;
      } else {
        const mean = pairs.reduce((acc, p) => acc + p.value, 0) / pairs.length;
        out[key] = Object.is(mean, -0) ? 0 : mean;
      }
    }

    return Object.freeze(out);
  }
}
