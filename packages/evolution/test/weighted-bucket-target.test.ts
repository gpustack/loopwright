import assert from 'node:assert/strict';
import test from 'node:test';
import type { BucketMetricEntry } from '@loopwright/core';
import {
  EvolutionError,
  evaluateWeightedBucketTarget,
  parseEvolutionCampaignDocument,
  validateWeightedBucketTargetSpec,
  type WeightedBucketTargetSpec,
} from '../src/index.js';

function makeBucket(bucketId: string, metrics: Record<string, number>): BucketMetricEntry {
  return { bucketId, metrics };
}

test('weightedBucketTarget schema rejects -0, negative/non-finite weights, zero weight sum, and missing or non-positive fallbacks', () => {
  const base: WeightedBucketTargetSpec = {
    scope: 'per_key',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: 48.5,
    weights: { b0: 1, b1: 2 },
    fallbackValues: { b0: 20, b1: 30 },
    requiredBucketIds: ['b0'],
  };
  assert.equal(validateWeightedBucketTargetSpec(base).targetValue, 48.5);

  // Reject -0 weight
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, weights: { b0: -0, b1: 1 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Reject negative weight
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, weights: { b0: -1, b1: 2 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Reject NaN / Infinity weights
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, weights: { b0: Number.NaN, b1: 1 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, weights: { b0: Number.POSITIVE_INFINITY, b1: 1 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Zero-denominator / zero weight sum (ZERO_BUCKET_CALL_WEIGHT)
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, weights: { b0: 0, b1: 0 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Missing fallback for weighted bucket (UNKNOWN_UNMEASURED_STOCK_LATENCY)
  assert.throws(
    () => validateWeightedBucketTargetSpec({ ...base, fallbackValues: { b0: 20 } }),
    (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
  );

  // Zero or negative or -0 fallback value (unmeasured buckets never default to 0)
  for (const badFallback of [0, -0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => validateWeightedBucketTargetSpec({ ...base, fallbackValues: { b0: badFallback, b1: 30 } }),
      (err: unknown) => err instanceof EvolutionError && err.code === 'EVOLUTION_SCHEMA_INVALID',
    );
  }
});

test('evaluateWeightedBucketTarget enforces measuredBucketCount >= 1, requiredBucketIds parity, completeWireRows, fallback preservation, and maxBucketValue', () => {
  const target: WeightedBucketTargetSpec = {
    scope: 'per_key',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: 50,
    weights: { b0: 1, b1: 1 },
    fallbackValues: { b0: 10, b1: 10 }, // Even though fallback sum (20) <= 50, unmeasured must refuse!
    requiredBucketIds: ['b0'],
    maxBucketValue: 35,
  };

  // 1. Unmeasured candidate (0 measured buckets) must NEVER early-stop even if fallbacks <= target
  const unmeasured = evaluateWeightedBucketTarget([], target);
  assert.equal(unmeasured.met, false);
  assert.equal(unmeasured.earlyStoppedByProxyTarget, false);
  assert.equal(unmeasured.measuredBucketCount, 0);
  assert.equal(unmeasured.fallbackBucketCount, 2);
  assert.equal(unmeasured.weightedValue, 20);
  assert.equal(unmeasured.refusalReason, 'NO_MEASURED_BUCKETS');

  // 2. Truncated / incomplete wire rows must refuse early-stop
  const incomplete = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 12, parity_ok: 1 })],
    target,
    { completeWireRows: false },
  );
  assert.equal(incomplete.earlyStoppedByProxyTarget, false);
  assert.equal(incomplete.refusalReason, 'COMPLETE_WIRE_ROWS_FALSE');

  // 3. Required bucket unmeasured refuses early-stop
  const missingReq = evaluateWeightedBucketTarget(
    [makeBucket('b1', { latency_us: 12, parity_ok: 1 })],
    target,
  );
  assert.equal(missingReq.earlyStoppedByProxyTarget, false);
  assert.equal(missingReq.refusalReason, 'MISSING_REQUIRED_BUCKET');

  // 4. Parity failure on required bucket (via metric parity_ok = 0 or explicit override) refuses early-stop
  const parityMetricFail = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 5, parity_ok: 0 })],
    target,
  );
  assert.equal(parityMetricFail.earlyStoppedByProxyTarget, false);
  assert.equal(parityMetricFail.parityPassed, false);
  assert.equal(parityMetricFail.refusalReason, 'PARITY_FAILED');

  const parityOverrideFail = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 5, parity_ok: 1 })],
    target,
    { parityPassedByBucket: { b0: false } },
  );
  assert.equal(parityOverrideFail.earlyStoppedByProxyTarget, false);
  assert.equal(parityOverrideFail.refusalReason, 'PARITY_FAILED');

  // 5. maxBucketValue ceiling enforced even if weighted sum <= targetValue
  const ceilingExceeded = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 36, parity_ok: 1 })],
    target,
  );
  assert.equal(ceilingExceeded.weightedValue, 46); // 36 + fallback 10 = 46 <= 50, but 36 > maxBucketValue 35
  assert.equal(ceilingExceeded.earlyStoppedByProxyTarget, false);
  assert.equal(ceilingExceeded.refusalReason, 'MAX_BUCKET_VALUE_EXCEEDED');

  // 6. Non-passed candidate status refuses early-stop
  const notPassed = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 15, parity_ok: 1 })],
    target,
    { candidateStatus: 'failed' },
  );
  assert.equal(notPassed.earlyStoppedByProxyTarget, false);
  assert.equal(notPassed.refusalReason, 'CANDIDATE_NOT_PASSED');

  // 7. Valid measurement with unmeasured b1 retaining positive fallback value passes
  const valid = evaluateWeightedBucketTarget(
    [makeBucket('b0', { latency_us: 15, parity_ok: 1 })],
    target,
    { candidateStatus: 'passed' },
  );
  assert.equal(valid.met, true);
  assert.equal(valid.earlyStoppedByProxyTarget, true);
  assert.equal(valid.measuredBucketCount, 1);
  assert.equal(valid.fallbackBucketCount, 1);
  assert.equal(valid.weightedValue, 25); // 15 (measured) + 10 (fallback, never 0!)
  assert.equal(valid.refusalReason, null);
});

test('weightedBucketTarget cross-checks dual-key, multi-call-per-step, and multi-rank barrier scenarios', () => {
  // Scenario 1: Dual-key per-key budgets (50 us/step each, capped budgets 48.5185... and 31.4814...)
  const key1Budget = 50 - (20 * 2) / 27; // 48.51851851851852
  const key2Budget = 50 - (20 * 25) / 27; // 31.48148148148148

  const key1Target: WeightedBucketTargetSpec = {
    scope: 'per_key',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: key1Budget,
    weights: { decode_b0: 1 },
    fallbackValues: { decode_b0: 50 },
    requiredBucketIds: ['decode_b0'],
  };
  const key2Target: WeightedBucketTargetSpec = {
    scope: 'per_key',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: key2Budget,
    weights: { decode_b0: 1 },
    fallbackValues: { decode_b0: 50 },
    requiredBucketIds: ['decode_b0'],
  };

  assert.equal(
    evaluateWeightedBucketTarget([makeBucket('decode_b0', { latency_us: 48.5, parity_ok: 1 })], key1Target).earlyStoppedByProxyTarget,
    true,
  );
  assert.equal(
    evaluateWeightedBucketTarget([makeBucket('decode_b0', { latency_us: 49.0, parity_ok: 1 })], key1Target).earlyStoppedByProxyTarget,
    false,
  );
  assert.equal(
    evaluateWeightedBucketTarget([makeBucket('decode_b0', { latency_us: 31.0, parity_ok: 1 })], key2Target).earlyStoppedByProxyTarget,
    true,
  );

  // Scenario 2: Multi-call-per-step (non-normalized callsPerStep = 32, stock = 145 us/call -> 4640 us/step)
  const multiCallTarget: WeightedBucketTargetSpec = {
    scope: 'per_key',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: 3500,
    weights: { ragged_prefill: 32 },
    fallbackValues: { ragged_prefill: 145.0 },
    requiredBucketIds: ['ragged_prefill'],
  };
  const stockMultiCall = evaluateWeightedBucketTarget(
    [makeBucket('ragged_prefill', { latency_us: 145.0, parity_ok: 1 })],
    multiCallTarget,
  );
  assert.equal(stockMultiCall.weightedValue, 4640);
  assert.equal(stockMultiCall.earlyStoppedByProxyTarget, false);

  const fastMultiCall = evaluateWeightedBucketTarget(
    [makeBucket('ragged_prefill', { latency_us: 100.0, parity_ok: 1 })],
    multiCallTarget,
  );
  assert.equal(fastMultiCall.weightedValue, 3200);
  assert.equal(fastMultiCall.earlyStoppedByProxyTarget, true);

  // Scenario 3: Multi-rank barrier max_r (rank 0: fixed 100 + 4 * t; rank 1: fixed 100 + 12 * t)
  // Stock: rank 0 = 140, rank 1 = 220 -> barrier max_r = 220 (never mean 180!)
  const multiRankTarget: WeightedBucketTargetSpec = {
    scope: 'joint_step',
    metric: 'latency_us',
    units: 'us_per_step',
    targetValue: 200,
    weights: { ep_dispatch: 12 },
    fallbackValues: { ep_dispatch: 10 },
    requiredBucketIds: ['ep_dispatch'],
  };

  // Improving only rank 0 (100 + 4*5 = 120) leaves rank 1 at 220 -> max_r = 220 > 200 -> refuses early-stop
  const rank0OnlyImproved = evaluateWeightedBucketTarget(
    [makeBucket('ep_dispatch', { latency_us: 5, parity_ok: 1 })],
    multiRankTarget,
    {
      rankStages: [
        {
          stageId: 'ep-barrier',
          ranks: [
            {
              rankId: 0,
              fixedOffset: 100,
              weights: { ep_dispatch: 4 },
              fallbackValues: { ep_dispatch: 10 },
              bucketMetrics: [makeBucket('ep_dispatch', { latency_us: 5, parity_ok: 1 })],
            },
            {
              rankId: 1,
              fixedOffset: 100,
              weights: { ep_dispatch: 12 },
              fallbackValues: { ep_dispatch: 10 },
              bucketMetrics: [makeBucket('ep_dispatch', { latency_us: 10, parity_ok: 1 })],
            },
          ],
        },
      ],
    },
  );
  assert.equal(rank0OnlyImproved.weightedValue, 220);
  assert.equal(rank0OnlyImproved.earlyStoppedByProxyTarget, false);
  assert.equal(rank0OnlyImproved.refusalReason, 'TARGET_NOT_MET');

  // Improving rank 1 to 7 us/call (100 + 12*7 = 184) brings max(120, 184) = 184 <= 200 -> early-stop met
  const rank1Improved = evaluateWeightedBucketTarget(
    [makeBucket('ep_dispatch', { latency_us: 7, parity_ok: 1 })],
    multiRankTarget,
    {
      rankStages: [
        {
          stageId: 'ep-barrier',
          ranks: [
            {
              rankId: 0,
              fixedOffset: 100,
              weights: { ep_dispatch: 4 },
              fallbackValues: { ep_dispatch: 10 },
              bucketMetrics: [makeBucket('ep_dispatch', { latency_us: 5, parity_ok: 1 })],
            },
            {
              rankId: 1,
              fixedOffset: 100,
              weights: { ep_dispatch: 12 },
              fallbackValues: { ep_dispatch: 10 },
              bucketMetrics: [makeBucket('ep_dispatch', { latency_us: 7, parity_ok: 1 })],
            },
          ],
        },
      ],
    },
  );
  assert.equal(rank1Improved.weightedValue, 184);
  assert.equal(rank1Improved.earlyStoppedByProxyTarget, true);
  assert.equal(rank1Improved.refusalReason, null);
});

test('parseEvolutionCampaignDocument accepts evaluationMode, warmStartSeeds, and budgets.weightedBucketTarget', () => {
  const manifest = parseEvolutionCampaignDocument({
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'EvolutionCampaign',
    metadata: { name: 'host-eval-demo' },
    spec: {
      taskpack: '.loopwright/taskpack.yaml',
      targetCellId: 'gpu-host-0',
      evaluationMode: 'host-execution',
      warmStartSeeds: [
        { id: 'seed-a', sourcePath: 'seeds/a.py', bucketId: 'b0', trackId: 'triton' },
      ],
      population: {
        islands: 1,
        migrationIntervalGenerations: 2,
        maxMigrationElites: 1,
        nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50, 100] }],
      },
      sampling: {
        noveltyDecayLambda: 0.5,
        mutationWeights: { diff_tune: 0.6, full_rewrite: 0.4, crossover: 0 },
        maxCrossoversPerPrompt: 0,
      },
      objectives: [{ metric: 'latency_us', direction: 'minimize' }],
      budgets: {
        maxGenerations: 3,
        maxEvaluations: 6,
        maxConcurrentEvaluations: 1,
        weightedBucketTarget: {
          scope: 'per_key',
          metric: 'latency_us',
          units: 'us_per_step',
          targetValue: 40,
          weights: { b0: 1, b1: 1 },
          fallbackValues: { b0: 30, b1: 25 },
          requiredBucketIds: ['b0'],
          maxBucketValue: 35,
        },
      },
    },
  });
  assert.equal(manifest.spec.evaluationMode, 'host-execution');
  assert.equal(manifest.spec.warmStartSeeds?.length, 1);
  assert.equal(manifest.spec.budgets.weightedBucketTarget?.targetValue, 40);
});
