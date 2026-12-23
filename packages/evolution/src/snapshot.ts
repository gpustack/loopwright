import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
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
import { MAX_RECEIPT_FILE_BYTES } from '@loopwright/controller';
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
  assertNoSymlinkPath,
  assertWritableOutputDir,
  compareUtf16,
  createNullRecord,
  decodeUtf8Strict,
  ensureDirectoryChainNoSymlink,
  expectRecord,
  isTextualArtifact,
  makeDigest,
  parseDigestValue,
  publishStagingDirectoryAtomically,
  readVerifiedCasBlob,
  readVerifiedRegularFileNoFollow,
  sha256Hex,
  sortTeamConfigsTopologically,
  validateAbsoluteFilesystemPath,
  verifyIndividualReceiptBytes,
  verifyNonSymlinkDirectoryFd,
  writeNewFileNoFollow,
  type ReceiptSignatureVerifier,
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
  type ParseNullProtoJsonOptions,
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
  type LineageRole,
  type ModelBanditArmRecord,
  type ScratchpadSnapshotRecord,
  type TeamConfigRecord,
  type TeamConfigStatus,
  type TeamPatchDiagnosis,
} from './types.js';

export const CAMPAIGN_SNAPSHOT_KIND = 'CampaignSnapshot' as const;
export const CAMPAIGN_SNAPSHOT_VERSION = 1 as const;
export const CAMPAIGN_SNAPSHOT_NDJSON_MEDIA_TYPE = 'application/x-ndjson' as const;
export const CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE = 'application/json' as const;
export const CAMPAIGN_SNAPSHOT_SCRATCHPAD_MEDIA_TYPE = 'text/markdown' as const;

const MAX_SNAPSHOT_MANIFEST_BYTES = 1_048_576;
const MAX_SNAPSHOT_MEMBERS = 16_384;
const MAX_SNAPSHOT_MANIFEST_NODES = 131_072;
const MAX_SNAPSHOT_MEMBER_BYTES = 16_777_216; // 16 MiB per JSON / JSONL member
const MODEL_LABEL_RE = /^[\x21-\x7E]{1,128}$/;

const SNAPSHOT_MANIFEST_PARSE_OPTIONS: ParseNullProtoJsonOptions = Object.freeze({
  maxCollection: MAX_SNAPSHOT_MEMBERS,
  maxNodes: MAX_SNAPSHOT_MANIFEST_NODES,
});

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
  readonly verifyReceiptSignature?: ReceiptSignatureVerifier;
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

interface ResolvedSnapshotOptions {
  readonly scrubber: SecretScrubber;
  readonly allowSyntheticProbe: boolean;
  readonly allowHostAttested: boolean;
  readonly maxBlobBytes: number;
  readonly receiptSigningSecret: string | undefined;
  readonly verifyReceiptSignature: ReceiptSignatureVerifier | undefined;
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

function expectModelLabel(value: NullProtoJson | undefined, path: string): string {
  const s = expectString(value, 1, 128, path);
  if (FORBIDDEN_PROTOTYPE_KEYS.has(s) || !MODEL_LABEL_RE.test(s)) {
    invalid(`invalid modelId "${s}"`, path);
  }
  return s;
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

function expectSignedFinite(value: NullProtoJson | undefined, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
    invalid('expected finite non-negative-zero number', path);
  }
  return value;
}

function expectNullableSignedFinite(value: NullProtoJson | undefined, path: string): number | null {
  return value === null || value === undefined ? null : expectSignedFinite(value, path);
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

function parseJsonMember(
  text: string,
  diagPath: string,
  maxBytes: number,
  parseOptions?: ParseNullProtoJsonOptions,
): NullProtoJson {
  try {
    return parseNullProtoJson(text, maxBytes, diagPath, parseOptions);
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
  const genObj = expectRecord(obj['generations'], GENERATIONS_KEYS, ['min', 'max'], 'ARTIFACT_INVALID', `${path}/generations`);
  const min = expectInteger(genObj['min'], 0, Number.MAX_SAFE_INTEGER, `${path}/generations/min`);
  const max = expectInteger(genObj['max'], min, Number.MAX_SAFE_INTEGER, `${path}/generations/max`);
  let parentDigest: Digest | undefined;
  if (obj['parentDigest'] !== undefined) {
    parentDigest = expectDigest(obj['parentDigest'], `${path}/parentDigest`);
  }
  if (!Array.isArray(obj['members']) || obj['members'].length === 0) {
    invalid('members must be a non-empty array', `${path}/members`);
  }
  if (obj['members'].length > MAX_SNAPSHOT_MEMBERS) {
    invalid(`members exceeds maximum count ${MAX_SNAPSHOT_MEMBERS}`, `${path}/members`);
  }
  const seenPaths = new Set<string>();
  const members: BundleMemberDigest[] = [];
  for (let i = 0; i < obj['members'].length; i++) {
    const mPath = `${path}/members/${i}`;
    const mObj = expectRecord(obj['members'][i], MEMBER_KEYS, ['path', 'digest', 'byteLength'], 'ARTIFACT_INVALID', mPath);
    const relPath = expectString(mObj['path'], 1, 512, `${mPath}/path`);
    if (!validateRelativePath(relPath).ok || !isAllowedMemberPath(relPath)) {
      invalid(`invalid snapshot member path "${relPath}"`, `${mPath}/path`);
    }
    if (seenPaths.has(relPath)) invalid(`duplicate member path "${relPath}"`, `${mPath}/path`);
    seenPaths.add(relPath);
    let mediaType: string | undefined;
    if (mObj['mediaType'] !== undefined) {
      const mt = expectString(mObj['mediaType'], 1, 128, `${mPath}/mediaType`);
      if (!PRINTABLE_ASCII_RE.test(mt)) {
        invalid('mediaType must be printable ASCII', `${mPath}/mediaType`);
      }
      mediaType = mt;
    }
    members.push({
      path: relPath,
      digest: expectDigest(mObj['digest'], `${mPath}/digest`),
      byteLength: expectInteger(mObj['byteLength'], 0, Number.MAX_SAFE_INTEGER, `${mPath}/byteLength`),
      ...(mediaType === undefined ? {} : { mediaType }),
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
  return out;
}

function isAllowedMemberPath(relPath: string): boolean {
  if (REQUIRED_MEMBERS.includes(relPath)) return true;
  if (/^blobs\/sha256\/([0-9a-f]{64})$/.test(relPath)) return true;
  if (/^scratchpad\/([0-9a-f]{64})\.md$/.test(relPath)) return true;
  const receipt = /^receipts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.verdict\.json$/.exec(relPath);
  return receipt !== null && receipt[1] !== '.' && receipt[1] !== '..';
}

function scratchpadPath(hex: string): string {
  return `scratchpad/${hex}.md`;
}

function parseCampaign(
  obj: Record<string, NullProtoJson>,
  path: string,
  scrubber: SecretScrubber,
): SnapshotCampaignRecordV1 {
  const campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  const manifestValue = obj['manifest'];
  if (manifestValue === null || typeof manifestValue !== 'object' || Array.isArray(manifestValue)) {
    invalid('campaign manifest must be an object', `${path}/manifest`);
  }
  let manifest: EvolutionCampaignManifest;
  try {
    manifest = parseEvolutionCampaignDocument(manifestValue, { scrubber });
  } catch (err: unknown) {
    if (err instanceof EvolutionError && err.code === 'SECRET_LEAK_DETECTED') throw err;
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
  return out;
}

function parseIndividual(
  obj: Record<string, NullProtoJson>,
  path: string,
  scrubber: SecretScrubber,
): SnapshotIndividualRecordV1 {
  const out = createNullRecord<{
    individualId: string;
    campaignId: string;
    islandId: number;
    generation: number;
    bucketId: string | null;
    teamConfigId: string;
    modelId: string;
    trackId: string | null;
    mutationKind: IndividualMutationKind;
    status: IndividualStatus;
    failureReason: string | null;
    nicheKey: string | null;
    paretoRank: number | null;
    crowdingDistance: number | null;
    crowdingIsBoundary: boolean;
    scalarFitness: number | null;
    offspringCount: number;
    codeSliceCasDigest: Digest | null;
    evidenceDigest: Digest | null;
    receipt: Digest | null;
    outputArtifacts: readonly ArtifactRef[];
    metrics: Readonly<Record<string, number>>;
    bucketMetrics?: readonly BucketMetricEntry[];
    hardwareDiagnostics?: HardwareDiagnostics;
    hardwareProvenance?: HardwareProvenance;
    findings?: readonly StructuredFinding[];
  }>();
  out.individualId = expectSafeId(obj['individualId'], `${path}/individualId`);
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.islandId = expectInteger(obj['islandId'], 0, 15, `${path}/islandId`);
  out.generation = expectInteger(obj['generation'], 0, Number.MAX_SAFE_INTEGER, `${path}/generation`);
  out.bucketId = expectNullableString(obj['bucketId'], 1, 128, `${path}/bucketId`);
  out.teamConfigId = expectSafeId(obj['teamConfigId'], `${path}/teamConfigId`);
  out.modelId = expectModelLabel(obj['modelId'], `${path}/modelId`);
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
  out.scalarFitness = expectNullableSignedFinite(obj['scalarFitness'], `${path}/scalarFitness`);
  out.offspringCount = expectInteger(obj['offspringCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/offspringCount`);
  out.codeSliceCasDigest = expectNullableDigest(obj['codeSliceCasDigest'], `${path}/codeSliceCasDigest`);
  out.evidenceDigest = expectNullableDigest(obj['evidenceDigest'], `${path}/evidenceDigest`);
  out.receipt = expectNullableDigest(obj['receipt'], `${path}/receipt`);
  try {
    out.outputArtifacts = parseArtifactRefsJson(obj['outputArtifacts'], `${path}/outputArtifacts`);
    out.metrics = parseMetricsRecordJson(obj['metrics'], `${path}/metrics`);
    if (obj['bucketMetrics'] !== undefined && obj['bucketMetrics'] !== null) {
      out.bucketMetrics = parseBucketMetricsJson(obj['bucketMetrics'], scrubber);
    }
    if (obj['hardwareDiagnostics'] !== undefined && obj['hardwareDiagnostics'] !== null) {
      out.hardwareDiagnostics = parseHardwareDiagnosticsJson(obj['hardwareDiagnostics'], scrubber);
    }
    if (obj['hardwareProvenance'] !== undefined && obj['hardwareProvenance'] !== null) {
      out.hardwareProvenance = parseHardwareProvenanceJson(obj['hardwareProvenance'], `${path}/hardwareProvenance`);
    }
    if (obj['findings'] !== undefined && obj['findings'] !== null) {
      out.findings = parseStructuredFindingsJson(obj['findings'], `${path}/findings`);
    }
  } catch (err: unknown) {
    if (err instanceof EvolutionError && err.code === 'SECRET_LEAK_DETECTED') throw err;
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `invalid individual record: ${err instanceof Error ? err.message : String(err)}`,
      path,
    );
  }
  return out;
}

function parseIsland(obj: Record<string, NullProtoJson>, path: string): IslandRecord {
  const out = createNullRecord<{
    campaignId: string;
    islandId: number;
    activeTeamConfigId: string;
    currentGeneration: number;
    consecutiveNoGainGenerations: number;
    consecutivePathologyRuns: number;
    lastHypervolume: number;
    bestRooflineHeadroom: number | null;
  }>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.islandId = expectInteger(obj['islandId'], 0, 15, `${path}/islandId`);
  out.activeTeamConfigId = expectSafeId(obj['activeTeamConfigId'], `${path}/activeTeamConfigId`);
  out.currentGeneration = expectInteger(obj['currentGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/currentGeneration`);
  out.consecutiveNoGainGenerations = expectInteger(obj['consecutiveNoGainGenerations'], 0, Number.MAX_SAFE_INTEGER, `${path}/consecutiveNoGainGenerations`);
  out.consecutivePathologyRuns = expectInteger(obj['consecutivePathologyRuns'], 0, Number.MAX_SAFE_INTEGER, `${path}/consecutivePathologyRuns`);
  out.lastHypervolume = expectFinite(obj['lastHypervolume'], `${path}/lastHypervolume`);
  out.bestRooflineHeadroom = expectNullableFinite(obj['bestRooflineHeadroom'], `${path}/bestRooflineHeadroom`);
  return out;
}

function parseTeamDiagnosis(value: NullProtoJson | undefined, path: string): TeamPatchDiagnosis | null {
  if (value === null || value === undefined) return null;
  const obj = expectRecord(value, DIAGNOSIS_KEYS, ['summary', 'plateauCategory', 'rationale'], 'ARTIFACT_INVALID', path);
  try {
    return parseTeamDiagnosisValue(obj, path);
  } catch (err: unknown) {
    throw new EvolutionError('ARTIFACT_INVALID', `invalid diagnosis: ${err instanceof Error ? err.message : String(err)}`, path);
  }
}

function parseTeamConfig(obj: Record<string, NullProtoJson>, path: string): TeamConfigRecord {
  const out = createNullRecord<{
    teamConfigId: string;
    campaignId: string;
    islandId: number;
    parentTeamConfigId: string | null;
    createdGeneration: number;
    status: TeamConfigStatus;
    trialBudgetGenerations: number;
    trialUsedGenerations: number;
    diagnosis: TeamPatchDiagnosis | null;
    patchCasDigest: Digest | null;
    paretoAdvances: number;
    nicheDiscoveries: number;
  }>();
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
  return out;
}

function parseLineageEdge(obj: Record<string, NullProtoJson>, path: string): LineageEdgeRecord {
  const out = createNullRecord<{
    campaignId: string;
    childIndividualId: string;
    parentIndividualId: string;
    role: LineageRole;
    sourceIslandId: number;
    createdGeneration: number;
  }>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.childIndividualId = expectSafeId(obj['childIndividualId'], `${path}/childIndividualId`);
  out.parentIndividualId = expectSafeId(obj['parentIndividualId'], `${path}/parentIndividualId`);
  if (out.childIndividualId === out.parentIndividualId) invalid('lineage edge cannot link an individual to itself', path);
  out.role = expectEnum(obj['role'], LINEAGE_ROLES, `${path}/role`);
  out.sourceIslandId = expectInteger(obj['sourceIslandId'], 0, 15, `${path}/sourceIslandId`);
  out.createdGeneration = expectInteger(obj['createdGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/createdGeneration`);
  return out;
}

function parseBanditArm(obj: Record<string, NullProtoJson>, path: string): ModelBanditArmRecord {
  const out = createNullRecord<{
    campaignId: string;
    modelId: string;
    pullCount: number;
    totalReward: number;
    meanReward: number;
    lastPulledGeneration: number | null;
  }>();
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.modelId = expectModelLabel(obj['modelId'], `${path}/modelId`);
  out.pullCount = expectInteger(obj['pullCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/pullCount`);
  out.totalReward = expectFinite(obj['totalReward'], `${path}/totalReward`);
  out.meanReward = expectFinite(obj['meanReward'], `${path}/meanReward`);
  out.lastPulledGeneration = expectNullableInteger(obj['lastPulledGeneration'], 0, Number.MAX_SAFE_INTEGER, `${path}/lastPulledGeneration`);
  return out;
}

function parseScratchpad(obj: Record<string, NullProtoJson>, path: string): SnapshotScratchpadRecordV1 {
  const out = createNullRecord<{
    snapshotId: string;
    campaignId: string;
    generation: number;
    casDigest: Digest;
    byteLength: number;
    topGainsCount: number;
    failurePatternsCount: number;
  }>();
  out.snapshotId = expectSafeId(obj['snapshotId'], `${path}/snapshotId`);
  out.campaignId = expectSafeId(obj['campaignId'], `${path}/campaignId`);
  out.generation = expectInteger(obj['generation'], 0, Number.MAX_SAFE_INTEGER, `${path}/generation`);
  out.casDigest = expectDigest(obj['casDigest'], `${path}/casDigest`);
  out.byteLength = expectInteger(obj['byteLength'], 0, SCRATCHPAD_MAX_BYTES, `${path}/byteLength`);
  out.topGainsCount = expectInteger(obj['topGainsCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/topGainsCount`);
  out.failurePatternsCount = expectInteger(obj['failurePatternsCount'], 0, Number.MAX_SAFE_INTEGER, `${path}/failurePatternsCount`);
  return out;
}

// ---------------------------------------------------------------------------
// Serialization & shared helpers (deterministic canonical JSON; no timestamps)
// ---------------------------------------------------------------------------

function serializeJsonl(records: readonly object[]): string {
  return records.length === 0 ? '' : `${records.map(r => canonicalizeJson(r)).join('\n')}\n`;
}

function computeGenerationRange(
  individuals: readonly Pick<IndividualRecord, 'generation'>[],
): { readonly min: number; readonly max: number } {
  if (individuals.length === 0) return Object.freeze({ min: 0, max: 0 });
  let min = individuals[0]!.generation;
  let max = min;
  for (let i = 1; i < individuals.length; i++) {
    const gen = individuals[i]!.generation;
    if (gen < min) min = gen;
    if (gen > max) max = gen;
  }
  return Object.freeze({ min, max });
}

function toCampaignV1(campaign: CampaignRecord): SnapshotCampaignRecordV1 {
  return {
    campaignId: campaign.campaignId,
    name: campaign.name,
    status: campaign.status,
    stagePhase: campaign.stagePhase,
    activeBucketId: campaign.activeBucketId,
    manifest: campaign.manifest,
    manifestDigest: campaign.manifestDigest,
    baseRevision: campaign.baseRevision,
    lockHash: campaign.lockHash,
    driverConstraint: campaign.driverConstraint,
    currentGeneration: campaign.currentGeneration,
    evaluationsUsed: campaign.evaluationsUsed,
    preemptionsCount: campaign.preemptionsCount,
  };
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
    ...(receipt !== null && ind.hardwareProvenance !== undefined ? { hardwareProvenance: ind.hardwareProvenance } : {}),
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
function peekReceiptStatus(rawBytes: Uint8Array, individualId: string, scrubber: SecretScrubber): string {
  const diagPath = `/receipts/${individualId}`;
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_RECEIPT_FILE_BYTES) {
    throw new EvolutionError('ARTIFACT_INVALID', `receipt exceeds bounds for ${individualId}`, diagPath);
  }
  const text = decodeUtf8Strict(rawBytes, diagPath);
  assertCleanSecretText(text, scrubber, diagPath);
  let parsed: NullProtoJson;
  try {
    parsed = parseNullProtoJson(text, MAX_RECEIPT_FILE_BYTES, diagPath);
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

function resolveOptions(options: CampaignSnapshotCommonOptions): ResolvedSnapshotOptions {
  if (!options || typeof options !== 'object') {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'campaign snapshot options must be an object');
  }
  const maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
  if (!Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 1) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'maxBlobBytes must be a positive integer', '/maxBlobBytes');
  }
  if (options.verifyReceiptSignature !== undefined && typeof options.verifyReceiptSignature !== 'function') {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', 'verifyReceiptSignature must be a function', '/verifyReceiptSignature');
  }
  return {
    scrubber: options.scrubber ?? DEFAULT_SECRET_SCRUBBER,
    allowSyntheticProbe: options.allowSyntheticProbe === true,
    allowHostAttested: options.allowHostAttested === true,
    maxBlobBytes,
    receiptSigningSecret: typeof options.receiptSigningSecret === 'string' && options.receiptSigningSecret.length > 0
      ? options.receiptSigningSecret
      : undefined,
    verifyReceiptSignature: options.verifyReceiptSignature,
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

  const outDir = await assertWritableOutputDir(options.outDir, 'outDir', overwrite);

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

  // Receipts: only approved verdicts on passed individuals travel; all others export as receipt: null.
  const receiptBytes = new Map<string, Buffer>();
  const blobByteLengths = new Map<string, number>();
  const textCheckedBlobs = new Set<string>();
  const scratchpadByteLengths = new Map<string, number>();

  const scanTextBlob = (bytes: Buffer, diagPath: string): void => {
    assertCleanSecretText(decodeUtf8Strict(bytes, diagPath), resolved.scrubber, diagPath);
  };

  const requireBlob = async (digest: Digest, textual: boolean, expectedByteLength?: number): Promise<void> => {
    const diagPath = `/blobs/sha256/${digest.hex}`;
    const existing = blobByteLengths.get(digest.hex);
    if (existing !== undefined) {
      if (expectedByteLength !== undefined && existing !== expectedByteLength) {
        throw new EvolutionError('ARTIFACT_INVALID', `conflicting byteLength for CAS blob ${digest.hex}`, diagPath);
      }
      if (!textual || textCheckedBlobs.has(digest.hex)) return;
    }
    const bytes = await readVerifiedCasBlob(campaignRoot, digest.hex, {
      ...(expectedByteLength !== undefined ? { expectedByteLength } : {}),
      maxBytes: resolved.maxBlobBytes,
    });
    if (textual) {
      scanTextBlob(bytes, diagPath);
      textCheckedBlobs.add(digest.hex);
    }
    blobByteLengths.set(digest.hex, bytes.byteLength);
  };

  const includeBlobIfExists = async (digest: Digest, textual: boolean, expectedByteLength: number): Promise<void> => {
    const diagPath = `/blobs/sha256/${digest.hex}`;
    const existing = blobByteLengths.get(digest.hex);
    if (existing !== undefined) {
      if (existing !== expectedByteLength) {
        throw new EvolutionError('ARTIFACT_INVALID', `conflicting byteLength for CAS blob ${digest.hex}`, diagPath);
      }
      if (!textual || textCheckedBlobs.has(digest.hex)) return;
    }
    let bytes: Buffer;
    try {
      bytes = await readVerifiedCasBlob(campaignRoot, digest.hex, {
        expectedByteLength,
        maxBytes: resolved.maxBlobBytes,
      });
    } catch (err: unknown) {
      if (err instanceof EvolutionError && err.code === 'ARTIFACT_MISSING') return;
      throw err;
    }
    if (textual) {
      scanTextBlob(bytes, diagPath);
      textCheckedBlobs.add(digest.hex);
    }
    blobByteLengths.set(digest.hex, bytes.byteLength);
  };

  const individualDocs: SnapshotIndividualRecordV1[] = [];
  for (const ind of individuals) {
    const { codeSliceCasDigest, verdictReceiptCasDigest } = ind;
    if (codeSliceCasDigest !== null) await requireBlob(codeSliceCasDigest, true);
    let receipt: Digest | null = null;
    if (ind.status === 'passed' && verdictReceiptCasDigest !== null) {
      if (!SAFE_FILENAME_ID_RE.test(ind.individualId) || ind.individualId === '.' || ind.individualId === '..') {
        throw new EvolutionError('ARTIFACT_INVALID', `unsafe individualId for receipt filename: "${ind.individualId}"`);
      }
      const rawBytes = await readVerifiedCasBlob(campaignRoot, verdictReceiptCasDigest.hex, {
        maxBytes: MAX_RECEIPT_FILE_BYTES,
      });
      if (peekReceiptStatus(rawBytes, ind.individualId, resolved.scrubber) === 'approved') {
        if (resolved.receiptSigningSecret === undefined && resolved.verifyReceiptSignature === undefined) {
          throw new EvolutionError(
            'EXPORT_UNVERIFIED_FORBIDDEN',
            `receiptSigningSecret or verifyReceiptSignature is required to verify the approved verdict receipt of ${ind.individualId}`,
            '/receiptSigningSecret',
          );
        }
        const parsed = await verifyIndividualReceiptBytes(rawBytes, ind, {
          ...(campaign.manifest.spec.targetCellId !== undefined
            ? { expectedTargetCellId: campaign.manifest.spec.targetCellId }
            : {}),
          allowSyntheticProbe: resolved.allowSyntheticProbe,
          allowHostAttested: resolved.allowHostAttested,
          ...(resolved.receiptSigningSecret !== undefined ? { receiptSigningSecret: resolved.receiptSigningSecret } : {}),
          ...(resolved.verifyReceiptSignature !== undefined ? { verifyReceiptSignature: resolved.verifyReceiptSignature } : {}),
          scrubber: resolved.scrubber,
          maxBlobBytes: resolved.maxBlobBytes,
          bindReceiptFields: true,
        });
        for (const art of parsed.outputArtifacts) {
          await requireBlob(art.digest, isTextualArtifact(art.name, art.mediaType), art.byteLength);
        }
        receiptBytes.set(ind.individualId, rawBytes);
        receipt = makeDigest(verdictReceiptCasDigest.hex);
      }
    }
    if (receipt === null) {
      // Without a signed claim, artifact blobs travel only when the store still holds them.
      for (const art of ind.outputArtifacts) {
        await includeBlobIfExists(art.digest, isTextualArtifact(art.name, art.mediaType), art.byteLength);
      }
    }
    individualDocs.push(toIndividualV1(ind, receipt));
  }

  for (const tc of teamConfigs) {
    if (tc.patchCasDigest !== null) await requireBlob(tc.patchCasDigest, true);
  }

  for (const snap of scratchpads) {
    const relPath = scratchpadPath(snap.casDigest.hex);
    const existingLen = scratchpadByteLengths.get(snap.casDigest.hex);
    if (existingLen !== undefined) {
      if (existingLen !== snap.byteLength) {
        throw new EvolutionError('ARTIFACT_INVALID', `conflicting byteLength for scratchpad ${snap.casDigest.hex}`, `/${relPath}`);
      }
      continue;
    }
    const bytes = await readVerifiedCasBlob(campaignRoot, snap.casDigest.hex, {
      expectedByteLength: snap.byteLength,
      maxBytes: SCRATCHPAD_MAX_BYTES,
    });
    scanTextBlob(bytes, `/${relPath}`);
    scratchpadByteLengths.set(snap.casDigest.hex, bytes.byteLength);
  }

  const members: BundleMemberDigest[] = [];
  const stagedFiles: { readonly relPath: string; readonly bytes: Buffer; readonly mediaType: string }[] = [];
  const pushText = (relPath: string, text: string, mediaType: string): void => {
    assertCleanSecretText(text, resolved.scrubber, `/${relPath}`);
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.byteLength > MAX_SNAPSHOT_MEMBER_BYTES) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `snapshot member ${relPath} exceeds ${MAX_SNAPSHOT_MEMBER_BYTES} bytes`,
        `/${relPath}`,
      );
    }
    stagedFiles.push({ relPath, bytes, mediaType });
  };
  pushText(CAMPAIGN_MEMBER, canonicalizeJson(toCampaignV1(campaign)), CAMPAIGN_SNAPSHOT_JSON_MEDIA_TYPE);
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
  if (members.length > MAX_SNAPSHOT_MEMBERS) {
    throw new EvolutionError('ARTIFACT_INVALID', `snapshot member count ${members.length} exceeds ${MAX_SNAPSHOT_MEMBERS}`, '/manifest.json/members');
  }

  const manifest = createNullRecord<{
    kind: typeof CAMPAIGN_SNAPSHOT_KIND;
    version: typeof CAMPAIGN_SNAPSHOT_VERSION;
    campaignId: string;
    generations: { readonly min: number; readonly max: number };
    parentDigest?: Digest;
    members: readonly BundleMemberDigest[];
  }>();
  manifest.kind = CAMPAIGN_SNAPSHOT_KIND;
  manifest.version = CAMPAIGN_SNAPSHOT_VERSION;
  manifest.campaignId = campaign.campaignId;
  manifest.generations = computeGenerationRange(individuals);
  if (parentDigest !== undefined) manifest.parentDigest = parentDigest;
  manifest.members = members;

  const manifestText = canonicalizeJson(manifest, {
    maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
    maxCollection: MAX_SNAPSHOT_MEMBERS,
    maxNodes: MAX_SNAPSHOT_MANIFEST_NODES,
    path: '/manifest.json',
  });
  assertCleanSecretText(manifestText, resolved.scrubber, '/manifest.json');
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  if (manifestBytes.byteLength > MAX_SNAPSHOT_MANIFEST_BYTES) {
    throw new EvolutionError('ARTIFACT_INVALID', `manifest.json exceeds ${MAX_SNAPSHOT_MANIFEST_BYTES} bytes`, '/manifest.json');
  }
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
      const bytes = await readVerifiedCasBlob(campaignRoot, hex, {
        expectedByteLength: scratchpadByteLengths.get(hex)!,
        maxBytes: SCRATCHPAD_MAX_BYTES,
      });
      await writeNewFileNoFollow(join(stagingDir, relPath), bytes, 0o644);
    }
    for (const relPath of blobRelPaths) {
      const hex = relPath.slice('blobs/sha256/'.length);
      const bytes = await readVerifiedCasBlob(campaignRoot, hex, {
        expectedByteLength: blobByteLengths.get(hex)!,
        maxBytes: resolved.maxBlobBytes,
      });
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

  return Object.freeze({
    outDir,
    manifestDigest,
    ...(parentDigest !== undefined ? { parentDigest } : {}),
    individualCount: individuals.length,
    receiptCount: receiptBytes.size,
    blobCount: blobByteLengths.size,
  });
}

/**
 * Verify a `campaign-snapshot.v1` directory offline: `manifest.json`, every member digest and
 * length under `O_NOFOLLOW`, every member's strict schema and cross-references, and every approved
 * verdict receipt's HMAC and hardware provenance gates.
 */
export async function verifyCampaignSnapshot(options: VerifyCampaignSnapshotOptions): Promise<VerifyCampaignSnapshotResult> {
  const verified = await loadAndVerifySnapshot(options);
  return Object.freeze({
    bundleDir: verified.bundleDir,
    manifest: verified.manifest,
    manifestDigest: verified.manifestDigest,
    individualCount: verified.individuals.length,
    receiptCount: verified.receiptBytes.size,
    blobCount: verified.blobByteLengths.size,
  });
}

async function loadAndVerifySnapshot(options: VerifyCampaignSnapshotOptions): Promise<VerifiedCampaignSnapshot> {
  const resolved = resolveOptions(options);
  const bundleDir = validateAbsoluteFilesystemPath(options.bundleDir, 'bundleDir');
  await assertNoSymlinkPath(bundleDir, { checkLeaf: true, diagPath: bundleDir });
  await verifyNonSymlinkDirectoryFd(bundleDir);

  const manifestPath = join(bundleDir, 'manifest.json');
  await assertNoSymlinkPath(manifestPath, { checkLeaf: true, diagPath: manifestPath });
  const manifestBytes = await readVerifiedRegularFileNoFollow(manifestPath, {
    maxBytes: MAX_SNAPSHOT_MANIFEST_BYTES,
    missingCode: 'ARTIFACT_MISSING',
  });
  const manifestDigest = makeDigest(sha256Hex(manifestBytes));
  const manifestText = decodeUtf8Strict(manifestBytes, '/manifest.json');
  assertCleanSecretText(manifestText, resolved.scrubber, '/manifest.json');
  const manifestObj = expectRecord(
    parseJsonMember(manifestText, '/manifest.json', MAX_SNAPSHOT_MANIFEST_BYTES, SNAPSHOT_MANIFEST_PARSE_OPTIONS),
    MANIFEST_KEYS,
    ['kind', 'version', 'campaignId', 'generations', 'members'],
    'ARTIFACT_INVALID',
    '/manifest.json',
  );
  const manifest = parseManifest(manifestObj, '/manifest.json');

  // Verify every member digest and length; keep only the small text members in memory.
  const memberBytes = new Map<string, Buffer>();
  const memberByPath = new Map<string, BundleMemberDigest>();
  const blobByteLengths = new Map<string, number>();
  for (const entry of manifest.members) {
    memberByPath.set(entry.path, entry);
    const absPath = join(bundleDir, entry.path);
    await assertNoSymlinkPath(absPath, { checkLeaf: true, diagPath: absPath });
    const isBlob = entry.path.startsWith('blobs/sha256/');
    const isReceipt = entry.path.startsWith('receipts/');
    const isScratchpad = entry.path.startsWith('scratchpad/');
    const maxBytes = isBlob
      ? resolved.maxBlobBytes
      : isReceipt
        ? MAX_RECEIPT_FILE_BYTES
        : isScratchpad
          ? SCRATCHPAD_MAX_BYTES
          : MAX_SNAPSHOT_MEMBER_BYTES;
    const bytes = await readVerifiedRegularFileNoFollow(absPath, {
      expectedSha256Hex: entry.digest.hex,
      expectedByteLength: entry.byteLength,
      maxBytes,
      missingCode: 'ARTIFACT_MISSING',
    });
    if (isBlob) {
      const hexFromPath = entry.path.slice('blobs/sha256/'.length);
      if (hexFromPath !== entry.digest.hex) {
        throw new EvolutionError('ARTIFACT_INVALID', `blob path "${entry.path}" does not match digest ${entry.digest.hex}`, entry.path);
      }
      blobByteLengths.set(entry.digest.hex, entry.byteLength);
    } else if (isScratchpad) {
      const hexFromPath = entry.path.slice('scratchpad/'.length, -'.md'.length);
      if (hexFromPath !== entry.digest.hex) {
        throw new EvolutionError('ARTIFACT_INVALID', `scratchpad path "${entry.path}" does not match digest ${entry.digest.hex}`, entry.path);
      }
      assertCleanSecretText(decodeUtf8Strict(bytes, `/${entry.path}`), resolved.scrubber, `/${entry.path}`);
      memberBytes.set(entry.path, bytes);
    } else {
      memberBytes.set(entry.path, bytes);
    }
  }

  const memberText = (relPath: string): string => {
    const bytes = memberBytes.get(relPath);
    if (bytes === undefined) {
      throw new EvolutionError('ARTIFACT_MISSING', `manifest.json does not list ${relPath}`, `/${relPath}`);
    }
    const text = decodeUtf8Strict(bytes, `/${relPath}`);
    assertCleanSecretText(text, resolved.scrubber, `/${relPath}`);
    return text;
  };

  const campaign = parseCampaign(
    expectRecord(
      parseJsonMember(memberText(CAMPAIGN_MEMBER), `/${CAMPAIGN_MEMBER}`, MAX_SNAPSHOT_MEMBER_BYTES),
      CAMPAIGN_KEYS,
      [...CAMPAIGN_KEYS],
      'ARTIFACT_INVALID',
      `/${CAMPAIGN_MEMBER}`,
    ),
    `/${CAMPAIGN_MEMBER}`,
    resolved.scrubber,
  );
  if (campaign.campaignId !== manifest.campaignId) {
    throw new EvolutionError('ARTIFACT_INVALID', `campaign.json campaignId "${campaign.campaignId}" does not match manifest "${manifest.campaignId}"`, `/${CAMPAIGN_MEMBER}/campaignId`);
  }

  const assertCampaignId = (actual: string, path: string): void => {
    if (actual !== manifest.campaignId) {
      throw new EvolutionError('ARTIFACT_INVALID', `record campaignId "${actual}" does not match manifest "${manifest.campaignId}"`, path);
    }
  };

  const individuals = parseJsonLines(memberText(INDIVIDUALS_MEMBER), INDIVIDUALS_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseIndividual(
      expectRecord(line, INDIVIDUAL_KEYS, INDIVIDUAL_REQUIRED_KEYS, 'ARTIFACT_INVALID', `/${INDIVIDUALS_MEMBER}/${i}`),
      `/${INDIVIDUALS_MEMBER}/${i}`,
      resolved.scrubber,
    ));
  const lineageEdges = parseJsonLines(memberText(LINEAGE_MEMBER), LINEAGE_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseLineageEdge(
      expectRecord(line, LINEAGE_KEYS, [...LINEAGE_KEYS], 'ARTIFACT_INVALID', `/${LINEAGE_MEMBER}/${i}`),
      `/${LINEAGE_MEMBER}/${i}`,
    ));
  const islands = parseArrayMember(memberText(ISLANDS_MEMBER), ISLANDS_MEMBER)
    .map((entry, i) => parseIsland(
      expectRecord(entry, ISLAND_KEYS, [...ISLAND_KEYS], 'ARTIFACT_INVALID', `/${ISLANDS_MEMBER}/${i}`),
      `/${ISLANDS_MEMBER}/${i}`,
    ));
  const banditArms = parseArrayMember(memberText(BANDIT_MEMBER), BANDIT_MEMBER)
    .map((entry, i) => parseBanditArm(
      expectRecord(entry, BANDIT_KEYS, [...BANDIT_KEYS], 'ARTIFACT_INVALID', `/${BANDIT_MEMBER}/${i}`),
      `/${BANDIT_MEMBER}/${i}`,
    ));
  const rawTeamConfigs = parseJsonLines(memberText(TEAM_CONFIGS_MEMBER), TEAM_CONFIGS_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseTeamConfig(
      expectRecord(line, TEAM_CONFIG_KEYS, [...TEAM_CONFIG_KEYS], 'ARTIFACT_INVALID', `/${TEAM_CONFIGS_MEMBER}/${i}`),
      `/${TEAM_CONFIGS_MEMBER}/${i}`,
    ));
  const scratchpads = parseJsonLines(memberText(SCRATCHPAD_INDEX_MEMBER), SCRATCHPAD_INDEX_MEMBER, MAX_SNAPSHOT_MEMBER_BYTES)
    .map((line, i) => parseScratchpad(
      expectRecord(line, SCRATCHPAD_KEYS, [...SCRATCHPAD_KEYS], 'ARTIFACT_INVALID', `/${SCRATCHPAD_INDEX_MEMBER}/${i}`),
      `/${SCRATCHPAD_INDEX_MEMBER}/${i}`,
    ));

  // Generations in the manifest must describe the individuals actually present.
  const observedRange = computeGenerationRange(individuals);
  if (manifest.generations.min !== observedRange.min || manifest.generations.max !== observedRange.max) {
    throw new EvolutionError('ARTIFACT_INVALID', 'manifest.json generations do not match individuals.jsonl', '/manifest.json/generations');
  }

  // Cross-references: unique keys, every campaignId, topological team_configs, and every foreign reference resolvable.
  for (const tc of rawTeamConfigs) {
    assertCampaignId(tc.campaignId, `/${TEAM_CONFIGS_MEMBER}`);
  }
  const teamConfigs = sortTeamConfigsTopologically(rawTeamConfigs, 'ARTIFACT_INVALID', `/${TEAM_CONFIGS_MEMBER}`);
  const teamConfigIds = new Set(teamConfigs.map(tc => tc.teamConfigId));

  const islandIds = new Set<number>();
  for (const island of islands) {
    assertCampaignId(island.campaignId, `/${ISLANDS_MEMBER}`);
    if (islandIds.has(island.islandId)) invalid(`duplicate island ${island.islandId}`, `/${ISLANDS_MEMBER}`);
    islandIds.add(island.islandId);
    if (!teamConfigIds.has(island.activeTeamConfigId)) {
      invalid(`island ${island.islandId} references unknown team_config "${island.activeTeamConfigId}"`, `/${ISLANDS_MEMBER}`);
    }
  }

  const referencedMemberPaths = new Set<string>(REQUIRED_MEMBERS);
  const textualBlobHexes = new Set<string>();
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
    if (ind.codeSliceCasDigest !== null) {
      if (!blobByteLengths.has(ind.codeSliceCasDigest.hex)) {
        invalid(`individual "${ind.individualId}" code slice ${ind.codeSliceCasDigest.hex} is missing from blobs`, `/${INDIVIDUALS_MEMBER}`);
      }
      referencedMemberPaths.add(`blobs/sha256/${ind.codeSliceCasDigest.hex}`);
      textualBlobHexes.add(ind.codeSliceCasDigest.hex);
    }
    for (const art of ind.outputArtifacts) {
      const present = blobByteLengths.get(art.digest.hex);
      if (present !== undefined) {
        if (present !== art.byteLength) {
          invalid(`individual "${ind.individualId}" outputArtifact "${art.name}" byteLength does not match blob`, `/${INDIVIDUALS_MEMBER}`);
        }
        referencedMemberPaths.add(`blobs/sha256/${art.digest.hex}`);
        if (isTextualArtifact(art.name, art.mediaType)) {
          textualBlobHexes.add(art.digest.hex);
        }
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
    if (tc.patchCasDigest !== null) {
      if (!blobByteLengths.has(tc.patchCasDigest.hex)) {
        invalid(`team_config "${tc.teamConfigId}" patch ${tc.patchCasDigest.hex} is missing from blobs`, `/${TEAM_CONFIGS_MEMBER}`);
      }
      referencedMemberPaths.add(`blobs/sha256/${tc.patchCasDigest.hex}`);
      textualBlobHexes.add(tc.patchCasDigest.hex);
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
    referencedMemberPaths.add(relPath);
    scratchpadBytes.set(snap.casDigest.hex, bytes);
  }

  // Receipts: every approved receipt is verified fail-closed and bound to the individual record.
  const receiptBytes = new Map<string, Buffer>();
  for (const ind of individuals) {
    if (ind.receipt === null) {
      if (ind.hardwareProvenance !== undefined) {
        invalid(
          `individual "${ind.individualId}" cannot declare hardwareProvenance without a signed receipt`,
          `/${INDIVIDUALS_MEMBER}`,
        );
      }
      continue;
    }
    const relPath = `receipts/${ind.individualId}.verdict.json`;
    const bytes = memberBytes.get(relPath);
    if (bytes === undefined) invalid(`individual "${ind.individualId}" has a receipt digest but no receipt member`, `/${relPath}`);
    const listed = memberByPath.get(relPath)!;
    if (listed.digest.hex !== ind.receipt.hex) {
      invalid(`receipt member "${relPath}" digest does not match individual "${ind.individualId}"`, `/${relPath}`);
    }
    if (resolved.receiptSigningSecret === undefined && resolved.verifyReceiptSignature === undefined) {
      throw new EvolutionError(
        'EXPORT_UNVERIFIED_FORBIDDEN',
        `receiptSigningSecret or verifyReceiptSignature is required to verify the approved verdict receipt of ${ind.individualId}`,
        '/receiptSigningSecret',
      );
    }
    const parsed = await verifyIndividualReceiptBytes(bytes, ind, {
      ...(campaign.manifest.spec.targetCellId !== undefined
        ? { expectedTargetCellId: campaign.manifest.spec.targetCellId }
        : {}),
      allowSyntheticProbe: resolved.allowSyntheticProbe,
      allowHostAttested: resolved.allowHostAttested,
      ...(resolved.receiptSigningSecret !== undefined ? { receiptSigningSecret: resolved.receiptSigningSecret } : {}),
      ...(resolved.verifyReceiptSignature !== undefined ? { verifyReceiptSignature: resolved.verifyReceiptSignature } : {}),
      scrubber: resolved.scrubber,
      maxBlobBytes: resolved.maxBlobBytes,
      bindReceiptFields: true,
    });
    referencedMemberPaths.add(relPath);
    for (const art of parsed.outputArtifacts) {
      const presentLen = blobByteLengths.get(art.digest.hex);
      if (presentLen === undefined) {
        invalid(`receipt "${ind.individualId}" references blob ${art.digest.hex} missing from snapshot members`, `/${relPath}/outputArtifacts`);
      }
      if (presentLen !== art.byteLength) {
        invalid(`receipt "${ind.individualId}" outputArtifact "${art.name}" byteLength does not match blob`, `/${relPath}/outputArtifacts`);
      }
      referencedMemberPaths.add(`blobs/sha256/${art.digest.hex}`);
      if (isTextualArtifact(art.name, art.mediaType)) {
        textualBlobHexes.add(art.digest.hex);
      }
    }
    receiptBytes.set(ind.individualId, bytes);
  }

  // Reject any unreferenced member so rogue receipts, scratchpads, or blobs cannot bypass verification.
  for (const entry of manifest.members) {
    if (!referencedMemberPaths.has(entry.path)) {
      invalid(`manifest.json lists unreferenced member "${entry.path}"`, '/manifest.json/members');
    }
  }

  // Secret-scan all textual CAS blobs one at a time so peak memory stays O(1) blob.
  for (const hex of [...textualBlobHexes].sort(compareUtf16)) {
    const relPath = `blobs/sha256/${hex}`;
    const bytes = await readVerifiedRegularFileNoFollow(join(bundleDir, relPath), {
      expectedSha256Hex: hex,
      expectedByteLength: blobByteLengths.get(hex)!,
      maxBytes: resolved.maxBlobBytes,
      missingCode: 'ARTIFACT_MISSING',
    });
    assertCleanSecretText(decodeUtf8Strict(bytes, `/${relPath}`), resolved.scrubber, `/${relPath}`);
  }

  return Object.freeze({
    bundleDir,
    manifest,
    manifestDigest,
    campaign,
    individuals,
    lineageEdges,
    islands,
    modelBanditArms: banditArms,
    teamConfigs,
    scratchpadSnapshots: scratchpads,
    scratchpadBytes,
    receiptBytes,
    blobByteLengths,
  });
}

async function populateImportedStore(
  targetDir: string,
  verified: VerifiedCampaignSnapshot,
  resolved: ResolvedSnapshotOptions,
  clock: CampaignClockSource,
): Promise<void> {
  const store = await EvolutionCampaignStore.open({
    campaignRoot: targetDir,
    clock,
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
      individuals: verified.individuals.map(ind => {
        const { crowdingIsBoundary, receipt, ...rest } = ind;
        return {
          ...rest,
          crowdingDistance: crowdingIsBoundary ? Number.POSITIVE_INFINITY : rest.crowdingDistance,
          verdictReceiptCasDigest: receipt,
        };
      }),
      lineageEdges: verified.lineageEdges,
      modelBanditArms: verified.modelBanditArms,
      scratchpadSnapshots: verified.scratchpadSnapshots,
      snapshotDigest: verified.manifestDigest,
    });
    await store.releaseLease(lease);
  } catch (err: unknown) {
    await store.close().catch(() => undefined);
    throw err;
  }
  await store.close();
}

async function removeImportedFilesInExistingDir(stateDir: string): Promise<void> {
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
  const clock = options.clock ?? DEFAULT_CAMPAIGN_CLOCK;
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
  const parentDir = dirname(stateDir);
  await ensureDirectoryChainNoSymlink(parentDir, 0o755);

  if (existing === null) {
    const stagingDir = join(parentDir, `.evolution-import-stage-${randomBytes(8).toString('hex')}`);
    let published = false;
    try {
      await mkdir(stagingDir, { mode: 0o700, recursive: false });
      await populateImportedStore(stagingDir, verified, resolved, clock);

      const concurrent = await lstat(stateDir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        if (err.code === 'ELOOP') {
          throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at stateDir: ${stateDir}`, stateDir);
        }
        throw err;
      });
      if (concurrent !== null) {
        if (concurrent.isSymbolicLink()) {
          throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `stateDir cannot be a symlink: ${stateDir}`, stateDir);
        }
        throw new EvolutionError('EVOLUTION_CONFLICT', `stateDir was created concurrently during import: ${stateDir}`, '/stateDir');
      }

      await rename(stagingDir, stateDir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST' || err.code === 'ENOTEMPTY' || err.code === 'ENOTDIR') {
          throw new EvolutionError('EVOLUTION_CONFLICT', `stateDir already exists: ${stateDir}`, '/stateDir');
        }
        throw err;
      });
      published = true;
    } finally {
      if (!published) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } else {
    // stateDir already existed and was empty; claim campaign.sqlite exclusively before writing.
    await assertNoSymlinkPath(stateDir, { checkLeaf: true, diagPath: stateDir });
    await verifyNonSymlinkDirectoryFd(stateDir);
    const entriesBefore = await readdir(stateDir);
    if (entriesBefore.length > 0) {
      throw new EvolutionError(
        'EVOLUTION_CONFLICT',
        `stateDir already holds state (${entriesBefore.length} entries); import requires an empty directory`,
        '/stateDir',
      );
    }

    const dbPath = join(stateDir, CAMPAIGN_SQLITE_FILENAME);
    const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
    const claimHandle = await open(
      dbPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | noFollow,
      0o600,
    ).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') {
        throw new EvolutionError('EVOLUTION_CONFLICT', `stateDir already holds ${CAMPAIGN_SQLITE_FILENAME}`, '/stateDir');
      }
      if (err.code === 'ELOOP' || err.code === 'EFTYPE') {
        throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at ${dbPath}`, dbPath);
      }
      throw err;
    });
    await claimHandle.close();

    const entriesAfterClaim = await readdir(stateDir);
    if (entriesAfterClaim.some(entry => entry !== CAMPAIGN_SQLITE_FILENAME)) {
      await rm(dbPath, { force: true }).catch(() => undefined);
      throw new EvolutionError(
        'EVOLUTION_CONFLICT',
        'stateDir became non-empty concurrently during import',
        '/stateDir',
      );
    }

    try {
      await populateImportedStore(stateDir, verified, resolved, clock);
    } catch (err: unknown) {
      await removeImportedFilesInExistingDir(stateDir);
      throw err;
    }
  }

  return Object.freeze({
    stateDir,
    dbPath: join(stateDir, CAMPAIGN_SQLITE_FILENAME),
    campaignId: verified.campaign.campaignId,
    snapshotDigest: verified.manifestDigest,
    individualCount: verified.individuals.length,
    receiptCount: verified.receiptBytes.size,
    blobCount: verified.blobByteLengths.size,
  });
}
