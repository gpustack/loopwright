import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SecretScrubber } from '@loopwright/core';
import {
  CAMPAIGN_SUMMARY_MAX_BYTES,
  EvolutionCampaignStore,
  EvolutionError,
  canonicalizeJson,
  exportCampaignSummary,
  parseEvolutionCampaignDocument,
  renderCampaignSummaryMarkdown,
  sha256Digest,
} from '../src/index.js';

function makeManifest() {
  return parseEvolutionCampaignDocument({
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'EvolutionCampaign',
    metadata: { name: 'summary-unit-campaign' },
    spec: {
      taskpack: '.loopwright/taskpack.yaml',
      targetCellId: 'host-cell-0',
      evaluationMode: 'host-execution',
      population: {
        islands: 2,
        migrationIntervalGenerations: 2,
        maxMigrationElites: 1,
        nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 20, 50] }],
      },
      sampling: {
        noveltyDecayLambda: 0.5,
        mutationWeights: { diff_tune: 0.5, full_rewrite: 0.5, crossover: 0 },
        maxCrossoversPerPrompt: 0,
      },
      objectives: [{ metric: 'latency_us', direction: 'minimize' }],
      budgets: {
        maxGenerations: 3,
        maxEvaluations: 8,
        maxConcurrentEvaluations: 1,
      },
    },
  });
}

test('renderCampaignSummaryMarkdown is deterministic across input permutations, secret-scrubbed, and bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lw-summary-test-'));
  try {
    const store = await EvolutionCampaignStore.open({ campaignRoot: join(dir, 'state'), createIfMissing: true });
    try {
      const lease = await store.acquireLease('summary-tester');
      const manifest = makeManifest();
      const manifestDigest = sha256Digest(canonicalizeJson(manifest));
      const lockHash = sha256Digest('summary-lock');
      const campaignId = 'camp-summary-deterministic';
      await store.createCampaign(lease, {
        campaignId,
        manifest,
        manifestDigest,
        baseRevision: 'a'.repeat(40),
        lockHash,
        stagePhase: 'single-target',
        modelIds: ['model-b', 'model-a'],
      });
      await store.ensureModelBanditArms(lease, campaignId, ['model-b', 'model-a']);

      const secretValue = 'ghp_1234567890abcdefghij1234567890';
      const scrubber = new SecretScrubber();
      scrubber.register(secretValue);

      const initialIslands = await store.listIslands(campaignId);
      const isl0TeamId = initialIslands.find(i => i.islandId === 0)!.activeTeamConfigId;
      const isl1TeamId = initialIslands.find(i => i.islandId === 1)!.activeTeamConfigId;

      const codeCas = await store.writeCasBlob('def kernel(): return 1\n');
      await store.recordIndividual(lease, {
        individualId: 'ind-b',
        campaignId,
        islandId: 1,
        generation: 1,
        bucketId: null,
        teamConfigId: isl1TeamId,
        modelId: 'model-b',
        trackId: 'triton',
        mutationKind: 'full_rewrite',
        status: 'passed',
        failureReason: null,
        nicheKey: 'latency_us=[0,20)',
        paretoRank: 1,
        crowdingDistance: Number.POSITIVE_INFINITY,
        scalarFitness: 0.9,
        codeSliceCasDigest: codeCas.digest,
        evidenceDigest: sha256Digest('ev-b'),
        verdictReceiptCasDigest: null,
        outputArtifacts: [],
        metrics: { latency_us: 12.5, speedup_ratio: 1.8 },
        bucketMetrics: [
          { bucketId: 'b1', metrics: { latency_us: 15, parity_ok: 1 } },
          { bucketId: 'b0', metrics: { latency_us: 10, parity_ok: 1 } },
        ],
      });
      await store.recordIndividual(lease, {
        individualId: 'ind-a',
        campaignId,
        islandId: 0,
        generation: 1,
        bucketId: null,
        teamConfigId: isl0TeamId,
        modelId: 'model-a',
        trackId: 'triton',
        mutationKind: 'baseline',
        status: 'failed',
        failureReason: `leaked ${secretValue}`,
        nicheKey: null,
        paretoRank: null,
        crowdingDistance: null,
        scalarFitness: null,
        codeSliceCasDigest: codeCas.digest,
        evidenceDigest: null,
        verdictReceiptCasDigest: null,
        outputArtifacts: [],
        metrics: {},
      });

      const campaign = (await store.getCampaign(campaignId))!;
      const islands = await store.listIslands(campaignId);
      const individuals = await store.listIndividuals(campaignId);
      const teamConfigs = await store.listTeamConfigs(campaignId);
      const lineageEdges = await store.listLineageEdges(campaignId);
      const modelBanditArms = await store.listModelBanditArms(campaignId);
      const scratchpadSnapshots = await store.listScratchpadSnapshots(campaignId);
      const snapshotProvenance = await store.getSnapshotProvenance(campaignId);

      const md1 = renderCampaignSummaryMarkdown(
        {
          campaign,
          islands,
          individuals,
          teamConfigs,
          lineageEdges,
          modelBanditArms,
          scratchpadSnapshots,
          snapshotProvenance,
        },
        { scrubber },
      );
      const md2 = renderCampaignSummaryMarkdown(
        {
          campaign,
          islands: [...islands].reverse(),
          individuals: [...individuals].reverse(),
          teamConfigs: [...teamConfigs].reverse(),
          lineageEdges: [...lineageEdges].reverse(),
          modelBanditArms: [...modelBanditArms].reverse(),
          scratchpadSnapshots: [...scratchpadSnapshots].reverse(),
          snapshotProvenance,
        },
        { scrubber },
      );
      assert.equal(md1, md2, 'rendered summary must be byte-identical across input permutations');
      assert.ok(Buffer.byteLength(md1, 'utf8') <= CAMPAIGN_SUMMARY_MAX_BYTES);
      assert.equal(md1.includes(secretValue), false, 'secret must never appear in summary');
      assert.match(md1, /Evaluation Mode:\*\* `host-execution`/);
      assert.match(md1, /`ind-b`/);
      assert.match(md1, /`b0`/);
      assert.match(md1, /`b1`/);

      // Verify UTF-8-safe bounded truncation under small maxBytes
      const truncatedMd = renderCampaignSummaryMarkdown(
        {
          campaign,
          islands,
          individuals,
          teamConfigs,
          lineageEdges,
          modelBanditArms,
          scratchpadSnapshots,
          snapshotProvenance,
        },
        { scrubber, maxBytes: 300 },
      );
      assert.ok(Buffer.byteLength(truncatedMd, 'utf8') <= 300);
      assert.ok(truncatedMd.endsWith('<!-- truncated -->\n'));

      // Verify atomic O_NOFOLLOW exportCampaignSummary + symlink refusal + overwrite: false refusal
      const outFile = join(dir, 'reports', 'campaign-summary.md');
      const exported = await exportCampaignSummary(store, campaignId, outFile, { scrubber });
      assert.equal(exported.campaignId, campaignId);
      assert.equal(exported.truncated, false);
      assert.equal(await readFile(outFile, 'utf8'), md1);

      await assert.rejects(
        () => exportCampaignSummary(store, campaignId, outFile, { scrubber, overwrite: false }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_CONFLICT',
      );

      const realTarget = join(dir, 'real-target.md');
      await writeFile(realTarget, 'orig\n', 'utf8');
      const symTarget = join(dir, 'sym-summary.md');
      await symlink(realTarget, symTarget);
      await assert.rejects(
        () => exportCampaignSummary(store, campaignId, symTarget, { scrubber }),
        (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SYMLINK_FORBIDDEN',
      );
    } finally {
      await store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
