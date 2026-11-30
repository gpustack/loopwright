import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  SecretScrubber,
  validateRelativePath,
  type ArtifactRef,
  type BucketMetricEntry,
  type Digest,
  type HardwareDiagnostics,
  type HardwareProvenance,
  type StructuredFinding,
} from '@loopwright/core';
import { MAX_RECEIPT_FILE_BYTES } from '@loopwright/hardware-runner';
import { EVOLUTION_BLOB_DEFAULT_MEDIA_TYPE, EVOLUTION_RECEIPT_MEDIA_TYPE } from './bundle.js';
import {
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_SECRET_SCRUBBER,
  FORBIDDEN_PROTOTYPE_KEYS,
  LONE_SURROGATE_RE,
  PRINTABLE_ASCII_RE,
  SAFE_FILENAME_ID_RE,
  SAFE_ID_RE,
  SHA256_HEX_RE,
  assertCleanSecretText,
  assertIndividualArtifactsBoundToReceipt,
  assertNoSymlinkPath,
  compareUtf16,
  createNullRecord,
  decodeUtf8Strict,
  ensureDirectoryChainNoSymlink,
  makeDigest,
  parseAndVerifyReceiptBytes,
  parseDigestValue,
  publishStagingDirectoryAtomically,
  readVerifiedCasBlob,
  readVerifiedRegularFileNoFollow,
  sha256Hex,
  validateAbsoluteFilesystemPath,
  verifyNonSymlinkDirectoryFd,
  writeNewFileNoFollow,
} from './bundle-fs.js';
import {
  canonicalizeJson,
  parseArtifactRefsJson,
  parseBucketMetricsJson,
  parseEvolutionCampaignDocument,
  parseHardwareDiagnosticsJson,
  parseHardwareProvenanceJson,
  parseMetricsRecordJson,
  parseNullProtoJson,
  parseStructuredFindingsJson,
  parseTeamDiagnosisValue,
  type NullProtoJson,
} from './schema.js';
import { CAMPAIGN_SQLITE_FILENAME, DEFAULT_CAMPAIGN_CLOCK, EvolutionCampaignStore } from './store.js';
import {
  SCRATCHPAD_MAX_BYTES,
  EvolutionError,
  type BundleMemberDigest,
  type CampaignClockSource,
  type CampaignRecord,
  type CampaignStagePhase,
  type CampaignStatus,
  type EvolutionCampaignManifest,
  type IndividualMutationKind,
  type IndividualRecord,
  type IndividualStatus,
  type IslandRecord,
  type LineageEdgeRecord,
  type ModelBanditArmRecord,
  type ScratchpadSnapshotRecord,
  type TeamConfigRecord,
  type TeamPatchDiagnosis,
} from './types.js';

export const CAMPAIGN_SNAPSHOT_KIND = 'CampaignSnapshot' as const;
export const CAMPAIGN_SNAPSHOT_VERSION = 1 as const;
export const CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE = 'application/x-ndjson' as const;
export const CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE = 'application/json' as const;
export const CAMPAIGN_SNAPSHOT_SCRATCHPAD_MEDIA_TYPE = 'text/markdown' as const;

const MAX_SNAPSHOT_MANIFEST_BYTES = 1_048_576;
const MAX_SNAPSHOT_MEMBER_BYTES = 16_777_216; // 16 MiB per JSON / JSONL member
const MODEL_LABEL_RE = /^[\x21-\x7E]{1,128}$/;

const CAMPAIGN_STATUSES = ['active', 'paused', 'completed', 'failed'] as const;
const STAGE_PHASES = ['single-target', 'specialist', 'portfolio'] as const;
const INDIVIDUAL_STATUSES = ['passed', 'soft_passed', 'failed', 'preempted'] as const;
const MUTATION_KINDS = ['baseline', 'diff_tune', 'full_rewrite', 'crossover', 'portfolio'] as const;
const LINEAGE_ROLES = ['primary', 'crossover_donor', 'inspiration', 'portfolio_member'] as const;
const TEAM_CONFIG_STATUSES = ['baseline', 'trial', 'promoted', 'rolled_back'] as const;

const CAMPAIGN_MEMBER = 'campaign.json';
const INDIVIDUALS_MEMBER = 'individuals.jsonl';
const LINEAGE_MEMBER = 'lineage.jsonl';
const ISLANDS_MEMBER = 'islands.json';
const BANDIT_MEMBER = 'bandit.json';
const SCRATCHPAD_INDEX_MEMBER = 'scratchpad.jsonl';
const TEAM_CONFIGS_MEMBER = 'team_configs.jsonl';
const REQUIRED_MEMBERS: readonly string[] = Object.freeze([
  CAMPAIGN_MEMBER,
  INDIVIDUALS_MEMBER,
  LINEAGE_MEMBER,
  ISLANDS_MEMBER,
  BANDIT_MEMBER,
  SCRATCHPAD_INDEX_MEMBER,
  TEAM_CONFIGS_MEMBER,
]);

const MANIFEST_KEYS: ReadonlySet<string> = new Set(['kind', 'version', 'campaignId', 'generations', 'parentDigest', 'members']);
const GENERATIONS_KEYS: ReadonlySet<string> = new Set(['min', 'max']);
const MEMBER_KEYS: ReadonlySet<string> = new Set(['path', 'digest', 'byteLength', 'mediaType']);
const CAMPAIGN_KEYS: ReadonlySet<string> = new Set([
  'campaignId', 'name', 'status', 'stagePhase', 'activeBucketId', 'manifest', 'manifestDigest',
  'baseRevision', 'lockHash', 'driverConstraint', 'currentGeneration', 'evaluationsUsed', 'preemptionsCount',
]);
const INDIVIDUAL_KEYS: ReadonlySet<string> = new Set([
  'individualId', 'campaignId', 'islandId', 'generation', 'bucketId', 'teamConfigId', 'modelId', 'trackId',
  'mutationKind', 'status', 'failureReason', 'nicheKey', 'paretoRank', 'crowdingDistance', 'crowdingIsBoundary',
  'scalarFitness', 'offspringCount', 'codeSliceCasDigest', 'evidenceDigest', 'receipt', 'outputArtifacts',
  'metrics', 'bucketMetrics', 'hardwareDiagnostics', 'hardwareProvenance', 'findings',
]);
const INDIVIDUAL_OPTIONAL_KEYS: readonly string[] = ['bucketMetrics', 'hardwareDiagnostics', 'hardwareProvenance', 'findings'];
const INDIVIDUAL_REQUIRED_KEYS: readonly string[] = [...INDIVIDUAL_KEYS].filter(k => !INDIVIDUAL_OPTIONAL_KEYS.includes(k));
const ISLAND_KEYS: ReadonlySet<string> = new Set([
  'campaignId', 'islandId', 'activeTeamConfigId', 'currentGeneration', 'consecutiveNoGainGenerations',
  'consecutivePathologyRuns', 'lastHypervolume', 'bestRooflineHeadroom',
]);
const TEAM_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'teamConfigId', 'campaignId', 'islandId', 'parentTeamConfigId', 'createdGeneration', 'status',
  'trialBudgetGenerations', 'trialUsedGenerations', 'diagnosis', 'patchCasDigest', 'paretoAdvances', 'nicheDiscoveries',
]);
const LINEAGE_KEYS: ReadonlySet<string> = new Set([
  'campaignId', 'childIndividualId', 'parentIndividualId', 'role', 'sourceIslandId', 'createdGeneration',
]);
const BANDIT_KEYS: ReadonlySet<string> = new Set([
  'campaignId', 'modelId', 'pullCount', 'totalReward', 'meanReward', 'lastPulledGeneration',
]);
const SCRATCHPAD_KEYS: ReadonlySet<string> = new Set([
  'snapshotId', 'campaignId', 'generation', 'casDigest', 'byteLength', 'topGainsCount', 'failurePatternsCount',
]);
const DIAGNOSIS_KEYS: ReadonlySet<string> = new Set(['summary', 'plateauCategory', 'rationale']);

export interface CampaignSnapshotManifestV1 {
  readonly kind: typeof CAMPAIGN_SNAPSHOT_KIND;
  readonly version: typeof CAMPAIGN_SNAPSHOT_VERSION;
  readonly campaignId: string;
  readonly generations: { readonly min: number; readonly max: number };
  readonly parentDigest?: Digest;
  readonly members: readonly BundleMemberDigest[];
}

/** The `campaigns` row without its civil `createdAtWallMs` / `updatedAtWallMs` columns. */
export type SnapshotCampaignRecordV1 = Omit<CampaignRecord, 'createdAtWallMs' | 'updatedAtWallMs'>;

/**
 * One `individuals` row. `crowdingIsBoundary` carries the `+Infinity` crowding distance, and `receipt`
 * is the CAS digest of the approved verdict receipt or `null` when none exists.
 */
export interface SnapshotIndividualRecordV1 {
  readonly individualId: string;
  readonly campaignId: string;
  readonly islandId: number;
  readonly generation: number;
  readonly bucketId: string | null;
  readonly teamConfigId: string;
  readonly modelId: string;
  readonly trackId: string | null;
  readonly mutationKind: IndividualMutationKind;
  readonly status: IndividualStatus;
  readonly failureReason: string | null;
  readonly nicheKey: string | null;
  readonly paretoRank: number | null;
  readonly crowdingDistance: number | null;
  readonly crowdingIsBoundary: boolean;
  readonly scalarFitness: number | null;
  readonly offspringCount: number;
  readonly codeSliceCasDigest: Digest | null;
  readonly evidenceDigest: Digest | null;
  readonly receipt: Digest | null;
  readonly outputArtifacts: readonly ArtifactRef[];
  readonly metrics: Readonly<Record<string, number>>;
  readonly bucketMetrics?: readonly BucketMetricEntry[];
  readonly hardwareDiagnostics?: HardwareDiagnostics;
  readonly hardwareProvenance?: HardwareProvenance;
  readonly findings?: readonly StructuredFinding[];
}

/** One `scratchpad_snapshots` row; its content lives at `scratchpad/<casDigest>.md`. */
export type SnapshotScratchpadRecordV1 = Omit<ScratchpadSnapshotRecord, 'casRelPath' | 'createdAtWallMs'>;

/** Options shared by snapshot write, verify, and import: receipt gates, scrubber, and blob bound. */
export interface CampaignSnapshotCommonOptions {
  readonly allowSyntheticProbe?: boolean;
  readonly allowHostAttested?: boolean;
  readonly receiptSigningSecret?: string;
  readonly scrubber?: SecretScrubber;
  readonly maxBlobBytes?: number;
}

export interface WriteCampaignSnapshotOptions extends CampaignSnapshotCommonOptions {
  readonly store: EvolutionCampaignStore;
  readonly campaignId: string;
  readonly outDir: string;
  readonly parentDigest?: Digest;
  readonly overwrite?: boolean;
}

export interface WriteCampaignSnapshotResult {
  readonly outDir: string;
  readonly manifestDigest: Digest;
  readonly parentDigest?: Digest;
  readonly individualCount: number;
  readonly receiptCount: number;
  readonly blobCount: number;
}

export interface VerifyCampaignSnapshotOptions extends CampaignSnapshotCommonOptions {
  readonly bundleDir: string;
}

export interface VerifyCampaignSnapshotResult {
  readonly bundleDir: string;
  readonly manifest: CampaignSnapshotManifestV1;
  readonly manifestDigest: Digest;
  readonly individualCount: number;
  readonly receiptCount: number;
  readonly blobCount: number;
}

export interface ImportCampaignSnapshotOptions extends VerifyCampaignSnapshotOptions {
  readonly stateDir: string;
  readonly clock?: CampaignClockSource;
}

export interface ImportCampaignSnapshotResult {
  readonly stateDir: string;
  readonly dbPath: string;
  readonly campaignId: string;
  readonly snapshotDigest: Digest;
  readonly individualCount: number;
  readonly receiptCount: number;
  readonly blobCount: number;
}

interface VerifiedCampaignSnapshot {
  readonly bundleDir: string;
  readonly manifest: CampaignSnapshotManifestV1;
  readonly manifestDigest: Digest;
  readonly campaign: SnapshotCampaignRecordV1;
  readonly individuals: readonly SnapshotIndividualRecordV1[];
  readonly lineageEdges: readonly LineageEdgeRecord[];
  readonly islands: readonly IslandRecord[];
  readonly modelBanditArms: readonly ModelBanditArmRecord[];
  readonly teamConfigs: readonly TeamConfigRecord[];
  readonly scratchpadSnapshots: readonly SnapshotScratchpadRecordV1[];
  readonly scratchpadBytes: ReadonlyMap<string, Buffer>;
  readonly receiptBytes: ReadonlyMap<string, Buffer>;
  readonly blobByteLengths: ReadonlyMap<string, number>;
}

// ---------------------------------------------------------------------------
// Strict member parsers (untrusted input; every failure is ARTIFACT_INVALID)
// ---------------------------------------------------------------------------

function invalid(message: string, path: string): never {
  throw new EvolutionError('ARTIFACT_INVALID', message, path);
}

function expectObject(
  value: NullProtoJson | undefined,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: readonly string[],
  path: string,
): Record<string, NullProtoJson> {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid('expected object record', path);
  }
  const obj = value as Record<string, NullProtoJson>;
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(obj, key)) continue;
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || !allowedKeys.has(key)) {
      invalid(`unknown or forbidden field "${key}"`, `${path}/${key}`);
    }
  }
  for (const req of requiredKeys) {
    if (!Object.hasOwn(obj, req) || obj[req] === undefined) {
      invalid(`missing required field "${req}"`, `${path}/${req}`);
    }
  }
  return obj;
}

function expectString(value: NullProtoJson | undefined, minLen: number, maxLen: number, path: string): string {
  if (typeof value !== 'string') invalid('expected string', path);
  if (value.length < minLen || value.length > maxLen || LONE_SURROGATE_RE.test(value)) {
    invalid(`string length must be within ${minLen}..${maxLen}`, path);
  }
  return value;
}

function expectNullableString(value: NullProtoJson | undefined, minLen: number, maxLen: number, path: string): string | null {
  return value === null || value === undefined ? null : expectString(value, minLen, maxLen, path);
}

function expectSafeId(value: NullProtoJson | undefined, path: string): string {
  const s = expectString(value, 1, 128, path);
  if (FORBIDDEN_PROTOTYPE_KEYS.has(s) || !SAFE_ID_RE.test(s)) invalid(`invalid id "${s}"`, path);
  return s;
}

function expectNullableSafeId(value: NullProtoJson | undefined, path: string): string | null {
  return value === null || value === undefined ? null : expectSafeId(value, path);
}

function expectInteger(value: NullProtoJson | undefined, min: number, max: number, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    invalid(`expected integer within ${min}..${max}`, path);
  }
  return value;
}

function expectNullableInteger(value: NullProtoJson | undefined, min: number, max: number, path: string): number | null {
  return value === null || value === undefined ? null : expectInteger(value, min, max, path);
}

function expectFinite(value: NullProtoJson | undefined, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0) || value < 0) {
    invalid('expected finite non-negative number', path);
  }
  return value;
}

function expectNullableFinite(value: NullProtoJson | undefined, path: string): number | null {
  return value === null || value === undefined ? null : expectFinite(value, path);
}

function expectBoolean(value: NullProtoJson | undefined, path: string): boolean {
  if (typeof value !== 'boolean') invalid('expected boolean', path);
  return value;
}

function expectEnum<T extends string>(value: NullProtoJson | undefined, allowed: readonly T[], path: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(`expected one of [${allowed.join(', ')}]`, path);
  }
  return value as T;
}

function expectDigest(value: NullProtoJson | undefined, path: string): Digest {
  return parseDigestValue(value, 'ARTIFACT_INVALID', path);
}

function expectNullableDigest(value: NullProtoJson | undefined, path: string): Digest | null {
  return value === null || value === undefined ? null : parseDigestValue(value, 'ARTIFACT_INVALID', path);
}

function parseJsonMember(text: string, diagPath: string, maxBytes: number): NullProtoJson {
  try {
    return parseNullProtoJson(text, maxBytes, diagPath);
  } catch (err: unknown) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `invalid ${diagPath}: ${err instanceof Error ? err.message : String(err)}`,
      diagPath,
    );
  }
}

function parseJsonLines(text: string, relPath: string, maxLineBytes: number): readonly NullProtoJson[] {
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.map((line, index) => {
    if (line.length === 0) invalid('blank line inside JSONL member', `${relPath}/${index}`);
    return parseJsonMember(line, `${relPath}/${index}`, maxLineBytes);
  });
}

function parseArrayMember(text: string, relPath: string): readonly NullProtoJson[] {
  const parsed = parseJsonMember(text, `/${relPath}`, MAX_SNAPSHOT_MEMBER_BYTES);
  if (!Array.isArray(parsed)) invalid(`${relPath} must be an array`, `/${relPath}`);
  return parsed;
}

function parseManifest(obj: Record<string, NullProtoJson>, path: string): CampaignSnapshotManifestV1 {
  if (obj['kind'] !== CAMPAIGN_SNAPSHOT_KIND || obj['version'] !== CAMPAIGN_SNAPSHOT_VERSION) {
    invalid(`manifest.json must have kind: "${CAMPAIGN_SNAPSHOT_KIND}" and version: ${CAMPAIGN_SNAPSHOT_VERSION}`, path);
  }
  const campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  const genObj = expectObject(obj['generations'], GENERATIONS_KEYS, ['min', 'max'], `${path}/generations`);
  const min = expectInteger(genObj['min'], 0, Number.MAX_SAFE_INTEGER, `${path}/generations/min`);
  const max = expectInteger(genObj['max'], min, Number.MAX_SAFE_INTEGER, `${path}/generations/max`);
  let parentDigest: Digest | undefined;
  if (obj['parentDigest'] !== undefined) {
    parentDigest = expectDigest(obj['parentDigest'], `${path}/parentDigest`);
  }
  if (!Array.isArray(obj['members']) || obj['members'].length === 0) {
    invalid('members must be a non-empty array', `${path}/members`);
  }
  const seenPaths = new Set<string>();
  const members: BundleMemberDigest[] = [];
  for (let i = 0; i < obj['members'].length; i++) {
    const mPath = `${path}/members/${i}`;
    const mObj = expectObject(obj['members'][i], MEMBER_KEYS, ['path', 'digest', 'byteLength'], mPath);
    const relPath = expectString(mObj['path'], 1, 512, `${mPath}/path`);
    if (!validateRelativePath(relPath).ok || !isAllowedMemberPath(relPath)) {
      invalid(`invalid snapshot member path "${relPath}"`, `${mPath}/path`);
    }
    if (seenPaths.has(relPath)) invalid(`duplicate member path "${relPath}"`, `${mPath}/path`);
    seenPaths.add(relPath);
    members.push({
      path: relPath,
      digest: expectDigest(mObj['digest'], `${mPath}/digest`),
      byteLength: expectInteger(mObj['byteLength'], 0, Number.MAX_SAFE_INTEGER, `${mPath}/byteLength`),
      ...(mObj['mediaType'] === undefined
        ? {}
        : { mediaType: expectString(mObj['mediaType'], 1, 128, `${mPath}/mediaType`) }),
    });
  }
  for (const required of REQUIRED_MEMBERS) {
    if (!seenPaths.has(required)) invalid(`manifest.json does not list required member "${required}"`, `${path}/members`);
  }
  const out = createNullRecord<{
    kind: typeof CAMPAIGN_SNAPSHOT_KIND;
    version: typeof CAMPAIGN_SNAPSHOT_VERSION;
    campaignId: string;
    generations: { readonly min: number; readonly max: number };
    parentDigest?: Digest;
    members: readonly BundleMemberDigest[];
  }>();
  out.kind = CAMPAIGN_SNAPSHOT_KIND;
  out.version = CAMPAIGN_SNAPSHOT_VERSION;
  out.campaignId = campaignId;
  out.generations = Object.freeze({ min, max });
  if (parentDigest !== undefined) out.parentDigest = parentDigest;
  out.members = Object.freeze(members.sort((a, b) => compareUtf16(a.path, b.path)));
  return out as CampaignSnapshotManifestV1;
}

function isAllowedMemberPath(relPath: string): boolean {
  if (REQUIRED_MEMBERS.includes(relPath)) return true;
  const blob = /^blobs\/sha256\/([0-9a-f]{64})$/.exec(relPath);
  if (blob !== null) return true;
  const scratchpad = /^scratchpad\/([0-9a-f]{64})\.md$/.exec(relPath);
  if (scratchpad !== null) return true;
  const receipt = /^receipts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.verdict\.json$/.exec(relPath);
  return receipt !== null && receipt[1] !== '.' && receipt[1] !== '..';
}

function scratchpadPath(hex: string): string {
  return `scratchpad/${hex}.md`;
}

function parseCampaign(obj: Record<string, NullProtoJson>, path: string): SnapshotCampaignRecordV1 {
  const campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  const manifestValue = obj['manifest'];
  if (manifestValue === null || typeof manifestValue !== 'object' || Array.isArray(manifestValue)) {
    invalid('campaign manifest must be an object', `${path}/manifest`);
  }
  let manifest: EvolutionCampaignManifest;
  try {
    manifest = parseEvolutionCampaignDocument(manifestValue);
  } catch (err: unknown) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `invalid ${path}/manifest: ${err instanceof Error ? err.message : String(err)}`,
      `${path}/manifest`,
    );
  }
  const out = createNullRecord<{
    campaignId: string;
    name: string;
    status: CampaignStatus;
    stagePhase: CampaignStagePhase;
    activeBucketId: string | null;
    manifest: EvolutionCampaignManifest;
    manifestDigest: Digest;
    baseRevision: string;
    lockHash: Digest;
    driverConstraint: string | null;
    currentGeneration: number;
    evaluationsUsed: number;
    preemptionsCount: number;
  }>();
  out.campaignId = campaignId;
  out.name = expectString(obj['name'], 1, 128, `${path}/name`);
  out.status = expectEnum(obj['status'], CAMPAIGN_STATUSES, `${path}/status`);
  out.stagePhase = expectEnum(obj['stagePhase'], STAGE_PHASES, `${path}/stagePhase`);
  out.activeBucketId = expectNullableString(obj['activeBucketId'], 1, 128, `${path}/activeBucketId`);
  out.manifest = manifest;
  out.manifestDigest = expectDigest(obj['manifestDigest'], `${path}/manifestDigest`);
  out.baseRevision = expectString(obj['baseRevision'], 1, 128, `${path}/baseRevision`);
  out.lockHash = expectDigest(obj['lockHash'], `${path}/lockHash`);
  const driverConstraint = expectNullableString(obj['driverConstraint'], 1, 128, `${path}/driverConstraint`);
  if (driverConstraint !== null && !PRINTABLE_ASCII_RE.test(driverConstraint)) {
    invalid('driverConstraint must be printable ASCII', `${path}/driverConstraint`);
  }
  out.driverConstraint = driverConstraint;
  out.currentGeneration = expectInteger(obj['currentGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/currentGeneration`);
  out.evaluationsUsed = expectInteger(obj['evaluationsUsed'], 0, Number.MAX_SAFE_INTEGER, `${path}/evaluationsUsed`);
  out.preemptionsCount = expectInteger(obj['preemptionsCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/preemptionsCount`);
  return out as SnapshotCampaignRecordV1;
}

function parseIndividual(obj: Record<string, NullProtoJson>, path: string): SnapshotIndividualRecordV1 {
  const out = createNullRecord<Record<string, unknown>>();
  out.individualId = expectSafeId(obj['individualId'], `${path}/individualId`);
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.islandId = expectInteger(obj['islandId'], 0, 15, `${path}/islandId`);
  out.generation = expectInteger(obj['generation'], 0, Number.MAX_SAFE_INTEGER, `${path}/generation`);
  out.bucketId = expectNullableString(obj['bucketId'], 1, 128, `${path}/bucketId`);
  out.teamConfigId = expectSafeId(obj['teamConfigId'], `${path}/teamConfigId`);
  out.modelId = expectString(obj['modelId'], 1, 128, `${path}/modelId`);
  if (!MODEL_LABEL_RE.test(out.modelId as string)) invalid('modelId must be printable ASCII', `${path}/modelId`);
  out.trackId = expectNullableString(obj['trackId'], 1, 128, `${path}/trackId`);
  out.mutationKind = expectEnum(obj['mutationKind'], MUTATION_KINDS, `${path}/mutationKind`);
  out.status = expectEnum(obj['status'], INDIVIDUAL_STATUSES, `${path}/status`);
  out.failureReason = expectNullableString(obj['failureReason'], 1, 256, `${path}/failureReason`);
  out.nicheKey = expectNullableString(obj['nicheKey'], 1, 256, `${path}/nicheKey`);
  out.paretoRank = expectNullableInteger(obj['paretoRank'], 1, Number.MAX_SAFE_INTEGER, `${path}/paretoRank`);
  const crowdingIsBoundary = expectBoolean(obj['crowdingIsBoundary'], `${path}/crowdingIsBoundary`);
  const crowdingDistance = expectNullableFinite(obj['crowdingDistance'], `${path}/crowdingDistance`);
  if (crowdingIsBoundary && crowdingDistance !== null) {
    invalid('crowdingDistance must be null when crowdingIsBoundary is true', `${path}/crowdingDistance`);
  }
  out.crowdingIsBoundary = crowdingIsBoundary;
  out.crowdingDistance = crowdingDistance;
  out.scalarFitness = expectNullableFinite(obj['scalarFitness'], `${path}/scalarFitness`);
  out.offspringCount = expectInteger(obj['offspringCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/offspringCount`);
  out.codeSliceCasDigest = expectNullableDigest(obj['codeSliceCasDigest'], `${path}/codeSliceCasDigest`);
  out.evidenceDigest = expectNullableDigest(obj['evidenceDigest'], `${path}/evidenceDigest`);
  out.receipt = expectNullableDigest(obj['receipt'], `${path}/receipt`);
  try {
    out.outputArtifacts = parseArtifactRefsJson(obj['outputArtifacts'] as unknown as readonly ArtifactRef[], `${path}/outputArtifacts`);
    out.metrics = parseMetricsRecordJson(obj['metrics'] as Readonly<Record<string, number>>, `${path}/metrics`);
    if (obj['bucketMetrics'] !== undefined && obj['bucketMetrics'] !== null) {
      out.bucketMetrics = parseBucketMetricsJson(obj['bucketMetrics'] as unknown as readonly BucketMetricEntry[]);
    }
    if (obj['hardwareDiagnostics'] !== undefined && obj['hardwareDiagnostics'] !== null) {
      out.hardwareDiagnostics = parseHardwareDiagnosticsJson(obj['hardwareDiagnostics'] as unknown as HardwareDiagnostics);
    }
    if (obj['hardwareProvenance'] !== undefined && obj['hardwareProvenance'] !== null) {
      out.hardwareProvenance = parseHardwareProvenanceJson(obj['hardwareProvenance'] as unknown as HardwareProvenance, `${path}/hardwareProvenance`);
    }
    if (obj['findings'] !== undefined && obj['findings'] !== null) {
      out.findings = parseStructuredFindingsJson(obj['findings'] as unknown as readonly StructuredFinding[], `${path}/findings`);
    }
  } catch (err: unknown) {
    if (err instanceof EvolutionError && err.code === 'SECRET_LEAK_DETECTED') throw err;
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `invalid individual record: ${err instanceof Error ? err.message : String(err)}`,
      path,
    );
  }
  return out as unknown as SnapshotIndividualRecordV1;
}

function parseIsland(obj: Record<string, NullProtoJson>, path: string): IslandRecord {
  const out = createNullRecord<Record<string, unknown>>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.islandId = expectInteger(obj['islandId'], 0, 15, `${path}/islandId`);
  out.activeTeamConfigId = expectSafeId(obj['activeTeamConfigId'], `${path}/activeTeamConfigId`);
  out.currentGeneration = expectInteger(obj['currentGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/currentGeneration`);
  out.consecutiveNoGainGenerations = expectInteger(obj['consecutiveNoGainGenerations'], 0, Number.MAX_SAFE_INTEGER, `${path}/consecutiveNoGainGenerations`);
  out.consecutivePathologyRuns = expectInteger(obj['consecutivePathologyRuns'], 0, Number.MAX_SAFE_INTEGER, `${path}/consecutivePathologyRuns`);
  out.lastHypervolume = expectFinite(obj['lastHypervolume'], `${path}/lastHypervolume`);
  out.bestRooflineHeadroom = expectNullableFinite(obj['bestRooflineHeadroom'], `${path}/bestRooflineHeadroom`);
  return out as unknown as IslandRecord;
}

function parseTeamDiagnosis(value: NullProtoJson | undefined, path: string): TeamPatchDiagnosis | null {
  if (value === null || value === undefined) return null;
  const obj = expectObject(value, DIAGNOSIS_KEYS, ['summary', 'plateauCategory', 'rationale'], path);
  try {
    return parseTeamDiagnosisValue(obj, path);
  } catch (err: unknown) {
    throw new EvolutionError('ARTIFACT_INVALID', `invalid diagnosis: ${err instanceof Error ? err.message : String(err)}`, path);
  }
}

function parseTeamConfig(obj: Record<string, NullProtoJson>, path: string): TeamConfigRecord {
  const out = createNullRecord<Record<string, unknown>>();
  out.teamConfigId = expectSafeId(obj['teamConfigId'], `${path}/teamConfigId`);
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.islandId = expectInteger(obj['islandId'], 0, 15, `${path}/islandId`);
  out.parentTeamConfigId = expectNullableSafeId(obj['parentTeamConfigId'], `${path}/parentTeamConfigId`);
  out.createdGeneration = expectInteger(obj['createdGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/createdGeneration`);
  out.status = expectEnum(obj['status'], TEAM_CONFIG_STATUSES, `${path}/status`);
  out.trialBudgetGenerations = expectInteger(obj['trialBudgetGenerations'], 0, Number.MAX_SAFE_INTEGER, `${path}/trialBudgetGenerations`);
  out.trialUsedGenerations = expectInteger(obj['trialUsedGenerations'], 0, Number.MAX_SAFE_INTEGER, `${path}/trialUsedGenerations`);
  out.diagnosis = parseTeamDiagnosis(obj['diagnosis'], `${path}/diagnosis`);
  out.patchCasDigest = expectNullableDigest(obj['patchCasDigest'], `${path}/patchCasDigest`);
  out.paretoAdvances = expectInteger(obj['paretoAdvances'], 0, Number.MAX_SAFE_INTEGER, `${path}/paretoAdvances`);
  out.nicheDiscoveries = expectInteger(obj['nicheDiscoveries'], 0, Number.MAX_SAFE_INTEGER, `${path}/nicheDiscoveries`);
  return out as unknown as TeamConfigRecord;
}

function parseLineageEdge(obj: Record<string, NullProtoJson>, path: string): LineageEdgeRecord {
  const out = createNullRecord<Record<string, unknown>>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.childIndividualId = expectSafeId(obj['childIndividualId'], `${path}/childIndividualId`);
  out.parentIndividualId = expectSafeId(obj['parentIndividualId'], `${path}/parentIndividualId`);
  if (out.childIndividualId === out.parentIndividualId) invalid('lineage edge cannot link an individual to itself', path);
  out.role = expectEnum(obj['role'], LINEAGE_ROLES, `${path}/role`);
  out.sourceIslandId = expectInteger(obj['sourceIslandId'], 0, 15, `${path}/sourceIslandId`);
  out.createdGeneration = expectInteger(obj['createdGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/createdGeneration`);
  return out as unknown as LineageEdgeRecord;
}

function parseBanditArm(obj: Record<string, NullProtoJson>, path: string): ModelBanditArmRecord {
  const out = createNullRecord<Record<string, unknown>>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.modelId = expectString(obj['modelId'], 1, 128, `${path}/modelId`);
  out.pullCount = expectInteger(obj['pullCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/pullCount`);
  out.totalReward = expectFinite(obj['totalReward'], `${path}/totalReward`);
  out.meanReward = expectFinite(obj['meanReward'], `${path}/meanReward`);
  out.lastPulledGeneration = expectNullableInteger(obj['lastPulledGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/lastPulledGeneration`);
  return out as unknown as ModelBanditArmRecord;
}

function parseScratchpad(obj: Record<string, NullProtoJson>, path: string): SnapshotScratchpadRecordV1 {
  const out = createNullRecord<Record<string, unknown>>();
  out.snapshotId = expectSafeId(obj['snapshotId'], `${path}/snapshotId`);
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.generation = expectInteger(obj['generation'], 0, Number.MAX_SAFE_INTEGER, `${path}/generation`);
  out.casDigest = expectDigest(obj['casDigest'], `${path}/casDigest`);
  out.byteLength = expectInteger(obj['byteLength'], 0, SCRATCHPAD_MAX_BYTES, `${path}/byteLength`);
  out.topGainsCount = expectInteger(obj['topGainsCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/topGainsCount`);
  out.failurePatternsCount = expectInteger(obj['failurePatternsCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/failurePatternsCount`);
  return out as unknown as SnapshotScratchpadRecordV1;
}

// ---------------------------------------------------------------------------
// Serialization (deterministic canonical JSON; no timestamps)
// ---------------------------------------------------------------------------

function serializeJsonl(records: readonly object[]): string {
  return records.length === 0 ? '' : `${records.map(r => canonicalizeJson(r)).join('\n')}\n`;
}

/** `crowdingDistance: +Infinity` becomes `crowdingIsBoundary: true`; `verdictReceiptCasDigest` becomes `receipt`. */
function toIndividualV1(ind: IndividualRecord, receipt: Digest | null): SnapshotIndividualRecordV1 {
  const isBoundary = ind.crowdingDistance === Number.POSITIVE_INFINITY;
  return {
    individualId: ind.individualId,
    campaignId: ind.campaignId,
    islandId: ind.islandId,
    generation: ind.generation,
    bucketId: ind.bucketId,
    teamConfigId: ind.teamConfigId,
    modelId: ind.modelId,
    trackId: ind.trackId,
    mutationKind: ind.mutationKind,
    status: ind.status,
    failureReason: ind.failureReason,
    nicheKey: ind.nicheKey,
    paretoRank: ind.paretoRank,
    crowdingDistance: isBoundary ? null : ind.crowdingDistance,
    crowdingIsBoundary: isBoundary,
    scalarFitness: ind.scalarFitness,
    offspringCount: ind.offspringCount,
    codeSliceCasDigest: ind.codeSliceCasDigest,
    evidenceDigest: ind.evidenceDigest,
    receipt,
    outputArtifacts: ind.outputArtifacts,
    metrics: ind.metrics,
    ...(ind.bucketMetrics !== undefined ? { bucketMetrics: ind.bucketMetrics } : {}),
    ...(ind.hardwareDiagnostics !== undefined ? { hardwareDiagnostics: ind.hardwareDiagnostics } : {}),
    ...(ind.hardwareProvenance !== undefined ? { hardwareProvenance: ind.hardwareProvenance } : {}),
    ...(ind.findings !== undefined ? { findings: ind.findings } : {}),
  };
}

function toScratchpadV1(snap: ScratchpadSnapshotRecord): SnapshotScratchpadRecordV1 {
  return {
    snapshotId: snap.snapshotId,
    campaignId: snap.campaignId,
    generation: snap.generation,
    casDigest: snap.casDigest,
    byteLength: snap.byteLength,
    topGainsCount: snap.topGainsCount,
    failurePatternsCount: snap.failurePatternsCount,
  };
}

/** Read only the `status` field of a stored receipt so a signed non-approved verdict can be skipped. */
function peekReceiptStatus(rawBytes: Uint8Array, individualId: string): string {
  const diagPath = `/receipts/${individualId}`;
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_RECEIPT_FILE_BYTES) {
    throw new EvolutionError('ARTIFACT_INVALID', `receipt exceeds bounds for ${individualId}`, diagPath);
  }
  let parsed: NullProtoJson;
  try {
    parsed = parseNullProtoJson(decodeUtf8Strict(rawBytes, diagPath), MAX_RECEIPT_FILE_BYTES, diagPath);
  } catch (err: unknown) {
    throw new EvolutionError('ARTIFACT_INVALID', `malformed verdict receipt JSON: ${err instanceof Error ? err.message : String(err)}`, diagPath);
  }
  const status = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, NullProtoJson>)['status']
    : undefined;
  if (typeof status !== 'string') {
    throw new EvolutionError('ARTIFACT_INVALID', `receipt has no status for ${individualId}`, `${diagPath}/status`);
  }
  return status;
}

async function readVerifiedCasBlobIfExists(
  campaignRoot: string,
  digestHex: string,
  maxBlobBytes: number,
): Promise<number | null> {
  try {
    const bytes = await readVerifiedCasBlob(campaignRoot, digestHex, { maxBytes: maxBlobBytes });
    return bytes.byteLength;
  } catch (err: unknown) {
    if (err instanceof EvolutionError && err.code === 'ARTIFACT_MISSING') return null;
    throw err;
  }
}

function resolveOptions(options: CampaignSnapshotCommonOptions): {
  readonly scrubber: SecretScrubber;
  readonly allowSyntheticProbe: boolean;
  readonly allowHostAttested: boolean;
  readonly maxBlobBytes: number;
  readonly receiptSigningSecret: string | undefined;
} {
  if (!options || typeof options !== 'object') {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'campaign snapshot options must be an object');
  }
  const maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 1) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'maxBlobBytes must be a positive integer', '/maxBlobBytes');
  }
  return {
    scrubber: options.scrubber ?? DEFAULT_SECRET_SCRUBBER,
    allowSyntheticProbe: options.allowSyntheticProbe === true,
    allowHostAttested: options.allowHostAttested === true,
    maxBlobBytes,
    receiptSigningSecret: typeof options.receiptSigningSecret === 'string' && options.receiptSigningSecret.length > 0
      ? options.receiptSigningSecret
      : undefined,
  };
}

/**
 * Deterministically write a `campaign-snapshot.v1` directory from `campaign.sqlite`: every evaluated
 * individual, lineage, islands, bandit arms, team configs, scratchpads, the CAS blobs the campaign
 * needs to continue, and every approved verdict receipt, verified fail-closed exactly as
 * `exportEvolutionBundle` verifies receipts. Nothing here copies clock or fence state.
 */
export async function writeCampaignSnapshot(options: WriteCampaignSnapshotOptions): Promise<WriteCampaignSnapshotResult> {
  const resolved = resolveOptions(options);
  const overwrite = options.overwrite !== false;
  const campaignRoot = options.store.campaignRoot;

  const outDir = validateAbsoluteFilesystemPath(options.outDir, 'outDir');
  await assertNoSymlinkPath(outDir, { checkLeaf: true, diagPath: outDir });
  const preOutStat = await lstat(outDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at outDir: ${outDir}`, outDir);
    }
    throw err;
  });
  if (preOutStat !== null) {
    if (preOutStat.isSymbolicLink()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `outDir cannot be a symlink: ${outDir}`, outDir);
    }
    if (!preOutStat.isDirectory()) {
      throw new EvolutionError('ARTIFACT_INVALID', `outDir exists and is not a directory: ${outDir}`, outDir);
    }
    if (!overwrite) {
      throw new EvolutionError('EVOLUTION_CONFLICT', `outDir already exists: ${outDir}`, outDir);
    }
  }

  const campaign = await options.store.getCampaign(options.campaignId);
  if (!campaign) {
    throw new EvolutionError('EVOLUTION_NOT_FOUND', `campaign "${options.campaignId}" not found`, '/campaignId');
  }

  let parentDigest: Digest | undefined;
  const provenance = await options.store.getSnapshotProvenance(options.campaignId);
  if (options.parentDigest !== undefined) {
    if (options.parentDigest.algorithm !== 'sha256' || !SHA256_HEX_RE.test(options.parentDigest.hex)) {
      throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'invalid parentDigest', '/parentDigest');
    }
    if (provenance !== null && provenance.snapshotDigest.hex !== options.parentDigest.hex) {
      throw new EvolutionError(
        'EVOLUTION_CONFLICT',
        `parentDigest ${options.parentDigest.hex} does not match the imported snapshot ${provenance.snapshotDigest.hex}`,
        '/parentDigest',
      );
    }
    parentDigest = makeDigest(options.parentDigest.hex);
  } else if (provenance !== null) {
    parentDigest = makeDigest(provenance.snapshotDigest.hex);
  }

  const individuals = await options.store.listIndividuals(options.campaignId);
  const islands = await options.store.listIslands(options.campaignId);
  const teamConfigs = await options.store.listTeamConfigs(options.campaignId);
  const lineageEdges = await options.store.listLineageEdges(options.campaignId);
  const banditArms = await options.store.listModelBanditArms(options.campaignId);
  const scratchpads = await options.store.listScratchpadSnapshots(options.campaignId);

  // Receipts: only approved verdicts travel; every other stored verdict exports as receipt: null.
  const receiptBytes = new Map<string, Buffer>();
  const blobByteLengths = new Map<string, number>();
  const scratchpadByteLengths = new Map<string, number>();
  const requireCasBlob = async (digest: Digest, memberPath: string): Promise<number> => {
    const byteLength = await readVerifiedCasBlobIfExists(campaignRoot, digest.hex, resolved.maxBlobBytes);
    if (byteLength === null) {
      throw new EvolutionError('ARTIFACT_MISSING', `CAS blob ${digest.hex} not found in campaign store`, memberPath);
    }
    return byteLength;
  };
  const requireBlob = async (digest: Digest): Promise<void> => {
    blobByteLengths.set(digest.hex, await requireCasBlob(digest, `/blobs/sha256/${digest.hex}`));
  };

  const individualDocs: SnapshotIndividualRecordV1[] = [];
  let minGeneration = 0;
  let maxGeneration = 0;
  for (const ind of individuals) {
    const { codeSliceCasDigest, verdictReceiptCasDigest } = ind;
    if (codeSliceCasDigest !== null) await requireBlob(codeSliceCasDigest);
    let receipt: Digest | null = null;
    if (verdictReceiptCasDigest !== null) {
      if (!SAFE_FILENAME_ID_RE.test(ind.individualId) || ind.individualId === '.' || ind.individualId === '..') {
        throw new EvolutionError('ARTIFACT_INVALID', `unsafe individualId for receipt filename: "${ind.individualId}"`);
      }
      const rawBytes = await readVerifiedCasBlob(campaignRoot, verdictReceiptCasDigest.hex, {
        maxBytes: MAX_RECEIPT_FILE_BYTES,
      });
      if (peekReceiptStatus(rawBytes, ind.individualId) === 'approved') {
        if (resolved.receiptSigningSecret === undefined) {
          throw new EvolutionError(
            'EXPORT_UNVERIFIED_FORBIDDEN',
            `receiptSigningSecret is required to verify the approved verdict receipt of ${ind.individualId}`,
            '/receiptSigningSecret',
          );
        }
        const parsed = await parseAndVerifyReceiptBytes(rawBytes, {
          individualId: ind.individualId,
          expectedLockHash: campaign.lockHash,
          expectedTargetCellId: campaign.manifest.spec.targetCellId,
          allowSyntheticProbe: resolved.allowSyntheticProbe,
          allowHostAttested: resolved.allowHostAttested,
          receiptSigningSecret: resolved.receiptSigningSecret,
          scrubber: resolved.scrubber,
          maxBlobBytes: resolved.maxBlobBytes,
        });
        if (parsed.receipt.runId.startsWith('ind-') && parsed.receipt.runId !== ind.individualId) {
          throw new EvolutionError(
            'EXPORT_UNVERIFIED_FORBIDDEN',
            `receipt runId "${parsed.receipt.runId}" does not match individual "${ind.individualId}"`,
            `/receipts/${ind.individualId}/runId`,
          );
        }
        if (ind.hardwareProvenance !== undefined
          && canonicalizeJson(ind.hardwareProvenance) !== canonicalizeJson(parsed.provenance)) {
          throw new EvolutionError(
            'ARTIFACT_INVALID',
            `individual "${ind.individualId}" persisted hardwareProvenance diverges from signed verdict receipt`,
          );
        }
        assertIndividualArtifactsBoundToReceipt(ind, parsed.outputArtifacts);
        for (const art of parsed.outputArtifacts) await requireBlob(art.digest);
        receiptBytes.set(ind.individualId, rawBytes);
        receipt = makeDigest(verdictReceiptCasDigest.hex);
      }
    }
    if (receipt === null) {
      // Without a signed claim, artifact blobs travel only when the store still holds them.
      for (const art of ind.outputArtifacts) {
        const byteLength = await readVerifiedCasBlobIfExists(campaignRoot, art.digest.hex, resolved.maxBlobBytes);
        if (byteLength !== null) blobByteLengths.set(art.digest.hex, byteLength);
      }
    }
    individualDocs.push(toIndividualV1(ind, receipt));
    if (individualDocs.length === 1) {
      minGeneration = ind.generation;
      maxGeneration = ind.generation;
    } else {
      minGeneration = Math.min(minGeneration, ind.generation);
      maxGeneration = Math.max(maxGeneration, ind.generation);
    }
  }
  for (const tc of teamConfigs) {
    const { patchCasDigest } = tc;
    if (patchCasDigest !== null) await requireBlob(patchCasDigest);
  }
  for (const snap of scratchpads) {
    scratchpadByteLengths.set(snap.casDigest.hex, await requireCasBlob(snap.casDigest, scratchpadPath(snap.casDigest.hex)));
  }

  const campaignDoc: Record<string, unknown> = {};
  for (const key of [
    'campaignId', 'name', 'status', 'stagePhase', 'activeBucketId', 'manifest', 'manifestDigest',
    'baseRevision', 'lockHash', 'driverConstraint', 'currentGeneration', 'evaluationsUsed', 'preemptionsCount',
  ] as const) {
    campaignDoc[key] = campaign[key];
  }

  const members: BundleMemberDigest[] = [];
  const stagedFiles: { readonly relPath: string; readonly bytes: Buffer; readonly mediaType: string }[] = [];
  const pushText = (relPath: string, text: string, mediaType: string): void => {
    assertCleanSecretText(text, resolved.scrubber, `/${relPath}`);
    stagedFiles.push({ relPath, bytes: Buffer.from(text, 'utf8'), mediaType });
  };
  pushText(CAMPAIGN_MEMBER, canonicalizeJson(campaignDoc), CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE);
  pushText(INDIVIDUALS_MEMBER, serializeJsonl(individualDocs), CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE);
  pushText(LINEAGE_MEMBER, serializeJsonl(lineageEdges), CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE);
  pushText(ISLANDS_MEMBER, canonicalizeJson(islands), CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE);
  pushText(BANDIT_MEMBER, canonicalizeJson(banditArms), CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE);
  pushText(TEAM_CONFIGS_MEMBER, serializeJsonl(teamConfigs), CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE);
  pushText(SCRATCHPAD_INDEX_MEMBER, serializeJsonl(scratchpads.map(toScratchpadV1)), CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE);
  for (const rec of stagedFiles) {
    members.push({ path: rec.relPath, digest: makeDigest(sha256Hex(rec.bytes)), byteLength: rec.bytes.byteLength, mediaType: rec.mediaType });
  }

  // Content blobs: re-read one verified CAS blob at a time so memory stays O(1) blob.
  const scratchpadRelPaths = [...scratchpadByteLengths.keys()].sort(compareUtf16).map(scratchpadPath);
  const blobRelPaths = [...blobByteLengths.keys()].sort(compareUtf16).map(hex => `blobs/sha256/${hex}`);
  for (const relPath of scratchpadRelPaths) {
    const hex = relPath.slice('scratchpad/'.length, -'.md'.length);
    members.push({
      path: relPath,
      digest: makeDigest(hex),
      byteLength: scratchpadByteLengths.get(hex)!,
      mediaType: CAMPAIGN_SNAPSHOT_SCRATCHPAD_MEDIA_TYPE,
    });
  }
  for (const relPath of blobRelPaths) {
    const hex = relPath.slice('blobs/sha256/'.length);
    members.push({ path: relPath, digest: makeDigest(hex), byteLength: blobByteLengths.get(hex)!, mediaType: EVOLUTION_BLOB_DEFAULT_MEDIA_TYPE });
  }
  for (const id of [...receiptBytes.keys()].sort(compareUtf16)) {
    const bytes = receiptBytes.get(id)!;
    members.push({
      path: `receipts/${id}.verdict.json`,
      digest: makeDigest(sha256Hex(bytes)),
      byteLength: bytes.byteLength,
      mediaType: EVOLUTION_RECEIPT_MEDIA_TYPE,
    });
  }
  members.sort((a, b) => compareUtf16(a.path, b.path));

  const manifest = createNullRecord<Record<string, unknown>>();
  manifest.kind = CAMPAIGN_SNAPSHOT_KIND;
  manifest.version = CAMPAIGN_SNAPSHOT_VERSION;
  manifest.campaignId = campaign.campaignId;
  manifest.generations = { min: minGeneration, max: maxGeneration };
  if (parentDigest !== undefined) manifest.parentDigest = parentDigest;
  manifest.members = members;
  const manifestText = canonicalizeJson(manifest);
  assertCleanSecretText(manifestText, resolved.scrubber, '/manifest.json');
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  const manifestDigest = makeDigest(sha256Hex(manifestBytes));

  const parentDir = dirname(outDir);
  await ensureDirectoryChainNoSymlink(parentDir, 0o755);
  const stagingDir = join(parentDir, `.evolution-snapshot-stage-${randomBytes(8).toString('hex')}`);
  let published = false;
  try {
    await mkdir(stagingDir, { mode: 0o755, recursive: false });
    for (const sub of ['blobs', join('blobs', 'sha256'), 'receipts', 'scratchpad']) {
      await mkdir(join(stagingDir, sub), { mode: 0o755, recursive: false });
    }
    await writeNewFileNoFollow(join(stagingDir, 'manifest.json'), manifestBytes, 0o644);
    for (const rec of stagedFiles) await writeNewFileNoFollow(join(stagingDir, rec.relPath), rec.bytes, 0o644);
    for (const relPath of scratchpadRelPaths) {
      const hex = relPath.slice('scratchpad/'.length, -'.md'.length);
      const bytes = await readVerifiedCasBlob(campaignRoot, hex, { maxBytes: resolved.maxBlobBytes });
      await writeNewFileNoFollow(join(stagingDir, relPath), bytes, 0o644);
    }
    for (const relPath of blobRelPaths) {
      const bytes = await readVerifiedCasBlob(campaignRoot, relPath.slice('blobs/sha256/'.length), { maxBytes: resolved.maxBlobBytes });
      await writeNewFileNoFollow(join(stagingDir, relPath), bytes, 0o644);
    }
    for (const id of receiptBytes.keys()) {
      await writeNewFileNoFollow(join(stagingDir, 'receipts', `${id}.verdict.json`), receiptBytes.get(id)!, 0o644);
    }
    await publishStagingDirectoryAtomically(stagingDir, outDir, overwrite);
    published = true;
  } finally {
    if (!published) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const result = createNullRecord<Record<string, unknown>>();
  result.outDir = outDir;
  result.manifestDigest = manifestDigest;
  if (parentDigest !== undefined) result.parentDigest = parentDigest;
  result.individualCount = individuals.length;
  result.receiptCount = receiptBytes.size;
  result.blobCount = blobByteLengths.size;
  return result as unknown as WriteCampaignSnapshotResult;
}

/**
 * Verify a `campaign-snapshot.v1` directory offline: `manifest.json`, every member digest and
 * length under `O_NOFOLLOW`, every member's strict schema and cross-references, and every approved
 * verdict receipt's HMAC and hardware provenance gates.
 */
export async function verifyCampaignSnapshot(options: VerifyCampaignSnapshotOptions): Promise<VerifyCampaignSnapshotResult> {
  const verified = await loadAndVerifySnapshot(options);
  const result = createNullRecord<Record<string, unknown>>();
  result.bundleDir = verified.bundleDir;
  result.manifest = verified.manifest;
  result.manifestDigest = verified.manifestDigest;
  result.individualCount = verified.individuals.length;
  result.receiptCount = verified.receiptBytes.size;
  result.blobCount = verified.blobByteLengths.size;
  return result as unknown as VerifyCampaignSnapshotResult;
}

async function loadAndVerifySnapshot(options: VerifyCampaignSnapshotOptions): Promise<VerifiedCampaignSnapshot> {
  const resolved = resolveOptions(options);
  const bundleDir = validateAbsoluteFilesystemPath(options.bundleDir, 'bundleDir');
  await assertNoSymlinkPath(bundleDir, { checkLeaf: true, diagPath: bundleDir });
  await verifyNonSymlinkDirectoryFd(bundleDir);

  const manifestBytes = await readVerifiedRegularFileNoFollow(join(bundleDir, 'manifest.json'), {
    maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
    missingCode: 'ARTIFACT_MISSING',
  });
  const manifestDigest = makeDigest(sha256Hex(manifestBytes));
  const manifestObj = expectObject(
    parseJsonMember(decodeUtf8Strict(manifestBytes, '/manifest.json'), '/manifest.json', MAX_SNAPSHOT_MANIFEST_BYTES),
    MANIFEST_KEYS,
    ['kind', 'version', 'campaignId', 'generations', 'members'],
    '/manifest.json',
  );
  const manifest = parseManifest(manifestObj, '/manifest.json');

  // Verify every member digest and length; keep only the small text members in memory.
  const memberBytes = new Map<string, Buffer>();
  const blobByteLengths = new Map<string, number>();
  for (const member of manifest.members) {
    const absPath = join(bundleDir, member.path);
    await assertNoSymlinkPath(absPath, { checkLeaf: true, diagPath: absPath });
    const isBlob = member.path.startsWith('blobs/sha256/');
    const bytes = await readVerifiedRegularFileNoFollow(absPath, {
      expectedSha256Hex: member.digest.hex,
      expectedByteLength: member.byteLength,
      maxBytes: isBlob ? resolved.maxBlobBytes : MAX_SNAPSHOT_MEMBER_BYTES,
      missingCode: 'ARTIFACT_MISSING',
    });
    if (isBlob) {
      const hexFromPath = member.path.slice('blobs/sha256/'.length);
      if (hexFromPath !== member.digest.hex) {
        throw new EvolutionError('ARTIFACT_INVALID', `blob path "${member.path}" does not match digest ${member.digest.hex}`, member.path);
      }
      blobByteLengths.set(member.digest.hex, member.byteLength);
    } else {
      memberBytes.set(member.path, bytes);
    }
  }

  const member = (relPath: string): Buffer => {
    const bytes = memberBytes.get(relPath);
    if (bytes === undefined) {
      throw new EvolutionError('ARTIFACT_MISSING', `manifest.json does not list ${relPath}`, `/${relPath}`);
    }
    return bytes;
  };

  const campaign = parseCampaign(
    expectObject(
      parseJsonMember(decodeUtf8Strict(member(CAMPAIGN_MEMBER), `/${CAMPAIGN_MEMBER}`), `/${CAMPAIGN_MEMBER}`, MAX_SNAPSHOT_MEMBER_BYTES),
      CAMPAIGN_KEYS,
      [...CAMPAIGN_KEYS],
      `/${CAMPAIGN_MEMBER}`,
    ),
    `/${CAMPAIGN_MEMBER}`,
  );
  if (campaign.campaignId !== manifest.campaignId) {
    throw new EvolutionError('ARTIFACT_INVALID', `campaign.json campaignId "${campaign.campaignId}" does not match manifest "${manifest.campaignId}"`, `/${CAMPAIGN_MEMBER}/campaignId`);
  }

  const assertCampaignId = (actual: string, path: string): void => {
    if (actual !== manifest.campaignId) {
      throw new EvolutionError('ARTIFACT_INVALID', `record campaignId "${actual}" does not match manifest "${manifest.campaignId}"`, path);
    }
  };

  const individuals = parseJsonLines(decodeUtf8Strict(member(INDIVIDUALS_MEMBER), `/${INDIVIDUALS_MEMBER}`), INDIVIDUALS_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseIndividual(expectObject(line, INDIVIDUAL_KEYS, INDIVIDUAL_REQUIRED_KEYS, `/${INDIVIDUALS_MEMBER}/${i}`), `/${INDIVIDUALS_MEMBER}/${i}`));
  const lineageEdges = parseJsonLines(decodeUtf8Strict(member(LINEAGE_MEMBER), `/${LINEAGE_MEMBER}`), LINEAGE_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseLineageEdge(expectObject(line, LINEAGE_KEYS, [...LINEAGE_KEYS], `/${LINEAGE_MEMBER}/${i}`), `/${LINEAGE_MEMBER}/${i}`));
  const islands = parseArrayMember(decodeUtf8Strict(member(ISLANDS_MEMBER), `/${ISLANDS_MEMBER}`), ISLANDS_MEMBER)
    .map((entry, i) => parseIsland(expectObject(entry, ISLAND_KEYS, [...ISLAND_KEYS], `/${ISLANDS_MEMBER}/${i}`), `/${ISLANDS_MEMBER}/${i}`));
  const banditArms = parseArrayMember(decodeUtf8Strict(member(BANDIT_MEMBER), `/${BANDIT_MEMBER}`), BANDIT_MEMBER)
    .map((entry, i) => parseBanditArm(expectObject(entry, BANDIT_KEYS, [...BANDIT_KEYS], `/${BANDIT_MEMBER}/${i}`), `/${BANDIT_MEMBER}/${i}`));
  const teamConfigs = parseJsonLines(decodeUtf8Strict(member(TEAM_CONFIGS_MEMBER), `/${TEAM_CONFIGS_MEMBER}`), TEAM_CONFIGS_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseTeamConfig(expectObject(line, TEAM_CONFIG_KEYS, [...TEAM_CONFIG_KEYS], `/${TEAM_CONFIGS_MEMBER}/${i}`), `/${TEAM_CONFIGS_MEMBER}/${i}`));
  const scratchpads = parseJsonLines(decodeUtf8Strict(member(SCRATCHPAD_INDEX_MEMBER), `/${SCRATCHPAD_INDEX_MEMBER}`), SCRATCHPAD_INDEX_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseScratchpad(expectObject(line, SCRATCHPAD_KEYS, [...SCRATCHPAD_KEYS], `/${SCRATCHPAD_INDEX_MEMBER}/${i}`), `/${SCRATCHPAD_INDEX_MEMBER}/${i}`));

  // Generations in the manifest must describe the individuals actually present.
  let minGeneration = 0;
  let maxGeneration = 0;
  individuals.forEach((ind, index) => {
    if (index === 0) {
      minGeneration = ind.generation;
      maxGeneration = ind.generation;
    } else {
      minGeneration = Math.min(minGeneration, ind.generation);
      maxGeneration = Math.max(maxGeneration, ind.generation);
    }
  });
  if (manifest.generations.min !== minGeneration || manifest.generations.max !== maxGeneration) {
    throw new EvolutionError('ARTIFACT_INVALID', 'manifest.json generations do not match individuals.jsonl', '/manifest.json/generations');
  }

  // Cross-references: unique keys, every campaignId, and every foreign reference resolvable.
  const teamConfigIds = new Set<string>();
  for (const tc of teamConfigs) {
    assertCampaignId(tc.campaignId, `/${TEAM_CONFIGS_MEMBER}`);
    if (teamConfigIds.has(tc.teamConfigId)) invalid(`duplicate teamConfigId "${tc.teamConfigId}"`, `/${TEAM_CONFIGS_MEMBER}`);
    teamConfigIds.add(tc.teamConfigId);
    if (tc.parentTeamConfigId !== null && !teamConfigIds.has(tc.parentTeamConfigId) && !teamConfigs.some(t => t.teamConfigId === tc.parentTeamConfigId)) {
      invalid(`team_config "${tc.teamConfigId}" references unknown parent "${tc.parentTeamConfigId}"`, `/${TEAM_CONFIGS_MEMBER}`);
    }
  }
  const islandIds = new Set<number>();
  for (const island of islands) {
    assertCampaignId(island.campaignId, `/${ISLANDS_MEMBER}`);
    if (islandIds.has(island.islandId)) invalid(`duplicate island ${island.islandId}`, `/${ISLANDS_MEMBER}`);
    islandIds.add(island.islandId);
    if (!teamConfigIds.has(island.activeTeamConfigId)) {
      invalid(`island ${island.islandId} references unknown team_config "${island.activeTeamConfigId}"`, `/${ISLANDS_MEMBER}`);
    }
  }
  const individualIds = new Set<string>();
  for (const ind of individuals) {
    assertCampaignId(ind.campaignId, `/${INDIVIDUALS_MEMBER}`);
    if (individualIds.has(ind.individualId)) invalid(`duplicate individualId "${ind.individualId}"`, `/${INDIVIDUALS_MEMBER}`);
    individualIds.add(ind.individualId);
    if (!teamConfigIds.has(ind.teamConfigId)) {
      invalid(`individual "${ind.individualId}" references unknown team_config "${ind.teamConfigId}"`, `/${INDIVIDUALS_MEMBER}`);
    }
    if (!islandIds.has(ind.islandId)) {
      invalid(`individual "${ind.individualId}" references unknown island ${ind.islandId}`, `/${INDIVIDUALS_MEMBER}`);
    }
    if (ind.codeSliceCasDigest !== null && !blobByteLengths.has(ind.codeSliceCasDigest.hex)) {
      invalid(`individual "${ind.individualId}" code slice ${ind.codeSliceCasDigest.hex} is missing from blobs`, `/${INDIVIDUALS_MEMBER}`);
    }
    for (const art of ind.outputArtifacts) {
      const present = blobByteLengths.get(art.digest.hex);
      if (present !== undefined && present !== art.byteLength) {
        invalid(`individual "${ind.individualId}" outputArtifact "${art.name}" byteLength does not match blob`, `/${INDIVIDUALS_MEMBER}`);
      }
    }
  }
  const lineageKeys = new Set<string>();
  for (const edge of lineageEdges) {
    assertCampaignId(edge.campaignId, `/${LINEAGE_MEMBER}`);
    const key = `${edge.childIndividualId}|${edge.parentIndividualId}|${edge.role}`;
    if (lineageKeys.has(key)) invalid(`duplicate lineage edge "${key}"`, `/${LINEAGE_MEMBER}`);
    lineageKeys.add(key);
    for (const id of [edge.childIndividualId, edge.parentIndividualId]) {
      if (!individualIds.has(id)) invalid(`lineage edge references unknown individual "${id}"`, `/${LINEAGE_MEMBER}`);
    }
  }
  const banditKeys = new Set<string>();
  for (const arm of banditArms) {
    assertCampaignId(arm.campaignId, `/${BANDIT_MEMBER}`);
    if (banditKeys.has(arm.modelId)) invalid(`duplicate bandit arm "${arm.modelId}"`, `/${BANDIT_MEMBER}`);
    banditKeys.add(arm.modelId);
  }
  for (const tc of teamConfigs) {
    if (tc.patchCasDigest !== null && !blobByteLengths.has(tc.patchCasDigest.hex)) {
      invalid(`team_config "${tc.teamConfigId}" patch ${tc.patchCasDigest.hex} is missing from blobs`, `/${TEAM_CONFIGS_MEMBER}`);
    }
  }
  const scratchpadBytes = new Map<string, Buffer>();
  const snapshotIds = new Set<string>();
  for (const snap of scratchpads) {
    assertCampaignId(snap.campaignId, `/${SCRATCHPAD_INDEX_MEMBER}`);
    if (snapshotIds.has(snap.snapshotId)) invalid(`duplicate snapshotId "${snap.snapshotId}"`, `/${SCRATCHPAD_INDEX_MEMBER}`);
    snapshotIds.add(snap.snapshotId);
    const relPath = scratchpadPath(snap.casDigest.hex);
    const bytes = memberBytes.get(relPath);
    if (bytes === undefined) invalid(`scratchpad "${snap.snapshotId}" content ${relPath} is missing`, `/${SCRATCHPAD_INDEX_MEMBER}`);
    if (bytes.byteLength !== snap.byteLength || sha256Hex(bytes) !== snap.casDigest.hex) {
      invalid(`scratchpad "${snap.snapshotId}" content does not match its CAS digest`, `/${SCRATCHPAD_INDEX_MEMBER}`);
    }
    scratchpadBytes.set(snap.casDigest.hex, bytes);
  }

  // Receipts: every approved receipt is verified fail-closed exactly as bundle export verifies it.
  const receiptBytes = new Map<string, Buffer>();
  for (const ind of individuals) {
    if (ind.receipt === null) continue;
    const relPath = `receipts/${ind.individualId}.verdict.json`;
    const bytes = memberBytes.get(relPath);
    if (bytes === undefined) invalid(`individual "${ind.individualId}" has a receipt digest but no receipt member`, `/${relPath}`);
    const listed = manifest.members.find(m => m.path === relPath)!;
    if (listed.digest.hex !== ind.receipt.hex) {
      invalid(`receipt member "${relPath}" digest does not match individual "${ind.individualId}"`, `/${relPath}`);
    }
    if (resolved.receiptSigningSecret === undefined) {
      throw new EvolutionError(
        'EXPORT_UNVERIFIED_FORBIDDEN',
        `receiptSigningSecret is required to verify the approved verdict receipt of ${ind.individualId}`,
        '/receiptSigningSecret',
      );
    }
    const parsed = await parseAndVerifyReceiptBytes(bytes, {
      individualId: ind.individualId,
      expectedLockHash: campaign.lockHash,
      expectedTargetCellId: campaign.manifest.spec.targetCellId,
      allowSyntheticProbe: resolved.allowSyntheticProbe,
      allowHostAttested: resolved.allowHostAttested,
      receiptSigningSecret: resolved.receiptSigningSecret,
      scrubber: resolved.scrubber,
      maxBlobBytes: resolved.maxBlobBytes,
    });
    if (parsed.rawDigest.hex !== ind.receipt.hex) {
      invalid(`receipt "${relPath}" does not match the receipt digest of individual "${ind.individualId}"`, `/${relPath}`);
    }
    if (parsed.receipt.runId.startsWith('ind-') && parsed.receipt.runId !== ind.individualId) {
      throw new EvolutionError(
        'EXPORT_UNVERIFIED_FORBIDDEN',
        `receipt runId "${parsed.receipt.runId}" does not match individual "${ind.individualId}"`,
        `/${relPath}/runId`,
      );
    }
    if (ind.hardwareProvenance !== undefined && canonicalizeJson(ind.hardwareProvenance) !== canonicalizeJson(parsed.provenance)) {
      invalid(`individual "${ind.individualId}" hardwareProvenance diverges from its signed verdict receipt`, `/${INDIVIDUALS_MEMBER}`);
    }
    assertIndividualArtifactsBoundToReceipt(ind, parsed.outputArtifacts);
    for (const art of parsed.outputArtifacts) {
      if (!blobByteLengths.has(art.digest.hex)) {
        invalid(`receipt "${ind.individualId}" references blob ${art.digest.hex} missing from snapshot members`, `/${relPath}/outputArtifacts`);
      }
    }
    receiptBytes.set(ind.individualId, bytes);
  }

  const result = createNullRecord<Record<string, unknown>>();
  result.bundleDir = bundleDir;
  result.manifest = manifest;
  result.manifestDigest = manifestDigest;
  result.campaign = campaign;
  result.individuals = individuals;
  result.lineageEdges = lineageEdges;
  result.islands = islands;
  result.modelBanditArms = banditArms;
  result.teamConfigs = teamConfigs;
  result.scratchpadSnapshots = scratchpads;
  result.scratchpadBytes = scratchpadBytes;
  result.receiptBytes = receiptBytes;
  result.blobByteLengths = blobByteLengths;
  return result as unknown as VerifiedCampaignSnapshot;
}

async function removeImportedState(stateDir: string, createdStateDir: boolean): Promise<void> {
  if (createdStateDir) {
    await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  for (const name of [CAMPAIGN_SQLITE_FILENAME, `${CAMPAIGN_SQLITE_FILENAME}-journal`]) {
    await rm(join(stateDir, name), { force: true }).catch(() => undefined);
  }
  await rm(join(stateDir, 'cas'), { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Import a `campaign-snapshot.v1` into a fresh `campaign.sqlite` under `stateDir` with a fresh
 * authority: a new `campaign_meta` (lease, fence epoch, clock basis), search state copied verbatim,
 * CAS content restored, and the snapshot digest recorded in `snapshot_provenance`. The state
 * directory must be empty or absent; nothing is written before the whole snapshot verifies.
 */
export async function importCampaignSnapshot(options: ImportCampaignSnapshotOptions): Promise<ImportCampaignSnapshotResult> {
  const resolved = resolveOptions(options);
  const stateDir = validateAbsoluteFilesystemPath(options.stateDir, 'stateDir');
  await assertNoSymlinkPath(stateDir, { checkLeaf: true, diagPath: stateDir });
  const existing = await lstat(stateDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at stateDir: ${stateDir}`, stateDir);
    }
    throw err;
  });
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `stateDir cannot be a symlink: ${stateDir}`, stateDir);
    }
    if (!existing.isDirectory()) {
      throw new EvolutionError('EVOLUTION_STORE_ERROR', `stateDir exists and is not a directory: ${stateDir}`, stateDir);
    }
    const entries = await readdir(stateDir);
    if (entries.length > 0) {
      throw new EvolutionError(
        'EVOLUTION_CONFLICT',
        `stateDir already holds state (${entries.length} entries); import requires an empty directory`,
        '/stateDir',
      );
    }
  }

  const verified = await loadAndVerifySnapshot(options);
  const createdStateDir = existing === null;
  await ensureDirectoryChainNoSymlink(dirname(stateDir), 0o755);

  const store = await EvolutionCampaignStore.open({
    campaignRoot: stateDir,
    clock: options.clock ?? DEFAULT_CAMPAIGN_CLOCK,
    createIfMissing: true,
  });
  try {
    const lease = await store.acquireLease(`import-${randomBytes(6).toString('hex')}`);

    for (const hex of [...verified.blobByteLengths.keys()].sort(compareUtf16)) {
      const bytes = await readVerifiedRegularFileNoFollow(join(verified.bundleDir, 'blobs', 'sha256', hex), {
        expectedSha256Hex: hex,
        expectedByteLength: verified.blobByteLengths.get(hex)!,
        maxBytes: resolved.maxBlobBytes,
        missingCode: 'ARTIFACT_MISSING',
      });
      await store.writeCasBlob(bytes);
    }
    for (const id of [...verified.receiptBytes.keys()].sort(compareUtf16)) {
      await store.writeCasBlob(verified.receiptBytes.get(id)!);
    }
    for (const hex of [...verified.scratchpadBytes.keys()].sort(compareUtf16)) {
      await store.writeCasBlob(verified.scratchpadBytes.get(hex)!);
    }

    await store.importCampaignState(lease, {
      campaign: verified.campaign,
      islands: verified.islands,
      teamConfigs: verified.teamConfigs,
      individuals: verified.individuals.map(ind => ({
        individualId: ind.individualId,
        campaignId: ind.campaignId,
        islandId: ind.islandId,
        generation: ind.generation,
        bucketId: ind.bucketId,
        teamConfigId: ind.teamConfigId,
        modelId: ind.modelId,
        trackId: ind.trackId,
        mutationKind: ind.mutationKind,
        status: ind.status,
        failureReason: ind.failureReason,
        nicheKey: ind.nicheKey,
        paretoRank: ind.paretoRank,
        crowdingDistance: ind.crowdingIsBoundary ? Number.POSITIVE_INFINITY : ind.crowdingDistance,
        scalarFitness: ind.scalarFitness,
        offspringCount: ind.offspringCount,
        codeSliceCasDigest: ind.codeSliceCasDigest,
        evidenceDigest: ind.evidenceDigest,
        verdictReceiptCasDigest: ind.receipt,
        outputArtifacts: ind.outputArtifacts,
        metrics: ind.metrics,
        ...(ind.bucketMetrics !== undefined ? { bucketMetrics: ind.bucketMetrics } : {}),
        ...(ind.hardwareDiagnostics !== undefined ? { hardwareDiagnostics: ind.hardwareDiagnostics } : {}),
        ...(ind.hardwareProvenance !== undefined ? { hardwareProvenance: ind.hardwareProvenance } : {}),
        ...(ind.findings !== undefined ? { findings: ind.findings } : {}),
      })),
      lineageEdges: verified.lineageEdges,
      modelBanditArms: verified.modelBanditArms,
      scratchpadSnapshots: verified.scratchpadSnapshots,
      snapshotDigest: verified.manifestDigest,
    });
    await store.releaseLease(lease);
  } catch (err: unknown) {
    await store.close().catch(() => undefined);
    await removeImportedState(stateDir, createdStateDir);
    throw err;
  }
  await store.close();

  const result = createNullRecord<Record<string, unknown>>();
  result.stateDir = stateDir;
  result.dbPath = join(stateDir, CAMPAIGN_SQLITE_FILENAME);
  result.campaignId = verified.campaign.campaignId;
  result.snapshotDigest = verified.manifestDigest;
  result.individualCount = verified.individuals.length;
  result.receiptCount = verified.receiptBytes.size;
  result.blobCount = verified.blobByteLengths.size;
  return result as unknown as ImportCampaignSnapshotResult;
}
