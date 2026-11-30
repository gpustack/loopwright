import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  API_VERSION,
  validateDocument,
  type BucketMetricEntry,
  type Digest,
  type HardwareDiagnostics,
  type HardwareProvenance,
} from '@loopwright/core';
import {
  signBenchmarkVerdict,
  type BenchmarkOutputArtifact,
  type BenchmarkVerdict,
  type SignedBenchmarkVerdictReceipt,
} from '@loopwright/hardware-runner';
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

// ---------------------------------------------------------------------------
// isolation: optional HardwareProvenance field (landed first; T11 produces it)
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
      // shortcut: continuation is proven at store level plus a bundle export from the restored CAS; the
      // real `evolve run` continuation needs a repository and taskpack and is asserted by T10's CLI test.
      // Revisit here only if the store-level proof stops covering a path `evolve run` depends on.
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
