import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  API_VERSION,
  SecretScrubber,
  validateDocument,
  type BucketMetricEntry,
  type Digest,
  type HardwareDiagnostics,
  type HardwareProvenance,
} from '@loopwright/core';
import {
  signBenchmarkVerdict,
  verifyBenchmarkVerdictSignature,
  type BenchmarkOutputArtifact,
  type BenchmarkVerdict,
  type SignedBenchmarkVerdictReceipt,
} from '@loopwright/controller';
import { exportEvolutionBundle, verifyEvolutionBundle } from '../src/bundle.js';
import { parseEvolutionCampaignDocument, parseHardwareProvenanceJson } from '../src/schema.js';
import {
  importCampaignSnapshot,
  verifyCampaignSnapshot,
  writeCampaignSnapshot,
  type CampaignSnapshotManifestV1,
  type VerifyCampaignSnapshotOptions,
} from '../src/snapshot.js';
import { synthesizeCampaignScratchpad } from '../src/scratchpad.js';
import { CAMPAIGN_SQLITE_FILENAME, EvolutionCampaignStore } from '../src/store.js';
import {
  EvolutionError,
  type CampaignClockSource,
  type EvolutionErrorCode,
  type IndividualRecord,
  type IslandRecord,
  type LineageEdgeRecord,
  type ModelBanditArmRecord,
  type ScratchpadSnapshotRecord,
  type TeamConfigRecord,
} from '../src/types.js';

const TEST_HMAC_SECRET = 'test-snapshot-hmac-signing-secret-2026';
const HIGH_MONO_MS = 1_000_000_000; // exporter host: a long-lived monotonic clock
const LOW_MONO_MS = 5_000; // importer host: a freshly booted monotonic clock
const WALL_MS = 1_700_000_000_000;

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeDigest(seed: string): Digest {
  return { algorithm: 'sha256', hex: sha256Hex(seed) };
}

async function assertEvolutionErrorAsync(
  fn: () => Promise<unknown>,
  expectedCode: EvolutionErrorCode,
): Promise<EvolutionError> {
  try {
    await fn();
  } catch (err: unknown) {
    assert.ok(err instanceof EvolutionError, `expected EvolutionError(${expectedCode}), got ${String(err)}`);
    assert.equal(err.code, expectedCode, `expected code ${expectedCode}, got ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`expected EvolutionError(${expectedCode}) to be thrown`);
}

function assertEvolutionErrorSync(fn: () => unknown, expectedCode: EvolutionErrorCode): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof EvolutionError, `expected EvolutionError(${expectedCode}), got ${String(err)}`);
    assert.equal(err.code, expectedCode, `expected code ${expectedCode}, got ${err.code}: ${err.message}`);
    return true;
  });
}

/** Deterministic clock: every sample advances monotonic and wall time by 1 ms, so the drift guard sees 0. */
function makeSteppingClock(monoMs: number, wallMs: number = WALL_MS): CampaignClockSource {
  let mono = monoMs;
  let wall = wallMs;
  return {
    nowMonotonicMs: (): number => ++mono,
    nowWallMs: (): number => ++wall,
  };
}

function collectRelativeFilesRecursive(rootDir: string, prefix = ''): readonly string[] {
  const entries = readdirSync(join(rootDir, prefix), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...collectRelativeFilesRecursive(rootDir, rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

const SINGLE_TARGET_CAMPAIGN_YAML = `apiVersion: loopwright.dev/v1alpha1
kind: EvolutionCampaign
metadata:
  name: flash-decode-sm90a
spec:
  taskpack: .loopwright/taskpack.yaml
  targetCellId: cuda-h100-whole
  evaluationMode: benchmark-gate
  stages:
    mode: single-target
    heldOutWorkloadId: decode-h100-holdout
  population:
    islands: 2
    migrationIntervalGenerations: 4
    maxMigrationElites: 1
    nicheAxes:
      - id: bound_pipeline
        kind: enum
        values: [hbm, l2, smem_lds_ub, tensor_cube]
  sampling:
    noveltyDecayLambda: 1.0
    mutationWeights:
      diff_tune: 0.5
      full_rewrite: 0.3
      crossover: 0.2
    maxCrossoversPerPrompt: 2
  objectives:
    - metric: latency_us_p50
      direction: minimize
    - metric: goodput_rps
      direction: maximize
  budgets:
    maxGenerations: 10
    maxEvaluations: 40
    maxConcurrentEvaluations: 2
    scratchpadIntervalGenerations: 5
`;

const KERNEL_CUBIN_BYTES = Buffer.from('\x7fELF\x02\x01\x01\x00FLASH_DECODE_SM90A_CUBIN_PAYLOAD_V1', 'binary');
const PATCH_JSON_BYTES = Buffer.from('{"kind":"TeamPatch","schemaVersion":"team-patch.v1"}\n', 'utf8');
const SCRATCHPAD_MD_BYTES = Buffer.from('# Campaign scratchpad gen 1\n\n- top gain: ind-win-2 over ind-win-1\n', 'utf8');

function makeProvenance(overrides?: Partial<HardwareProvenance>): HardwareProvenance {
  return {
    targetCellId: 'cuda-h100-whole',
    probeKind: 'physical',
    vendor: 'nvidia',
    deviceModel: 'NVIDIA H100 80GB HBM3',
    accelerator: 'sm_90a',
    isolationMode: 'whole_device',
    deviceCount: 1,
    driverVersion: '560.35.03',
    runtimeVersion: 'cuda-12.6',
    topology: 'single_gpu',
    workloadDigest: makeDigest('workload-default'),
    clockLockMode: 'locked',
    ...overrides,
  };
}

interface ReceiptFixtureOptions {
  readonly lockHash: Digest;
  readonly operationId: string;
  readonly status?: 'approved' | 'denied' | 'expired';
  readonly reason?: string | null;
  readonly probeKind?: 'physical' | 'synthetic_fixture';
  readonly isolation?: 'docker' | 'host_attested';
  readonly outputArtifacts?: readonly BenchmarkOutputArtifact[];
  readonly metrics?: Readonly<Record<string, number>>;
}

function makeSignedReceiptBytes(opts: ReceiptFixtureOptions): {
  readonly rawBytes: Buffer;
  readonly provenance: HardwareProvenance;
} {
  const provenance = makeProvenance({
    ...(opts.probeKind !== undefined ? { probeKind: opts.probeKind } : {}),
    ...(opts.isolation !== undefined ? { isolation: opts.isolation } : {}),
  });
  const status = opts.status ?? 'approved';
  const verdictBase: Record<string, unknown> = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-evo-01',
    runId: 'run-evo-01',
    lockHash: opts.lockHash,
    operationId: opts.operationId,
    dispatchId: `disp-${opts.operationId}`,
    dispatchGeneration: 1,
    gateId: 'benchmark-gate',
    checkId: 'hw-bench',
    candidateDigest: sha256Hex(`cand-${opts.operationId}`),
    status,
    reason: opts.reason !== undefined ? opts.reason : (status === 'approved' ? null : 'METRIC_THRESHOLD_FAILED'),
    expiresAtMs: '1900000000000',
    preemptionCount: 0,
    metrics: opts.metrics ?? { latency_us_p50: 42.5, goodput_rps: 2400 },
    hardwareProvenance: provenance,
    ...(opts.outputArtifacts !== undefined ? { outputArtifacts: opts.outputArtifacts } : {}),
  };
  const signature = signBenchmarkVerdict(TEST_HMAC_SECRET, verdictBase as unknown as BenchmarkVerdict);
  const receipt = { ...verdictBase, signature } as unknown as SignedBenchmarkVerdictReceipt;
  return { rawBytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8'), provenance };
}

function makeEvidenceDocument(provenance: object): Record<string, unknown> {
  return {
    apiVersion: API_VERSION,
    kind: 'Evidence',
    metadata: { id: 'ev-snap-1' },
    spec: {
      checkId: 'hw-bench',
      observedStatus: 'passed',
      producerId: 'benchmark-gate',
      method: 'benchmark_gate',
      level: 'hardware_execution',
      subject: {
        lockHash: makeDigest('lock-snap-1'),
        contractHash: makeDigest('contract-snap-1'),
        repository: 'team/repository',
        baseRevision: 'base-1',
        sourceRevision: 'source-1',
        candidateDigest: makeDigest('candidate-snap-1'),
        targetMatrixDigest: null,
      },
      artifacts: [{
        name: '.loopwright-verifier/check.hw-bench/kernel.cubin',
        digest: makeDigest('kernel-cubin'),
        byteLength: 16,
      }],
      reason: null,
      hardwareProvenance: provenance,
    },
  };
}

interface SeededCampaign {
  readonly store: EvolutionCampaignStore;
  readonly campaignId: string;
  readonly lockHash: Digest;
  readonly cubinDigest: Digest;
  readonly patchDigest: Digest;
  readonly scratchpadDigest: Digest;
  readonly receiptBytes: ReadonlyMap<string, Buffer>;
  readonly source: {
    readonly individuals: readonly IndividualRecord[];
    readonly islands: readonly IslandRecord[];
    readonly lineage: readonly LineageEdgeRecord[];
    readonly bandit: readonly ModelBanditArmRecord[];
    readonly teamConfigs: readonly TeamConfigRecord[];
    readonly scratchpads: readonly ScratchpadSnapshotRecord[];
  };
}

/**
 * Seed a resumable two-island campaign: two passed individuals with signed receipts and CAS code
 * slices, a failed and a preempted individual without receipts, a failed crossover individual whose
 * stored receipt is a signed `denied` verdict, lineage, bandit rewards, a trial team with a CAS
 * patch, and one scratchpad snapshot.
 */
async function seedSnapshotCampaign(
  campaignRoot: string,
  options: {
    readonly clock: CampaignClockSource;
    readonly winReceipt?: (individualId: string) => Omit<ReceiptFixtureOptions, 'lockHash' | 'outputArtifacts' | 'metrics'>;
  },
): Promise<SeededCampaign> {
  const store = await EvolutionCampaignStore.open({ campaignRoot, clock: options.clock });
  const lease = await store.acquireLease('snapshot-test-owner');
  const manifest = parseEvolutionCampaignDocument(SINGLE_TARGET_CAMPAIGN_YAML);
  const lockHash = makeDigest('lock-snap-1');
  const campaignId = 'camp-snap-1';
  await store.createCampaign(lease, {
    campaignId,
    manifest,
    manifestDigest: makeDigest(SINGLE_TARGET_CAMPAIGN_YAML),
    baseRevision: 'b'.repeat(40),
    lockHash,
    modelIds: ['model-a', 'model-b'],
  });
  const islands = await store.listIslands(campaignId);
  const teamOf = (islandId: number): string => islands.find(i => i.islandId === islandId)!.activeTeamConfigId;

  const cubinCas = await store.writeCasBlob(KERNEL_CUBIN_BYTES);
  const codeWin1 = await store.writeCasBlob('// ind-win-1 baseline\n');
  const codeWin2 = await store.writeCasBlob('// ind-win-2 diff_tune\n');
  const codeFail1 = await store.writeCasBlob('// ind-fail-1 full_rewrite\n');
  const codeFail2 = await store.writeCasBlob('// ind-fail-2 crossover\n');
  const codePre1 = await store.writeCasBlob('// ind-pre-1 diff_tune\n');

  const outputArtifacts: readonly BenchmarkOutputArtifact[] = [{
    name: 'flash_decode_sm90a.cubin',
    digest: cubinCas.digest,
    byteLength: cubinCas.byteLength,
    mediaType: 'application/x-nvidia-cubin',
  }];
  const bucketMetrics: readonly BucketMetricEntry[] = [{
    bucketId: 'bs1-isl4k',
    dimensions: { batch: 1, isl: 4096, dtype: 'bf16' },
    metrics: { latency_us_p50: 42.5, goodput_rps: 2400, max_ulp: 0.5 },
  }];
  const hardwareDiagnostics: HardwareDiagnostics = {
    boundPipeline: 'tensor_cube',
    rooflineHeadroom: 1.12,
    achievedSolPct: 84.5,
    occupancyPct: 75,
    localSpillBytes: 0,
  };

  const receiptBytes = new Map<string, Buffer>();
  const recordWinner = async (
    individualId: 'ind-win-1' | 'ind-win-2',
    metrics: Readonly<Record<string, number>>,
  ): Promise<void> => {
    const fixture = options.winReceipt?.(individualId) ?? { operationId: `op-${individualId}` };
    const receipt = makeSignedReceiptBytes({ ...fixture, lockHash, outputArtifacts, metrics });
    receiptBytes.set(individualId, receipt.rawBytes);
    const receiptCas = await store.writeCasBlob(receipt.rawBytes);
    await store.recordIndividual(lease, {
      individualId,
      campaignId,
      islandId: 0,
      generation: individualId === 'ind-win-1' ? 0 : 1,
      bucketId: null,
      teamConfigId: teamOf(0),
      modelId: individualId === 'ind-win-1' ? 'model-a' : 'model-b',
      trackId: 'cute',
      mutationKind: individualId === 'ind-win-1' ? 'baseline' : 'diff_tune',
      status: 'passed',
      failureReason: null,
      nicheKey: individualId === 'ind-win-1' ? 'bound_pipeline=tensor_cube' : 'bound_pipeline=hbm',
      paretoRank: 1,
      crowdingDistance: individualId === 'ind-win-1' ? Number.POSITIVE_INFINITY : 0.5,
      scalarFitness: individualId === 'ind-win-1' ? 0.9 : 0.8,
      codeSliceCasDigest: individualId === 'ind-win-1' ? codeWin1.digest : codeWin2.digest,
      evidenceDigest: makeDigest(`evidence-${individualId}`),
      verdictReceiptCasDigest: receiptCas.digest,
      outputArtifacts: outputArtifacts.map(a => ({
        name: `.loopwright-verifier/check.hw-bench/${a.name}`,
        digest: a.digest,
        byteLength: a.byteLength,
        uri: `cas://sha256/${a.digest.hex}`,
        mediaType: a.mediaType ?? null,
      })),
      metrics,
      bucketMetrics,
      hardwareDiagnostics,
      hardwareProvenance: receipt.provenance,
      ...(individualId === 'ind-win-2'
        ? {
          lineageEdges: [{
            campaignId,
            childIndividualId: individualId,
            parentIndividualId: 'ind-win-1',
            role: 'primary' as const,
            sourceIslandId: 0,
            createdGeneration: 1,
          }],
        }
        : {}),
    });
  };
  await recordWinner('ind-win-1', { latency_us_p50: 50, goodput_rps: 2000 });
  await recordWinner('ind-win-2', { latency_us_p50: 42.5, goodput_rps: 2400 });

  await store.recordIndividual(lease, {
    individualId: 'ind-fail-1',
    campaignId,
    islandId: 1,
    generation: 1,
    bucketId: null,
    teamConfigId: teamOf(1),
    modelId: 'model-a',
    trackId: 'cute',
    mutationKind: 'full_rewrite',
    status: 'failed',
    failureReason: 'RUN_FAILED',
    nicheKey: null,
    paretoRank: null,
    crowdingDistance: null,
    scalarFitness: null,
    codeSliceCasDigest: codeFail1.digest,
    evidenceDigest: null,
    verdictReceiptCasDigest: null,
    outputArtifacts: [],
    metrics: {},
  });
  await store.recordIndividual(lease, {
    individualId: 'ind-pre-1',
    campaignId,
    islandId: 1,
    generation: 1,
    bucketId: null,
    teamConfigId: teamOf(1),
    modelId: 'model-b',
    trackId: 'cute',
    mutationKind: 'diff_tune',
    status: 'preempted',
    failureReason: 'BENCHMARK_PREEMPTED',
    nicheKey: null,
    paretoRank: null,
    crowdingDistance: null,
    scalarFitness: null,
    codeSliceCasDigest: codePre1.digest,
    evidenceDigest: null,
    verdictReceiptCasDigest: null,
    outputArtifacts: [],
    metrics: {},
  });

  const denied = makeSignedReceiptBytes({ lockHash, operationId: 'op-ind-fail-2', status: 'denied' });
  receiptBytes.set('ind-fail-2', denied.rawBytes);
  const deniedCas = await store.writeCasBlob(denied.rawBytes);
  await store.recordIndividual(lease, {
    individualId: 'ind-fail-2',
    campaignId,
    islandId: 1,
    generation: 1,
    bucketId: null,
    teamConfigId: teamOf(1),
    modelId: 'model-b',
    trackId: 'cute',
    mutationKind: 'crossover',
    status: 'failed',
    failureReason: 'LOCAL_VERIFICATION_FAILED',
    nicheKey: null,
    paretoRank: null,
    crowdingDistance: null,
    scalarFitness: null,
    codeSliceCasDigest: codeFail2.digest,
    evidenceDigest: makeDigest('evidence-ind-fail-2'),
    verdictReceiptCasDigest: deniedCas.digest,
    outputArtifacts: [],
    metrics: { latency_us_p50: 80, goodput_rps: 900 },
    lineageEdges: [
      { campaignId, childIndividualId: 'ind-fail-2', parentIndividualId: 'ind-win-1', role: 'primary', sourceIslandId: 0, createdGeneration: 1 },
      { campaignId, childIndividualId: 'ind-fail-2', parentIndividualId: 'ind-win-2', role: 'crossover_donor', sourceIslandId: 0, createdGeneration: 1 },
    ],
  });

  const patchCas = await store.writeCasBlob(PATCH_JSON_BYTES);
  await store.createTrialTeamConfig(lease, {
    teamConfigId: 'team-trial-1',
    campaignId,
    islandId: 1,
    parentTeamConfigId: teamOf(1),
    createdGeneration: 1,
    trialBudgetGenerations: 2,
    diagnosis: {
      summary: 'Island 1 stalled on HBM bandwidth',
      plateauCategory: 'resource_spill_trap',
      rationale: 'Separate spill auditor from mutator',
    },
    patchCasDigest: patchCas.digest,
  });
  await store.recordTeamTrialGeneration(lease, { teamConfigId: 'team-trial-1', advancedPareto: false, discoveredNiche: true });
  await store.updateIslandProgress(lease, {
    campaignId,
    islandId: 0,
    currentGeneration: 1,
    consecutiveNoGainGenerations: 1,
    lastHypervolume: 0.25,
    bestRooflineHeadroom: 1.12,
  });

  await store.recordModelBanditReward(lease, { campaignId, modelId: 'model-a', reward: 0.8, generation: 0 });
  await store.recordModelBanditReward(lease, { campaignId, modelId: 'model-b', reward: 0.3, generation: 1 });

  const scratchpadCas = await store.writeCasBlob(SCRATCHPAD_MD_BYTES);
  await store.recordScratchpadSnapshot(lease, {
    snapshotId: 'snap-gen-1',
    campaignId,
    generation: 1,
    casDigest: scratchpadCas.digest,
    byteLength: scratchpadCas.byteLength,
    casRelPath: scratchpadCas.casRelPath,
    topGainsCount: 1,
    failurePatternsCount: 1,
  });

  await store.updateCampaignProgress(lease, { campaignId, status: 'paused', currentGeneration: 1 });
  await store.releaseLease(lease);

  return {
    store,
    campaignId,
    lockHash,
    cubinDigest: cubinCas.digest,
    patchDigest: patchCas.digest,
    scratchpadDigest: scratchpadCas.digest,
    receiptBytes,
    source: {
      individuals: await store.listIndividuals(campaignId),
      islands: await store.listIslands(campaignId),
      lineage: await store.listLineageEdges(campaignId),
      bandit: await store.listModelBanditArms(campaignId),
      teamConfigs: await store.listTeamConfigs(campaignId),
      scratchpads: await store.listScratchpadSnapshots(campaignId),
    },
  };
}

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const out: Partial<T> = { ...value };
  delete out[key];
  return out as Omit<T, K>;
}

function readJsonlMember(bundleDir: string, relPath: string): readonly Record<string, unknown>[] {
  return readFileSync(join(bundleDir, relPath), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function rewriteManifestMember(
  bundleDir: string,
  relPath: string,
  content: Buffer | string,
  mediaType?: string,
): void {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const fullPath = join(bundleDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, bytes);
  const manifestPath = join(bundleDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    members: Array<{ path: string; digest: Digest; byteLength: number; mediaType?: string }>;
  };
  const nextEntry = {
    path: relPath,
    digest: { algorithm: 'sha256' as const, hex: sha256Hex(bytes) },
    byteLength: bytes.byteLength,
    ...(mediaType !== undefined ? { mediaType } : {}),
  };
  const existingIdx = manifest.members.findIndex(m => m.path === relPath);
  if (existingIdx >= 0) {
    manifest.members[existingIdx] = {
      ...manifest.members[existingIdx]!,
      digest: nextEntry.digest,
      byteLength: nextEntry.byteLength,
    };
  } else {
    manifest.members.push(nextEntry);
    manifest.members.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  writeFileSync(manifestPath, JSON.stringify(manifest));
}

// ---------------------------------------------------------------------------
// isolation: optional HardwareProvenance field
// ---------------------------------------------------------------------------

test('isolation: parseHardwareProvenanceJson accepts the optional key, both values, and refuses others', () => {
  const base = makeProvenance();
  const absent = parseHardwareProvenanceJson(JSON.stringify(base));
  assert.equal(Object.hasOwn(absent, 'isolation'), false);

  for (const value of ['docker', 'host_attested'] as const) {
    const parsed = parseHardwareProvenanceJson(JSON.stringify({ ...base, isolation: value }));
    assert.equal(parsed.isolation, value);
    assert.equal(Object.getPrototypeOf(parsed), null);
  }

  assertEvolutionErrorSync(
    () => parseHardwareProvenanceJson(JSON.stringify({ ...base, isolation: 'vm' })),
    'EVOLUTION_SCHEMA_INVALID',
  );
  assertEvolutionErrorSync(
    () => parseHardwareProvenanceJson(JSON.stringify({ ...base, isolation: null })),
    'EVOLUTION_SCHEMA_INVALID',
  );
});

test('isolation: core Evidence schema accepts the optional key and refuses unknown values', () => {
  const base = makeProvenance();
  for (const value of ['docker', 'host_attested'] as const) {
    const parsed = validateDocument(makeEvidenceDocument({ ...base, isolation: value }), 'Evidence');
    assert.equal(parsed.ok, true, `isolation: ${value} must parse`);
    assert.equal(parsed.value.spec.hardwareProvenance?.isolation, value);
  }
  const absent = validateDocument(makeEvidenceDocument(base), 'Evidence');
  assert.equal(absent.ok, true);
  assert.equal(Object.hasOwn(absent.value.spec.hardwareProvenance!, 'isolation'), false);
  const refused = validateDocument(makeEvidenceDocument({ ...base, isolation: 'vm' }), 'Evidence');
  assert.equal(refused.ok, false);
  assert.equal(refused.errors[0]?.code, 'VALUE_ENUM');
});

test('isolation: exportEvolutionBundle refuses host_attested without the flag and accepts it with the flag', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-isolation-'));
  try {
    const attestedRoot = join(tempDir, 'campaign-attested');
    const attested = await seedSnapshotCampaign(attestedRoot, {
      clock: makeSteppingClock(HIGH_MONO_MS),
      winReceipt: individualId => ({ operationId: `op-${individualId}`, isolation: 'host_attested' }),
    });
    try {
      const refused = await assertEvolutionErrorAsync(
        () => exportEvolutionBundle({
          store: attested.store,
          campaignId: attested.campaignId,
          outputDir: join(tempDir, 'out-refused'),
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      assert.match(refused.message, /host_attested/);
      assert.equal(existsSync(join(tempDir, 'out-refused')), false);

      const exported = await exportEvolutionBundle({
        store: attested.store,
        campaignId: attested.campaignId,
        outputDir: join(tempDir, 'out-attested'),
        allowHostAttested: true,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.deepEqual(exported.exportedIndividualIds, ['ind-win-1', 'ind-win-2']);
      await assertEvolutionErrorAsync(
        () => verifyEvolutionBundle({ bundleDir: exported.outputDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      const verified = await verifyEvolutionBundle({
        bundleDir: exported.outputDir,
        allowHostAttested: true,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(verified.receiptCount, 2);
    } finally {
      await attested.store.close();
    }

    // isolation: 'docker' is the enforced-isolation declaration and passes without any flag
    const dockerRoot = join(tempDir, 'campaign-docker');
    const docker = await seedSnapshotCampaign(dockerRoot, {
      clock: makeSteppingClock(HIGH_MONO_MS),
      winReceipt: individualId => ({ operationId: `op-${individualId}`, isolation: 'docker' }),
    });
    try {
      const exported = await exportEvolutionBundle({
        store: docker.store,
        campaignId: docker.campaignId,
        outputDir: join(tempDir, 'out-docker'),
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      const verified = await verifyEvolutionBundle({ bundleDir: exported.outputDir, receiptSigningSecret: TEST_HMAC_SECRET });
      assert.equal(verified.manifestDigest.hex, exported.manifestDigest.hex);
    } finally {
      await docker.store.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// campaign-snapshot.v1
// ---------------------------------------------------------------------------

test('snapshot: export, verify, import on a lower-clock host, and continue the campaign', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-roundtrip-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const outDir = join(tempDir, 'snapshot');
    let firstDigestHex = '';
    try {
      const written = await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      firstDigestHex = written.manifestDigest.hex;
      assert.equal(Object.hasOwn(written, 'parentDigest'), false);
      assert.equal(written.individualCount, 5);
      assert.equal(written.receiptCount, 2);
      assert.equal(written.blobCount, 7); // five code slices, the shared cubin, the team patch

      const manifestBytes = readFileSync(join(outDir, 'manifest.json'));
      assert.equal(sha256Hex(manifestBytes), firstDigestHex);
      const manifest = JSON.parse(manifestBytes.toString('utf8')) as CampaignSnapshotManifestV1;
      assert.equal(manifest.kind, 'CampaignSnapshot');
      assert.equal(manifest.version, 1);
      assert.equal(manifest.campaignId, seeded.campaignId);
      assert.deepEqual(manifest.generations, { min: 0, max: 1 });
      assert.equal(Object.hasOwn(manifest, 'parentDigest'), false);

      const files = collectRelativeFilesRecursive(outDir);
      assert.deepEqual(
        manifest.members.map(m => m.path).sort(),
        files.filter(f => f !== 'manifest.json').sort(),
      );
      for (const required of [
        'campaign.json',
        'individuals.jsonl',
        'lineage.jsonl',
        'islands.json',
        'bandit.json',
        'scratchpad.jsonl',
        'team_configs.jsonl',
        `scratchpad/${seeded.scratchpadDigest.hex}.md`,
        `blobs/sha256/${seeded.cubinDigest.hex}`,
        `blobs/sha256/${seeded.patchDigest.hex}`,
        'receipts/ind-win-1.verdict.json',
        'receipts/ind-win-2.verdict.json',
      ]) {
        assert.ok(files.includes(required), `snapshot must contain ${required}`);
      }
      assert.equal(files.some(f => f.startsWith('receipts/ind-fail-2')), false, 'a denied receipt is not exported');
      for (const member of manifest.members) {
        assert.equal(sha256Hex(readFileSync(join(outDir, member.path))), member.digest.hex, member.path);
      }
      assert.deepEqual(readFileSync(join(outDir, 'receipts/ind-win-1.verdict.json')), seeded.receiptBytes.get('ind-win-1'));
      assert.deepEqual(readFileSync(join(outDir, `blobs/sha256/${seeded.cubinDigest.hex}`)), KERNEL_CUBIN_BYTES);
      assert.deepEqual(readFileSync(join(outDir, `scratchpad/${seeded.scratchpadDigest.hex}.md`)), SCRATCHPAD_MD_BYTES);

      const campaignDoc = JSON.parse(readFileSync(join(outDir, 'campaign.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(campaignDoc['status'], 'paused');
      assert.equal(campaignDoc['evaluationsUsed'], 4);
      assert.equal(campaignDoc['preemptionsCount'], 1);

      const individuals = readJsonlMember(outDir, 'individuals.jsonl');
      assert.deepEqual(
        individuals.map(r => r['individualId']),
        ['ind-win-1', 'ind-fail-1', 'ind-fail-2', 'ind-pre-1', 'ind-win-2'],
      );
      const byId = new Map(individuals.map(r => [r['individualId'], r]));
      assert.deepEqual(byId.get('ind-win-1')!['receipt'], { algorithm: 'sha256', hex: sha256Hex(seeded.receiptBytes.get('ind-win-1')!) });
      assert.equal(byId.get('ind-win-1')!['crowdingIsBoundary'], true);
      assert.equal(byId.get('ind-win-1')!['crowdingDistance'], null);
      assert.equal(byId.get('ind-win-2')!['crowdingIsBoundary'], false);
      assert.equal(byId.get('ind-win-2')!['crowdingDistance'], 0.5);
      for (const id of ['ind-fail-1', 'ind-pre-1', 'ind-fail-2']) {
        assert.equal(byId.get(id)!['receipt'], null, `${id} must carry receipt: null`);
      }
      assert.equal(byId.get('ind-fail-1')!['status'], 'failed');
      assert.equal(byId.get('ind-pre-1')!['status'], 'preempted');
      assert.equal(individuals.some(r => Object.hasOwn(r, 'createdAtWallMs')), false);

      // Re-export is byte-identical
      const outAgain = join(tempDir, 'snapshot-again');
      const writtenAgain = await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: outAgain,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(writtenAgain.manifestDigest.hex, firstDigestHex);
      for (const rel of files) {
        assert.deepEqual(readFileSync(join(outDir, rel)), readFileSync(join(outAgain, rel)), rel);
      }

      const verified = await verifyCampaignSnapshot({ bundleDir: outDir, receiptSigningSecret: TEST_HMAC_SECRET });
      assert.equal(verified.manifestDigest.hex, firstDigestHex);
      assert.equal(verified.individualCount, 5);
      assert.equal(verified.receiptCount, 2);
      assert.equal(verified.blobCount, 7);
    } finally {
      await seeded.store.close();
    }

    // Import onto a host whose monotonic clock is far below the exporter's
    const stateDir = join(tempDir, 'state');
    const importClock = makeSteppingClock(LOW_MONO_MS);
    const imported = await importCampaignSnapshot({
      bundleDir: outDir,
      stateDir,
      receiptSigningSecret: TEST_HMAC_SECRET,
      clock: importClock,
    });
    assert.equal(imported.campaignId, seeded.campaignId);
    assert.equal(imported.snapshotDigest.hex, firstDigestHex);
    assert.equal(imported.individualCount, 5);
    assert.equal(imported.receiptCount, 2);
    assert.deepEqual(readdirSync(stateDir).sort(), [CAMPAIGN_SQLITE_FILENAME, 'cas']);

    const resumed = await EvolutionCampaignStore.open({ campaignRoot: stateDir, createIfMissing: false, clock: importClock });
    try {
      const meta = await resumed.getMeta();
      assert.equal(meta.fenceEpoch, 1);
      assert.equal(meta.leaseId, null);
      assert.ok(meta.createdMonotonicMs > LOW_MONO_MS && meta.createdMonotonicMs < LOW_MONO_MS + 1_000, 'fresh clock basis from this host');
      const provenance = await resumed.getSnapshotProvenance(seeded.campaignId);
      assert.equal(provenance?.snapshotDigest.hex, firstDigestHex);

      const individuals = await resumed.listIndividuals(seeded.campaignId);
      assert.equal(individuals.length, 5);
      for (const source of seeded.source.individuals) {
        const copy = individuals.find(i => i.individualId === source.individualId)!;
        const sourceRest = omit(omit(source, 'createdAtWallMs'), 'verdictReceiptCasDigest');
        const copyRest = omit(omit(copy, 'createdAtWallMs'), 'verdictReceiptCasDigest');
        assert.deepEqual(copyRest, sourceRest, source.individualId);
        // Only approved receipts travel: the stored denied verdict of ind-fail-2 imports as null.
        const expectedReceipt = source.individualId === 'ind-fail-2' ? null : source.verdictReceiptCasDigest?.hex ?? null;
        assert.equal(copy.verdictReceiptCasDigest?.hex ?? null, expectedReceipt, source.individualId);
      }
      assert.deepEqual(await resumed.listIslands(seeded.campaignId), seeded.source.islands);
      assert.deepEqual(await resumed.listLineageEdges(seeded.campaignId), seeded.source.lineage);
      assert.deepEqual(await resumed.listModelBanditArms(seeded.campaignId), seeded.source.bandit);
      assert.deepEqual(await resumed.listTeamConfigs(seeded.campaignId), seeded.source.teamConfigs);
      const scratchpads = await resumed.listScratchpadSnapshots(seeded.campaignId);
      assert.deepEqual(scratchpads.map(s => omit(s, 'createdAtWallMs')), seeded.source.scratchpads.map(s => omit(s, 'createdAtWallMs')));
      const campaign = await resumed.getCampaign(seeded.campaignId);
      assert.equal(campaign?.status, 'paused');
      assert.equal(campaign?.evaluationsUsed, 4);
      assert.equal(campaign?.preemptionsCount, 1);
      assert.equal(campaign?.currentGeneration, 1);
      assert.equal(campaign?.manifestDigest.hex, makeDigest(SINGLE_TARGET_CAMPAIGN_YAML).hex);
      assert.equal((await resumed.getIslandNicheElites(seeded.campaignId, 0)).size, 2);

      // CAS content needed to continue and to export a bundle again
      assert.deepEqual(await resumed.readCasBlob(seeded.cubinDigest.hex), KERNEL_CUBIN_BYTES);
      assert.deepEqual(await resumed.readCasBlob(seeded.patchDigest.hex), PATCH_JSON_BYTES);
      assert.deepEqual(await resumed.readCasBlob(seeded.scratchpadDigest.hex), SCRATCHPAD_MD_BYTES);
      assert.deepEqual(await resumed.readCasBlob(sha256Hex(seeded.receiptBytes.get('ind-win-1')!)), seeded.receiptBytes.get('ind-win-1'));
      // The restored CAS supports a bundle export whose manifest names the imported individuals
      const bundle = await exportEvolutionBundle({
        store: resumed,
        campaignId: seeded.campaignId,
        outputDir: join(tempDir, 'bundle-after-import'),
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.deepEqual(bundle.exportedIndividualIds, ['ind-win-1', 'ind-win-2']);

      // Continue the campaign under a new lease: no EVOLUTION_CLOCK_DRIFT.
      const lease = await resumed.acquireLease('resume-owner');
      assert.equal(lease.fenceEpoch, 2);
      await resumed.recordIndividual(lease, {
        individualId: 'ind-win-3',
        campaignId: seeded.campaignId,
        islandId: 0,
        generation: 2,
        bucketId: null,
        teamConfigId: individuals.find(i => i.individualId === 'ind-win-2')!.teamConfigId,
        modelId: 'model-b',
        trackId: 'cute',
        mutationKind: 'diff_tune',
        status: 'passed',
        failureReason: null,
        nicheKey: 'bound_pipeline=l2',
        paretoRank: 1,
        crowdingDistance: 0.25,
        scalarFitness: 0.95,
        codeSliceCasDigest: (await resumed.writeCasBlob('// ind-win-3\n')).digest,
        evidenceDigest: null,
        verdictReceiptCasDigest: null,
        outputArtifacts: [],
        metrics: { latency_us_p50: 40, goodput_rps: 2600 },
        lineageEdges: [{ campaignId: seeded.campaignId, childIndividualId: 'ind-win-3', parentIndividualId: 'ind-win-2', role: 'primary', sourceIslandId: 0, createdGeneration: 2 }],
      });
      await resumed.updateParetoRanks(lease, seeded.campaignId, [{ individualId: 'ind-win-3', paretoRank: 1, crowdingDistance: 0.25 }]);
      await resumed.recordModelBanditReward(lease, { campaignId: seeded.campaignId, modelId: 'model-b', reward: 0.9, generation: 2 });
      const synth = await synthesizeCampaignScratchpad({ store: resumed, lease, campaignId: seeded.campaignId, generation: 2 });
      assert.ok(synth.content.length > 0);
      await resumed.releaseLease(lease);
      assert.equal((await resumed.getCampaign(seeded.campaignId))?.evaluationsUsed, 5);

      // A re-export names the imported snapshot as parentDigest
      const reexported = await writeCampaignSnapshot({
        store: resumed,
        campaignId: seeded.campaignId,
        outDir: join(tempDir, 'snapshot-2'),
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(reexported.parentDigest?.hex, firstDigestHex);
      const manifest2 = JSON.parse(readFileSync(join(tempDir, 'snapshot-2', 'manifest.json'), 'utf8')) as CampaignSnapshotManifestV1;
      assert.equal(manifest2.parentDigest?.hex, firstDigestHex);
      assert.deepEqual(manifest2.generations, { min: 0, max: 2 });
      assert.equal(manifest2.members.some(m => m.path === 'receipts/ind-win-3.verdict.json'), false);
      const verified2 = await verifyCampaignSnapshot({ bundleDir: join(tempDir, 'snapshot-2'), receiptSigningSecret: TEST_HMAC_SECRET });
      assert.equal(verified2.individualCount, 6);

      // A caller-supplied parentDigest must agree with the store's snapshot_provenance
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: resumed,
          campaignId: seeded.campaignId,
          outDir: join(tempDir, 'snapshot-conflict'),
          parentDigest: makeDigest('other'),
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'EVOLUTION_CONFLICT',
      );
      assert.equal(existsSync(join(tempDir, 'snapshot-conflict')), false);
    } finally {
      await resumed.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: a tampered receipt or member fails verification and import', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-tamper-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const snapshotDir = join(tempDir, 'snapshot');
    let firstDigestHex = '';
    try {
      const written = await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: snapshotDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      firstDigestHex = written.manifestDigest.hex;
    } finally {
      await seeded.store.close();
    }
    const verifyOptions: VerifyCampaignSnapshotOptions = { bundleDir: snapshotDir, receiptSigningSecret: TEST_HMAC_SECRET };

    // Tampered receipt (same length, still valid JSON): member digest mismatch
    const receiptPath = join(snapshotDir, 'receipts', 'ind-win-1.verdict.json');
    const originalReceipt = readFileSync(receiptPath);
    const tamperedReceipt = Buffer.from(originalReceipt.toString('utf8').replace('NVIDIA H100', 'NVIDIA H1O0'), 'utf8');
    assert.equal(tamperedReceipt.byteLength, originalReceipt.byteLength);
    writeFileSync(receiptPath, tamperedReceipt);
    await assertEvolutionErrorAsync(() => verifyCampaignSnapshot(verifyOptions), 'ARTIFACT_INVALID');
    await assertEvolutionErrorAsync(
      () => importCampaignSnapshot({ ...verifyOptions, stateDir: join(tempDir, 'state-a'), clock: makeSteppingClock(LOW_MONO_MS) }),
      'ARTIFACT_INVALID',
    );
    assert.equal(existsSync(join(tempDir, 'state-a')), false, 'a failed import leaves no state directory behind');

    // Tampered receipt with every digest that names it updated to match: only the HMAC can refuse it
    const manifestPath = join(snapshotDir, 'manifest.json');
    const originalManifest = readFileSync(manifestPath);
    const individualsPath = join(snapshotDir, 'individuals.jsonl');
    const originalIndividuals = readFileSync(individualsPath, 'utf8');
    const originalReceiptHex = sha256Hex(originalReceipt);
    assert.ok(originalIndividuals.includes(`"receipt":{"algorithm":"sha256","hex":"${originalReceiptHex}"}`));
    const tamperedIndividuals = originalIndividuals.replace(originalReceiptHex, sha256Hex(tamperedReceipt));
    writeFileSync(individualsPath, tamperedIndividuals);
    const manifest = JSON.parse(originalManifest.toString('utf8')) as { members: { path: string; digest: Digest }[] };
    manifest.members.find(m => m.path === 'receipts/ind-win-1.verdict.json')!.digest = { algorithm: 'sha256', hex: sha256Hex(tamperedReceipt) };
    manifest.members.find(m => m.path === 'individuals.jsonl')!.digest = { algorithm: 'sha256', hex: sha256Hex(tamperedIndividuals) };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const hmacFailure = await assertEvolutionErrorAsync(() => verifyCampaignSnapshot(verifyOptions), 'EXPORT_UNVERIFIED_FORBIDDEN');
    assert.match(hmacFailure.message, /ind-win-1/);
    await assertEvolutionErrorAsync(
      () => importCampaignSnapshot({ ...verifyOptions, stateDir: join(tempDir, 'state-hmac'), clock: makeSteppingClock(LOW_MONO_MS) }),
      'EXPORT_UNVERIFIED_FORBIDDEN',
    );

    // Restore the receipt, individuals, and manifest, then tamper a search-state member
    writeFileSync(receiptPath, originalReceipt);
    writeFileSync(manifestPath, originalManifest);
    writeFileSync(individualsPath, originalIndividuals);
    assert.ok(originalIndividuals.includes('"status":"passed"'));
    writeFileSync(individualsPath, originalIndividuals.replace('"status":"passed"', '"status":"failed"'));
    await assertEvolutionErrorAsync(() => verifyCampaignSnapshot(verifyOptions), 'ARTIFACT_INVALID');
    await assertEvolutionErrorAsync(
      () => importCampaignSnapshot({ ...verifyOptions, stateDir: join(tempDir, 'state-b'), clock: makeSteppingClock(LOW_MONO_MS) }),
      'ARTIFACT_INVALID',
    );

    // Restore everything: the snapshot verifies again, so the failures above were the only defects
    writeFileSync(individualsPath, originalIndividuals);
    const restored = await verifyCampaignSnapshot(verifyOptions);
    assert.equal(restored.manifestDigest.hex, firstDigestHex);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: synthetic_fixture receipts need the flag, receipts need a secret, and a conflicting parentDigest is refused', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-gates-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, {
      clock: makeSteppingClock(HIGH_MONO_MS),
      winReceipt: individualId => ({ operationId: `op-${individualId}`, probeKind: 'synthetic_fixture' }),
    });
    try {
      const base = { store: seeded.store, campaignId: seeded.campaignId, outDir: join(tempDir, 'snapshot') };
      const synthetic = await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({ ...base, receiptSigningSecret: TEST_HMAC_SECRET }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      assert.match(synthetic.message, /synthetic_fixture/);
      assert.equal(existsSync(base.outDir), false);
      await writeCampaignSnapshot({ ...base, allowSyntheticProbe: true, receiptSigningSecret: TEST_HMAC_SECRET });
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: base.outDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      const verified = await verifyCampaignSnapshot({ bundleDir: base.outDir, allowSyntheticProbe: true, receiptSigningSecret: TEST_HMAC_SECRET });
      assert.equal(verified.receiptCount, 2);

      // A receipt-bearing snapshot cannot be written or verified without a signing secret
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({ ...base, outDir: join(tempDir, 'snapshot-nosecret'), allowSyntheticProbe: true }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      assert.equal(existsSync(join(tempDir, 'snapshot-nosecret')), false);
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: base.outDir, allowSyntheticProbe: true }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );

    } finally {
      await seeded.store.close();
    }

    // An explicit parentDigest is recorded when the store has no provenance yet
    const parentDigest = makeDigest('parent-snapshot');
    const firstRoot = join(tempDir, 'campaign-parent');
    const first = await seedSnapshotCampaign(firstRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      const written = await writeCampaignSnapshot({
        store: first.store,
        campaignId: first.campaignId,
        outDir: join(tempDir, 'snapshot-parent'),
        parentDigest,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(written.parentDigest?.hex, parentDigest.hex);
      const manifest = JSON.parse(readFileSync(join(tempDir, 'snapshot-parent', 'manifest.json'), 'utf8')) as CampaignSnapshotManifestV1;
      assert.equal(manifest.parentDigest?.hex, parentDigest.hex);
      assert.equal((await first.store.getSnapshotProvenance(first.campaignId)) ?? null, null, 'exporting does not record provenance');
    } finally {
      await first.store.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: import refuses a non-empty state directory without touching it and accepts an empty one', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-nonempty-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: join(tempDir, 'snapshot'),
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }
    const bundleDir = join(tempDir, 'snapshot');
    const importOptions = { bundleDir, receiptSigningSecret: TEST_HMAC_SECRET, clock: makeSteppingClock(LOW_MONO_MS) };

    const occupied = join(tempDir, 'state-occupied');
    mkdirSync(occupied);
    writeFileSync(join(occupied, 'notes.txt'), 'keep me');
    await assertEvolutionErrorAsync(() => importCampaignSnapshot({ ...importOptions, stateDir: occupied }), 'EVOLUTION_CONFLICT');
    assert.deepEqual(readdirSync(occupied), ['notes.txt']);

    const existing = join(tempDir, 'state-existing');
    const existingStore = await EvolutionCampaignStore.open({ campaignRoot: existing, clock: makeSteppingClock(LOW_MONO_MS) });
    await existingStore.close();
    await assertEvolutionErrorAsync(() => importCampaignSnapshot({ ...importOptions, stateDir: existing }), 'EVOLUTION_CONFLICT');
    assert.deepEqual(readdirSync(existing).sort(), [CAMPAIGN_SQLITE_FILENAME, 'cas']);

    const empty = join(tempDir, 'state-empty');
    mkdirSync(empty);
    const imported = await importCampaignSnapshot({ ...importOptions, stateDir: empty });
    assert.equal(imported.stateDir, empty);
    assert.deepEqual(readdirSync(empty).sort(), [CAMPAIGN_SQLITE_FILENAME, 'cas']);

    // A store created before campaign snapshots existed gains snapshot_provenance on reopen
    const legacyRoot = join(tempDir, 'legacy');
    const legacy = await EvolutionCampaignStore.open({ campaignRoot: legacyRoot, clock: makeSteppingClock(LOW_MONO_MS) });
    const campaign = await legacy.getCampaign('camp-snap-1');
    await legacy.close();
    assert.equal(campaign, null);
    const raw = new DatabaseSync(join(legacyRoot, CAMPAIGN_SQLITE_FILENAME));
    raw.exec('DROP TABLE snapshot_provenance;');
    raw.close();
    const migrated = await EvolutionCampaignStore.open({ campaignRoot: legacyRoot, createIfMissing: false, clock: makeSteppingClock(LOW_MONO_MS) });
    try {
      assert.ok((await migrated.inspectPragmas()).tables.includes('snapshot_provenance'));
      assert.equal(await migrated.getSnapshotProvenance('camp-snap-1'), null);
    } finally {
      await migrated.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: SecretScrubber rejects secrets on export, verify, and import across scratchpads and textual blobs', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-secrets-'));
  try {
    const customSecret = 'my-snapshot-custom-secret-value-998877';
    const customScrubber = new SecretScrubber();
    customScrubber.register(customSecret);

    // 1. Secret in scratchpad markdown is refused on writeCampaignSnapshot
    const scratchpadRoot = join(tempDir, 'camp-scratchpad-secret');
    const seededScratchpad = await seedSnapshotCampaign(scratchpadRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      const lease = await seededScratchpad.store.acquireLease('secret-scratchpad-owner');
      const leakBytes = Buffer.from('# Scratchpad\nleaked token ghp_1234567890abcdefghijklmnopqrstuvwxyz\n', 'utf8');
      const leakCas = await seededScratchpad.store.writeCasBlob(leakBytes);
      await seededScratchpad.store.recordScratchpadSnapshot(lease, {
        snapshotId: 'snap-leak',
        campaignId: seededScratchpad.campaignId,
        generation: 2,
        casDigest: leakCas.digest,
        byteLength: leakCas.byteLength,
        casRelPath: leakCas.casRelPath,
        topGainsCount: 0,
        failurePatternsCount: 1,
      });
      await seededScratchpad.store.releaseLease(lease);

      const outLeak = join(tempDir, 'out-scratchpad-leak');
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: seededScratchpad.store,
          campaignId: seededScratchpad.campaignId,
          outDir: outLeak,
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'SECRET_LEAK_DETECTED',
      );
      assert.equal(existsSync(outLeak), false);
    } finally {
      await seededScratchpad.store.close();
    }

    // 2. Secret in codeSliceCasDigest blob is refused on writeCampaignSnapshot
    const codeRoot = join(tempDir, 'camp-code-secret');
    const seededCode = await seedSnapshotCampaign(codeRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      const lease = await seededCode.store.acquireLease('secret-code-owner');
      const leakCode = await seededCode.store.writeCasBlob(`// token=${customSecret}\n`);
      await seededCode.store.recordIndividual(lease, {
        individualId: 'ind-code-leak',
        campaignId: seededCode.campaignId,
        islandId: 0,
        generation: 2,
        bucketId: null,
        teamConfigId: seededCode.source.islands[0]!.activeTeamConfigId,
        modelId: 'model-a',
        trackId: 'cute',
        mutationKind: 'diff_tune',
        status: 'failed',
        failureReason: 'RUN_FAILED',
        nicheKey: null,
        paretoRank: null,
        crowdingDistance: null,
        scalarFitness: null,
        codeSliceCasDigest: leakCode.digest,
        evidenceDigest: null,
        verdictReceiptCasDigest: null,
        outputArtifacts: [],
        metrics: {},
      });
      await seededCode.store.releaseLease(lease);

      // Default scrubber allows the custom token to export so we can also test verify/import refusal with customScrubber
      const outWithCustom = join(tempDir, 'snapshot-with-custom');
      await writeCampaignSnapshot({
        store: seededCode.store,
        campaignId: seededCode.campaignId,
        outDir: outWithCustom,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });

      // Export with customScrubber refuses the textual code blob
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: seededCode.store,
          campaignId: seededCode.campaignId,
          outDir: join(tempDir, 'out-code-leak'),
          receiptSigningSecret: TEST_HMAC_SECRET,
          scrubber: customScrubber,
        }),
        'SECRET_LEAK_DETECTED',
      );

      // Verify & import with customScrubber refuse the textual code blob
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({
          bundleDir: outWithCustom,
          receiptSigningSecret: TEST_HMAC_SECRET,
          scrubber: customScrubber,
        }),
        'SECRET_LEAK_DETECTED',
      );
      await assertEvolutionErrorAsync(
        () => importCampaignSnapshot({
          bundleDir: outWithCustom,
          stateDir: join(tempDir, 'state-code-leak'),
          receiptSigningSecret: TEST_HMAC_SECRET,
          scrubber: customScrubber,
          clock: makeSteppingClock(LOW_MONO_MS),
        }),
        'SECRET_LEAK_DETECTED',
      );
      assert.equal(existsSync(join(tempDir, 'state-code-leak')), false);
    } finally {
      await seededCode.store.close();
    }

    // 3. Secret injected into scratchpad/*.md in a snapshot bundle is refused on verify/import
    const cleanRoot = join(tempDir, 'camp-clean-for-tamper');
    const clean = await seedSnapshotCampaign(cleanRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const bundleDir = join(tempDir, 'snapshot-clean');
    try {
      await writeCampaignSnapshot({
        store: clean.store,
        campaignId: clean.campaignId,
        outDir: bundleDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await clean.store.close();
    }

    const leakScratchBytes = Buffer.from('# Tampered\nghp_1234567890abcdefghijklmnopqrstuvwxyz\n', 'utf8');
    const leakScratchHex = sha256Hex(leakScratchBytes);
    const oldScratchPath = `scratchpad/${clean.scratchpadDigest.hex}.md`;
    const newScratchPath = `scratchpad/${leakScratchHex}.md`;
    unlinkSync(join(bundleDir, oldScratchPath));
    const scratchIndex = readJsonlMember(bundleDir, 'scratchpad.jsonl').map(row => ({
      ...row,
      casDigest: { algorithm: 'sha256', hex: leakScratchHex },
      byteLength: leakScratchBytes.byteLength,
    }));
    const manifestObj = JSON.parse(readFileSync(join(bundleDir, 'manifest.json'), 'utf8')) as {
      members: Array<{ path: string; digest: Digest; byteLength: number; mediaType?: string }>;
    };
    manifestObj.members = manifestObj.members.filter(m => m.path !== oldScratchPath);
    writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify(manifestObj));
    rewriteManifestMember(bundleDir, newScratchPath, leakScratchBytes, 'text/markdown');
    rewriteManifestMember(bundleDir, 'scratchpad.jsonl', `${scratchIndex.map(r => JSON.stringify(r)).join('\n')}\n`);

    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'SECRET_LEAK_DETECTED',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: >512 manifest members and negative scalarFitness round-trip export, verify, and import', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-scale-negfit-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const store = await EvolutionCampaignStore.open({ campaignRoot, clock: makeSteppingClock(HIGH_MONO_MS) });
    const campaignId = 'camp-scale-1';
    const outDir = join(tempDir, 'snapshot');
    try {
      const lease = await store.acquireLease('scale-owner');
      const bigYaml = SINGLE_TARGET_CAMPAIGN_YAML.replace('maxEvaluations: 40', 'maxEvaluations: 600');
      const manifest = parseEvolutionCampaignDocument(bigYaml);
      await store.createCampaign(lease, {
        campaignId,
        manifest,
        manifestDigest: makeDigest(bigYaml),
        baseRevision: 'c'.repeat(40),
        lockHash: makeDigest('lock-scale-1'),
        modelIds: ['model-a'],
      });
      const islands = await store.listIslands(campaignId);
      const team0 = islands[0]!.activeTeamConfigId;

      // Record 520 individuals with distinct code slices -> 527 manifest members (>512), including negative scalarFitness
      for (let i = 0; i < 520; i++) {
        const codeCas = await store.writeCasBlob(`// candidate ${i}\n`);
        await store.recordIndividual(lease, {
          individualId: `ind-${String(i).padStart(4, '0')}`,
          campaignId,
          islandId: 0,
          generation: Math.floor(i / 100),
          bucketId: null,
          teamConfigId: team0,
          modelId: 'model-a',
          trackId: 'cute',
          mutationKind: i === 0 ? 'baseline' : 'diff_tune',
          status: 'passed',
          failureReason: null,
          nicheKey: 'bound_pipeline=hbm',
          paretoRank: 1,
          crowdingDistance: i === 0 ? Number.POSITIVE_INFINITY : 0.25,
          scalarFitness: i === 0 ? -42.5 : -0.5 * (i + 1),
          codeSliceCasDigest: codeCas.digest,
          evidenceDigest: null,
          verdictReceiptCasDigest: null,
          outputArtifacts: [],
          metrics: { latency_us_p50: 40 + i, goodput_rps: 2000 },
        });
      }
      await store.releaseLease(lease);

      const written = await writeCampaignSnapshot({ store, campaignId, outDir });
      assert.equal(written.individualCount, 520);
      assert.equal(written.blobCount, 520);

      const verified = await verifyCampaignSnapshot({ bundleDir: outDir });
      assert.ok(verified.manifest.members.length >= 527);
      assert.equal(verified.manifestDigest.hex, written.manifestDigest.hex);
    } finally {
      await store.close();
    }

    const stateDir = join(tempDir, 'state');
    const importClock = makeSteppingClock(LOW_MONO_MS);
    const imported = await importCampaignSnapshot({
      bundleDir: outDir,
      stateDir,
      clock: importClock,
    });
    assert.equal(imported.individualCount, 520);
    assert.equal(imported.blobCount, 520);

    const resumed = await EvolutionCampaignStore.open({ campaignRoot: stateDir, createIfMissing: false, clock: importClock });
    try {
      const ind0 = await resumed.getIndividual('ind-0000');
      assert.equal(ind0?.scalarFitness, -42.5);
      const ind519 = await resumed.getIndividual('ind-0519');
      assert.equal(ind519?.scalarFitness, -260);
    } finally {
      await resumed.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: rejects tampered individual metrics, unreceipted hardwareProvenance, and unreferenced manifest members', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-binding-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const cleanBundle = join(tempDir, 'snapshot-clean');
    try {
      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: cleanBundle,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }

    // 1. Tampered metrics on receipt-bearing individual with updated manifest digest is rejected
    const tamperMetricsDir = join(tempDir, 'tamper-metrics');
    cpSync(cleanBundle, tamperMetricsDir, { recursive: true });
    const rows1 = readJsonlMember(tamperMetricsDir, 'individuals.jsonl').map(r =>
      r['individualId'] === 'ind-win-1'
        ? { ...r, metrics: { latency_us_p50: 1.0, goodput_rps: 999_999 } }
        : r,
    );
    rewriteManifestMember(tamperMetricsDir, 'individuals.jsonl', `${rows1.map(r => JSON.stringify(r)).join('\n')}\n`);
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: tamperMetricsDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );

    // 2. Non-passed status on receipt-bearing individual with updated manifest digest is rejected
    const tamperStatusDir = join(tempDir, 'tamper-status');
    cpSync(cleanBundle, tamperStatusDir, { recursive: true });
    const rowsStatus = readJsonlMember(tamperStatusDir, 'individuals.jsonl').map(r =>
      r['individualId'] === 'ind-win-1'
        ? { ...r, status: 'failed' }
        : r,
    );
    rewriteManifestMember(tamperStatusDir, 'individuals.jsonl', `${rowsStatus.map(r => JSON.stringify(r)).join('\n')}\n`);
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: tamperStatusDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );

    // 3. Unreceipted individual (receipt: null) declaring hardwareProvenance is rejected
    const smuggleProvDir = join(tempDir, 'smuggle-provenance');
    cpSync(cleanBundle, smuggleProvDir, { recursive: true });
    const rows2 = readJsonlMember(smuggleProvDir, 'individuals.jsonl').map(r =>
      r['individualId'] === 'ind-fail-1'
        ? { ...r, hardwareProvenance: makeProvenance({ probeKind: 'synthetic_fixture', isolation: 'host_attested' }) }
        : r,
    );
    rewriteManifestMember(smuggleProvDir, 'individuals.jsonl', `${rows2.map(r => JSON.stringify(r)).join('\n')}\n`);
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: smuggleProvDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );

    // 4. Unreferenced blob listed in manifest.json is rejected
    const unrefBlobDir = join(tempDir, 'unref-blob');
    cpSync(cleanBundle, unrefBlobDir, { recursive: true });
    const rogueBlob = Buffer.from('rogue-unreferenced-payload\n', 'utf8');
    rewriteManifestMember(unrefBlobDir, `blobs/sha256/${sha256Hex(rogueBlob)}`, rogueBlob, 'application/octet-stream');
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: unrefBlobDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );

    // 5. Unreferenced receipt listed in manifest.json is rejected
    const unrefReceiptDir = join(tempDir, 'unref-receipt');
    cpSync(cleanBundle, unrefReceiptDir, { recursive: true });
    rewriteManifestMember(unrefReceiptDir, 'receipts/ind-rogue.verdict.json', '{"status":"denied"}\n', 'application/vnd.loopwright.benchmark-verdict.v1+json');
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: unrefReceiptDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: topological team_configs import handles out-of-order same-generation child IDs and rejects parent cycles', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-team-topo-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const bundleDir = join(tempDir, 'snapshot');
    try {
      const lease = await seeded.store.acquireLease('topo-owner');
      const baseTeam0 = seeded.source.islands[0]!.activeTeamConfigId;
      // Same generation (gen 2), where child ID ('team-alpha-child') sorts alphabetically BEFORE parent ID ('team-zeta-parent')
      await seeded.store.createTrialTeamConfig(lease, {
        teamConfigId: 'team-zeta-parent',
        campaignId: seeded.campaignId,
        islandId: 0,
        parentTeamConfigId: baseTeam0,
        createdGeneration: 2,
        trialBudgetGenerations: 2,
        diagnosis: { summary: 'parent team', plateauCategory: 'other', rationale: 'parent rationale' },
        patchCasDigest: seeded.patchDigest,
      });
      await seeded.store.createTrialTeamConfig(lease, {
        teamConfigId: 'team-alpha-child',
        campaignId: seeded.campaignId,
        islandId: 0,
        parentTeamConfigId: 'team-zeta-parent',
        createdGeneration: 2,
        trialBudgetGenerations: 2,
        diagnosis: { summary: 'child team', plateauCategory: 'other', rationale: 'child rationale' },
        patchCasDigest: seeded.patchDigest,
      });
      await seeded.store.releaseLease(lease);

      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: bundleDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }

    // Export -> verify -> import succeeds despite child ID < parent ID in the same generation
    const stateDir = join(tempDir, 'state-ok');
    const importClock = makeSteppingClock(LOW_MONO_MS);
    const imported = await importCampaignSnapshot({
      bundleDir,
      stateDir,
      receiptSigningSecret: TEST_HMAC_SECRET,
      clock: importClock,
    });
    assert.equal(imported.campaignId, seeded.campaignId);
    const resumed = await EvolutionCampaignStore.open({ campaignRoot: stateDir, createIfMissing: false, clock: importClock });
    try {
      const teams = await resumed.listTeamConfigs(seeded.campaignId);
      assert.equal(teams.find(t => t.teamConfigId === 'team-alpha-child')?.parentTeamConfigId, 'team-zeta-parent');
    } finally {
      await resumed.close();
    }

    // Parent cycle in team_configs.jsonl is rejected on verifyCampaignSnapshot
    const cycleDir = join(tempDir, 'snapshot-cycle');
    cpSync(bundleDir, cycleDir, { recursive: true });
    const cyclicRows = readJsonlMember(cycleDir, 'team_configs.jsonl').map(r =>
      r['teamConfigId'] === 'team-zeta-parent'
        ? { ...r, parentTeamConfigId: 'team-alpha-child' }
        : r,
    );
    rewriteManifestMember(cycleDir, 'team_configs.jsonl', `${cyclicRows.map(r => JSON.stringify(r)).join('\n')}\n`);
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: cycleDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );

    // Direct store.importCampaignState also rejects a parent cycle with EVOLUTION_SCHEMA_INVALID
    const directRoot = join(tempDir, 'direct-cycle-store');
    const directStore = await EvolutionCampaignStore.open({ campaignRoot: directRoot, clock: makeSteppingClock(LOW_MONO_MS) });
    try {
      const lease = await directStore.acquireLease('direct-cycle');
      const manifest = parseEvolutionCampaignDocument(SINGLE_TARGET_CAMPAIGN_YAML);
      await assertEvolutionErrorAsync(
        () => directStore.importCampaignState(lease, {
          campaign: {
            campaignId: 'camp-cycle',
            name: manifest.metadata.name,
            status: 'paused',
            stagePhase: 'single-target',
            activeBucketId: null,
            manifest,
            manifestDigest: makeDigest(SINGLE_TARGET_CAMPAIGN_YAML),
            baseRevision: 'a'.repeat(40),
            lockHash: makeDigest('lock-cycle'),
            driverConstraint: null,
            currentGeneration: 0,
            evaluationsUsed: 0,
            preemptionsCount: 0,
          },
          islands: [],
          teamConfigs: [
            {
              teamConfigId: 'team-a',
              campaignId: 'camp-cycle',
              islandId: 0,
              parentTeamConfigId: 'team-b',
              createdGeneration: 0,
              status: 'trial',
              trialBudgetGenerations: 2,
              trialUsedGenerations: 0,
              diagnosis: null,
              patchCasDigest: null,
              paretoAdvances: 0,
              nicheDiscoveries: 0,
            },
            {
              teamConfigId: 'team-b',
              campaignId: 'camp-cycle',
              islandId: 0,
              parentTeamConfigId: 'team-a',
              createdGeneration: 0,
              status: 'trial',
              trialBudgetGenerations: 2,
              trialUsedGenerations: 0,
              diagnosis: null,
              patchCasDigest: null,
              paretoAdvances: 0,
              nicheDiscoveries: 0,
            },
          ],
          individuals: [],
          lineageEdges: [],
          modelBanditArms: [],
          scratchpadSnapshots: [],
          snapshotDigest: makeDigest('snap-cycle'),
        }),
        'EVOLUTION_SCHEMA_INVALID',
      );
      await directStore.releaseLease(lease);
    } finally {
      await directStore.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot & bundle: host_attested refusal/opt-in across snapshot APIs and mixed isolation refusal in bundle export', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-host-attested-'));
  try {
    const attestedRoot = join(tempDir, 'camp-attested');
    const attested = await seedSnapshotCampaign(attestedRoot, {
      clock: makeSteppingClock(HIGH_MONO_MS),
      winReceipt: individualId => ({ operationId: `op-${individualId}`, isolation: 'host_attested' }),
    });
    const outDir = join(tempDir, 'snapshot-attested');
    try {
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: attested.store,
          campaignId: attested.campaignId,
          outDir,
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      assert.equal(existsSync(outDir), false);

      const written = await writeCampaignSnapshot({
        store: attested.store,
        campaignId: attested.campaignId,
        outDir,
        allowHostAttested: true,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(written.receiptCount, 2);

      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: outDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      const verified = await verifyCampaignSnapshot({
        bundleDir: outDir,
        allowHostAttested: true,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
      assert.equal(verified.receiptCount, 2);

      await assertEvolutionErrorAsync(
        () => importCampaignSnapshot({
          bundleDir: outDir,
          stateDir: join(tempDir, 'state-refused'),
          receiptSigningSecret: TEST_HMAC_SECRET,
          clock: makeSteppingClock(LOW_MONO_MS),
        }),
        'EXPORT_UNVERIFIED_FORBIDDEN',
      );
      assert.equal(existsSync(join(tempDir, 'state-refused')), false);

      const imported = await importCampaignSnapshot({
        bundleDir: outDir,
        stateDir: join(tempDir, 'state-allowed'),
        allowHostAttested: true,
        receiptSigningSecret: TEST_HMAC_SECRET,
        clock: makeSteppingClock(LOW_MONO_MS),
      });
      assert.equal(imported.receiptCount, 2);
    } finally {
      await attested.store.close();
    }

    // Mixing docker and host_attested receipts in a single bundle export is refused
    const mixedRoot = join(tempDir, 'camp-mixed-isolation');
    const mixed = await seedSnapshotCampaign(mixedRoot, {
      clock: makeSteppingClock(HIGH_MONO_MS),
      winReceipt: individualId => ({
        operationId: `op-${individualId}`,
        isolation: individualId === 'ind-win-1' ? 'docker' : 'host_attested',
      }),
    });
    try {
      await assertEvolutionErrorAsync(
        () => exportEvolutionBundle({
          store: mixed.store,
          campaignId: mixed.campaignId,
          outputDir: join(tempDir, 'bundle-mixed'),
          allowHostAttested: true,
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'ARTIFACT_INVALID',
      );
    } finally {
      await mixed.store.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: symlink refusal on outDir, bundleDir, stateDir, and snapshot members', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-symlink-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const bundleDir = join(tempDir, 'snapshot-real');
    try {
      const realOut = join(tempDir, 'real-out');
      mkdirSync(realOut);
      const outLink = join(tempDir, 'out-link');
      symlinkSync(realOut, outLink);
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: seeded.store,
          campaignId: seeded.campaignId,
          outDir: outLink,
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'EVOLUTION_SYMLINK_FORBIDDEN',
      );

      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: bundleDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }

    const bundleLink = join(tempDir, 'bundle-link');
    symlinkSync(bundleDir, bundleLink);
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: bundleLink, receiptSigningSecret: TEST_HMAC_SECRET }),
      'EVOLUTION_SYMLINK_FORBIDDEN',
    );

    const realState = join(tempDir, 'real-state');
    mkdirSync(realState);
    const stateLink = join(tempDir, 'state-link');
    symlinkSync(realState, stateLink);
    await assertEvolutionErrorAsync(
      () => importCampaignSnapshot({
        bundleDir,
        stateDir: stateLink,
        receiptSigningSecret: TEST_HMAC_SECRET,
        clock: makeSteppingClock(LOW_MONO_MS),
      }),
      'EVOLUTION_SYMLINK_FORBIDDEN',
    );

    // Symlinked snapshot member (manifest.json and campaign.json)
    const memberSymlinkDir = join(tempDir, 'snapshot-member-symlink');
    cpSync(bundleDir, memberSymlinkDir, { recursive: true });
    const outsideCampaign = join(tempDir, 'outside-campaign.json');
    writeFileSync(outsideCampaign, readFileSync(join(memberSymlinkDir, 'campaign.json')));
    unlinkSync(join(memberSymlinkDir, 'campaign.json'));
    symlinkSync(outsideCampaign, join(memberSymlinkDir, 'campaign.json'));
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: memberSymlinkDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'EVOLUTION_SYMLINK_FORBIDDEN',
    );

    const manifestSymlinkDir = join(tempDir, 'snapshot-manifest-symlink');
    cpSync(bundleDir, manifestSymlinkDir, { recursive: true });
    const outsideManifest = join(tempDir, 'outside-manifest.json');
    writeFileSync(outsideManifest, readFileSync(join(manifestSymlinkDir, 'manifest.json')));
    unlinkSync(join(manifestSymlinkDir, 'manifest.json'));
    symlinkSync(outsideManifest, join(manifestSymlinkDir, 'manifest.json'));
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: manifestSymlinkDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'EVOLUTION_SYMLINK_FORBIDDEN',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: prototype-pollution keys and forbidden modelId labels are rejected in snapshot JSON and JSONL', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-proto-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const cleanBundle = join(tempDir, 'snapshot-clean');
    try {
      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: cleanBundle,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }

    for (const badKey of ['__proto__', 'constructor', 'prototype']) {
      // 1. Forbidden key in manifest.json
      const badManifestDir = join(tempDir, `proto-manifest-${badKey}`);
      cpSync(cleanBundle, badManifestDir, { recursive: true });
      const rawManifest = readFileSync(join(badManifestDir, 'manifest.json'), 'utf8');
      const pollutedManifest = `{"${badKey}":{"polluted":true},${rawManifest.slice(1)}`;
      writeFileSync(join(badManifestDir, 'manifest.json'), pollutedManifest);
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: badManifestDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'ARTIFACT_INVALID',
      );

      // 2. Forbidden key in individuals.jsonl
      const badIndDir = join(tempDir, `proto-ind-${badKey}`);
      cpSync(cleanBundle, badIndDir, { recursive: true });
      const rawLines = readFileSync(join(badIndDir, 'individuals.jsonl'), 'utf8').split('\n').filter(Boolean);
      rawLines[0] = `{"${badKey}":1,${rawLines[0]!.slice(1)}`;
      rewriteManifestMember(badIndDir, 'individuals.jsonl', `${rawLines.join('\n')}\n`);
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: badIndDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'ARTIFACT_INVALID',
      );
    }

    // 3. Forbidden prototype key as bandit.json modelId
    const badBanditDir = join(tempDir, 'proto-bandit-model');
    cpSync(cleanBundle, badBanditDir, { recursive: true });
    const arms = JSON.parse(readFileSync(join(badBanditDir, 'bandit.json'), 'utf8')) as Array<Record<string, unknown>>;
    arms[0] = { ...arms[0]!, modelId: '__proto__' };
    rewriteManifestMember(badBanditDir, 'bandit.json', JSON.stringify(arms));
    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({ bundleDir: badBanditDir, receiptSigningSecret: TEST_HMAC_SECRET }),
      'ARTIFACT_INVALID',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: verifyReceiptSignature callback parity across export, verify, and import without receiptSigningSecret', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-verifier-cb-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const outDir = join(tempDir, 'snapshot');
    const verifiedOnWrite: string[] = [];
    const verifyHmac = (receipt: SignedBenchmarkVerdictReceipt): boolean => verifyBenchmarkVerdictSignature(
      TEST_HMAC_SECRET,
      receipt as unknown as Readonly<Record<string, unknown>>,
      receipt.signature,
    );
    const verifier = (
      receipt: SignedBenchmarkVerdictReceipt,
      _rawBytes: Uint8Array,
      individualId: string,
    ): boolean => {
      verifiedOnWrite.push(individualId);
      return verifyHmac(receipt);
    };
    try {
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: seeded.store,
          campaignId: seeded.campaignId,
          outDir: join(tempDir, 'snapshot-bad-cb'),
          verifyReceiptSignature: 'not-a-function' as unknown as NonNullable<VerifyCampaignSnapshotOptions['verifyReceiptSignature']>,
        }),
        'EVOLUTION_SCHEMA_INVALID',
      );

      const written = await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir,
        verifyReceiptSignature: verifier,
      });
      assert.equal(written.receiptCount, 2);
      assert.deepEqual(verifiedOnWrite.sort(), ['ind-win-1', 'ind-win-2']);
    } finally {
      await seeded.store.close();
    }

    const verifiedOnRead: string[] = [];
    const verified = await verifyCampaignSnapshot({
      bundleDir: outDir,
      verifyReceiptSignature: (receipt, _rawBytes, individualId) => {
        verifiedOnRead.push(individualId);
        return verifyHmac(receipt);
      },
    });
    assert.equal(verified.receiptCount, 2);
    assert.deepEqual(verifiedOnRead.sort(), ['ind-win-1', 'ind-win-2']);

    await assertEvolutionErrorAsync(
      () => verifyCampaignSnapshot({
        bundleDir: outDir,
        verifyReceiptSignature: () => false,
      }),
      'EXPORT_UNVERIFIED_FORBIDDEN',
    );

    const stateDir = join(tempDir, 'state');
    const imported = await importCampaignSnapshot({
      bundleDir: outDir,
      stateDir,
      verifyReceiptSignature: (receipt) => verifyHmac(receipt),
      clock: makeSteppingClock(LOW_MONO_MS),
    });
    assert.equal(imported.receiptCount, 2);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: rejects non-printable/non-ASCII mediaType, secrets in non-approved receipts, mismatched campaign.name, and cleans up empty stateDir on failure', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-r1-hardening-'));
  try {
    const campaignRoot = join(tempDir, 'campaign');
    const seeded = await seedSnapshotCampaign(campaignRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    const cleanBundle = join(tempDir, 'snapshot-clean');
    try {
      await writeCampaignSnapshot({
        store: seeded.store,
        campaignId: seeded.campaignId,
        outDir: cleanBundle,
        receiptSigningSecret: TEST_HMAC_SECRET,
      });
    } finally {
      await seeded.store.close();
    }

    // 1. Manifest member mediaType with control or non-ASCII chars is rejected
    for (const [label, badMediaType] of [['control', 'application/json\n'], ['non-ascii', 'application/json\u00e9']] as const) {
      const badMediaDir = join(tempDir, `bad-media-${label}`);
      cpSync(cleanBundle, badMediaDir, { recursive: true });
      const manifestPath = join(badMediaDir, 'manifest.json');
      const manifestObj = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        members: Array<{ path: string; digest: Digest; byteLength: number; mediaType?: string }>;
      };
      manifestObj.members[0]!.mediaType = badMediaType;
      writeFileSync(manifestPath, JSON.stringify(manifestObj));
      await assertEvolutionErrorAsync(
        () => verifyCampaignSnapshot({ bundleDir: badMediaDir, receiptSigningSecret: TEST_HMAC_SECRET }),
        'ARTIFACT_INVALID',
      );
    }

    // 2. Secret inside a non-approved (denied) receipt is rejected by peekReceiptStatus on export
    const deniedSecretRoot = join(tempDir, 'camp-denied-secret');
    const seededDenied = await seedSnapshotCampaign(deniedSecretRoot, { clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      const lease = await seededDenied.store.acquireLease('denied-secret-owner');
      const leakReceipt = makeSignedReceiptBytes({
        lockHash: seededDenied.lockHash,
        operationId: 'op-ind-denied-leak',
        status: 'denied',
        reason: 'DENIED_WITH_TOKEN_ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      });
      const leakReceiptCas = await seededDenied.store.writeCasBlob(leakReceipt.rawBytes);
      await seededDenied.store.recordIndividual(lease, {
        individualId: 'ind-denied-leak',
        campaignId: seededDenied.campaignId,
        islandId: 0,
        generation: 2,
        bucketId: null,
        teamConfigId: seededDenied.source.islands[0]!.activeTeamConfigId,
        modelId: 'model-a',
        trackId: 'cute',
        mutationKind: 'diff_tune',
        status: 'passed',
        failureReason: null,
        nicheKey: null,
        paretoRank: null,
        crowdingDistance: null,
        scalarFitness: null,
        codeSliceCasDigest: null,
        evidenceDigest: null,
        verdictReceiptCasDigest: leakReceiptCas.digest,
        outputArtifacts: [],
        metrics: {},
      });
      await seededDenied.store.releaseLease(lease);

      const outLeak = join(tempDir, 'out-denied-secret');
      await assertEvolutionErrorAsync(
        () => writeCampaignSnapshot({
          store: seededDenied.store,
          campaignId: seededDenied.campaignId,
          outDir: outLeak,
          receiptSigningSecret: TEST_HMAC_SECRET,
        }),
        'SECRET_LEAK_DETECTED',
      );
      assert.equal(existsSync(outLeak), false);
    } finally {
      await seededDenied.store.close();
    }

    // 3. importCampaignState rejects mismatched campaign.name !== manifest.metadata.name
    const mismatchRoot = join(tempDir, 'direct-name-mismatch');
    const mismatchStore = await EvolutionCampaignStore.open({ campaignRoot: mismatchRoot, clock: makeSteppingClock(LOW_MONO_MS) });
    try {
      const lease = await mismatchStore.acquireLease('mismatch-owner');
      const manifest = parseEvolutionCampaignDocument(SINGLE_TARGET_CAMPAIGN_YAML);
      await assertEvolutionErrorAsync(
        () => mismatchStore.importCampaignState(lease, {
          campaign: {
            campaignId: 'camp-mismatch',
            name: 'renamed-campaign-mismatch',
            status: 'paused',
            stagePhase: 'single-target',
            activeBucketId: null,
            manifest,
            manifestDigest: makeDigest(SINGLE_TARGET_CAMPAIGN_YAML),
            baseRevision: 'a'.repeat(40),
            lockHash: makeDigest('lock-mismatch'),
            driverConstraint: null,
            currentGeneration: 0,
            evaluationsUsed: 0,
            preemptionsCount: 0,
          },
          islands: [],
          teamConfigs: [],
          individuals: [],
          lineageEdges: [],
          modelBanditArms: [],
          scratchpadSnapshots: [],
          snapshotDigest: makeDigest('snap-mismatch'),
        }),
        'EVOLUTION_SCHEMA_INVALID',
      );
      await mismatchStore.releaseLease(lease);
    } finally {
      await mismatchStore.close();
    }

    // 4. Existing empty stateDir cleans up campaign.sqlite & cas/ even on EVOLUTION_CONFLICT inside populateImportedStore
    const emptyStateDir = join(tempDir, 'empty-state-conflict');
    mkdirSync(emptyStateDir);
    const conflictClock: CampaignClockSource = {
      nowMonotonicMs: (): number => LOW_MONO_MS + 1,
      nowWallMs: (): number => {
        throw new EvolutionError('EVOLUTION_CONFLICT', 'simulated conflict after O_EXCL claim');
      },
    };
    await assertEvolutionErrorAsync(
      () => importCampaignSnapshot({
        bundleDir: cleanBundle,
        stateDir: emptyStateDir,
        receiptSigningSecret: TEST_HMAC_SECRET,
        clock: conflictClock,
      }),
      'EVOLUTION_CONFLICT',
    );
    assert.deepEqual(readdirSync(emptyStateDir), []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('snapshot: verifies golden-vector benchmark-gate.v1 HMAC verdict receipt across export, verify, and import', async () => {
  const GOLDEN_SECRET = 'lw-evo-golden-vector-secret-2026-12-23';
  const GOLDEN_SIG = 'f91dc920a9796b1fa11804ede8307b3526142fc1c0176d69dcf4435a06eeb2f1';
  const GOLDEN_BLOB_BYTES = Buffer.from('\x7fELF\x02\x01\x01\x00GOLDEN_EVOLUTION_KERNEL_V1', 'binary');
  const blobDigest: Digest = { algorithm: 'sha256', hex: sha256Hex(GOLDEN_BLOB_BYTES) };
  const lockHash: Digest = { algorithm: 'sha256', hex: sha256Hex('golden-evolution-lock-v1') };
  const workloadDigest: Digest = { algorithm: 'sha256', hex: sha256Hex('golden-workload-v1') };

  const goldenProvenance: HardwareProvenance = {
    targetCellId: 'cuda-h100-whole',
    probeKind: 'physical',
    vendor: 'nvidia',
    deviceModel: 'NVIDIA H100 80GB HBM3',
    accelerator: 'sm_90a',
    isolationMode: 'whole_device',
    deviceCount: 1,
    driverVersion: '560.35.03',
    runtimeVersion: 'cuda-12.6',
    topology: 'single_gpu',
    workloadDigest,
    clockLockMode: 'locked',
  };
  const goldenDiagnostics: HardwareDiagnostics = {
    boundPipeline: 'tensor_cube',
    occupancyPct: 82.5,
    rooflineHeadroom: 1.12,
  };
  const goldenReceipt: SignedBenchmarkVerdictReceipt = {
    version: 1,
    kind: 'benchmark_verdict',
    storeId: 'store-golden-evo',
    runId: 'run-golden-evo',
    lockHash,
    operationId: 'verify.0.check.gpu-bench',
    dispatchId: 'disp-golden-evo',
    dispatchGeneration: 1,
    gateId: 'flash-decode-bench',
    checkId: 'gpu-bench',
    candidateDigest: 'c'.repeat(64),
    status: 'approved',
    reason: null,
    expiresAtMs: '1900000000000',
    preemptionCount: 0,
    metrics: { latency_us_p50: 37.25, goodput_rps: 2450 },
    hardwareProvenance: goldenProvenance,
    hardwareDiagnostics: goldenDiagnostics,
    outputArtifacts: [
      {
        name: 'kernel.cubin',
        digest: blobDigest,
        byteLength: GOLDEN_BLOB_BYTES.byteLength,
        mediaType: 'application/octet-stream',
      },
    ],
    signature: GOLDEN_SIG,
  };

  assert.equal(verifyBenchmarkVerdictSignature(GOLDEN_SECRET, goldenReceipt, GOLDEN_SIG), true);

  const tempDir = mkdtempSync(join(tmpdir(), 'evo-snapshot-golden-vector-'));
  try {
    const campRoot = join(tempDir, 'camp-golden');
    const store = await EvolutionCampaignStore.open({ campaignRoot: campRoot, clock: makeSteppingClock(HIGH_MONO_MS) });
    try {
      const lease = await store.acquireLease('golden-snap-owner');
      const manifest = parseEvolutionCampaignDocument(SINGLE_TARGET_CAMPAIGN_YAML);
      await store.createCampaign(lease, {
        campaignId: 'camp-golden-snap',
        manifest,
        manifestDigest: makeDigest(SINGLE_TARGET_CAMPAIGN_YAML),
        baseRevision: 'a'.repeat(40),
        lockHash,
        modelIds: ['claude-sonnet-4-6'],
      });
      const teamConfigId = (await store.listIslands('camp-golden-snap'))[0]!.activeTeamConfigId;
      const cubinCas = await store.writeCasBlob(GOLDEN_BLOB_BYTES);
      const codeCas = await store.writeCasBlob(Buffer.from('int k() { return 1; }\n', 'utf8'));
      const receiptCas = await store.writeCasBlob(Buffer.from(JSON.stringify(goldenReceipt), 'utf8'));

      await store.recordIndividual(lease, {
        individualId: 'ind-golden-snap-1',
        campaignId: 'camp-golden-snap',
        islandId: 0,
        generation: 1,
        bucketId: null,
        teamConfigId,
        modelId: 'claude-sonnet-4-6',
        trackId: null,
        mutationKind: 'baseline',
        status: 'passed',
        failureReason: null,
        nicheKey: 'bound_pipeline=tensor_cube',
        paretoRank: 1,
        crowdingDistance: Number.POSITIVE_INFINITY,
        scalarFitness: 1.0,
        codeSliceCasDigest: codeCas.digest,
        evidenceDigest: receiptCas.digest,
        verdictReceiptCasDigest: receiptCas.digest,
        outputArtifacts: [
          {
            name: '.loopwright-verifier/check.gpu-bench/kernel.cubin',
            digest: cubinCas.digest,
            byteLength: cubinCas.byteLength,
            uri: `cas://sha256/${cubinCas.digest.hex}`,
            mediaType: 'application/octet-stream',
          },
        ],
        metrics: { latency_us_p50: 37.25, goodput_rps: 2450 },
        hardwareProvenance: goldenProvenance,
        hardwareDiagnostics: goldenDiagnostics,
      });

      const snapDir = join(tempDir, 'golden-snapshot');
      const written = await writeCampaignSnapshot({
        store,
        campaignId: 'camp-golden-snap',
        outDir: snapDir,
        receiptSigningSecret: GOLDEN_SECRET,
      });
      assert.equal(written.receiptCount, 1);

      const verified = await verifyCampaignSnapshot({
        bundleDir: snapDir,
        receiptSigningSecret: GOLDEN_SECRET,
      });
      assert.equal(verified.individualCount, 1);
      assert.equal(verified.receiptCount, 1);

      const imported = await importCampaignSnapshot({
        bundleDir: snapDir,
        stateDir: join(tempDir, 'imported-golden'),
        receiptSigningSecret: GOLDEN_SECRET,
        clock: makeSteppingClock(LOW_MONO_MS),
      });
      assert.equal(imported.campaignId, 'camp-golden-snap');
      assert.equal(imported.receiptCount, 1);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
