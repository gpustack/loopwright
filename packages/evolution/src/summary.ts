import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  SecretScrubber,
  type Digest,
} from '@loopwright/core';
import {
  DEFAULT_SECRET_SCRUBBER,
  assertNoSymlinkPath,
  compareUtf16,
  ensureDirectoryChainNoSymlink,
  makeDigest,
  sha256Hex,
  validateAbsoluteFilesystemPath,
} from './bundle-fs.js';
import type {
  CampaignSnapshotProvenanceRecord,
  EvolutionCampaignStore,
} from './store.js';
import {
  CAMPAIGN_SUMMARY_MAX_BYTES,
  EvolutionError,
  type CampaignRecord,
  type IndividualRecord,
  type IslandRecord,
  type LineageEdgeRecord,
  type ModelBanditArmRecord,
  type ScratchpadSnapshotRecord,
  type TeamConfigRecord,
} from './types.js';

const TRUNCATION_MARKER = '\n\n<!-- truncated -->\n';
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');
const MIN_SUMMARY_MAX_BYTES = 256;

export interface CampaignSummaryInput {
  readonly campaign: CampaignRecord;
  readonly islands: readonly IslandRecord[];
  readonly individuals: readonly IndividualRecord[];
  readonly teamConfigs: readonly TeamConfigRecord[];
  readonly lineageEdges: readonly LineageEdgeRecord[];
  readonly modelBanditArms: readonly ModelBanditArmRecord[];
  readonly scratchpadSnapshots: readonly ScratchpadSnapshotRecord[];
  readonly snapshotProvenance?: CampaignSnapshotProvenanceRecord | null | undefined;
}

export interface RenderCampaignSummaryOptions {
  readonly scrubber?: SecretScrubber | undefined;
  readonly maxBytes?: number | undefined;
}

export interface ExportCampaignSummaryOptions extends RenderCampaignSummaryOptions {
  readonly overwrite?: boolean | undefined;
}

export interface ExportCampaignSummaryResult {
  readonly campaignId: string;
  readonly outPath: string;
  readonly byteLength: number;
  readonly digest: Digest;
  readonly truncated: boolean;
}

function sanitizeCell(raw: string, scrubber: SecretScrubber, maxChars = 120): string {
  const scrubbed = scrubber.scrub(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
  if (scrubbed.length <= maxChars) return scrubbed;
  return `${scrubbed.slice(0, Math.max(0, maxChars - 3))}...`;
}

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const normalized = Object.is(value, -0) ? 0 : value;
  return Number.isInteger(normalized) ? String(normalized) : Number(normalized.toFixed(6)).toString();
}

function formatMetricsCompact(metrics: Readonly<Record<string, number>>, scrubber: SecretScrubber): string {
  const keys = Object.keys(metrics)
    .filter(k => Object.hasOwn(metrics, k) && typeof metrics[k] === 'number' && Number.isFinite(metrics[k]))
    .sort(compareUtf16);
  if (keys.length === 0) return '-';
  return keys
    .map(k => `${sanitizeCell(k, scrubber, 48)}=${formatNumber(metrics[k])}`)
    .join(', ');
}

function truncateUtf8Safely(text: string, maxBytes: number): { readonly content: string; readonly truncated: boolean } {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return { content: text, truncated: false };
  }
  const budget = Math.max(0, maxBytes - TRUNCATION_MARKER_BYTES);
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.byteLength, budget);
  let cont = 0;
  while (end - cont > 0 && (buf[end - 1 - cont]! & 0xc0) === 0x80 && cont < 3) {
    cont += 1;
  }
  if (cont > 0 && end - 1 - cont >= 0) {
    const lead = buf[end - 1 - cont]!;
    const expectedLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (cont + 1 < expectedLen) {
      end = end - 1 - cont;
    }
  } else if (end > 0 && buf[end - 1]! >= 0xc0) {
    end -= 1;
  }
  const prefix = buf.subarray(0, end).toString('utf8').replace(/\s+$/, '');
  return { content: `${prefix}${TRUNCATION_MARKER}`, truncated: true };
}

function resolveMaxBytes(rawMaxBytes: number | undefined): number {
  const maxBytes = rawMaxBytes ?? CAMPAIGN_SUMMARY_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_SUMMARY_MAX_BYTES || maxBytes > CAMPAIGN_SUMMARY_MAX_BYTES) {
    throw new EvolutionError(
      'EVOLUTION_SCHEMA_INVALID',
      `maxBytes must be an integer within ${MIN_SUMMARY_MAX_BYTES}..${CAMPAIGN_SUMMARY_MAX_BYTES}`,
      '/maxBytes',
    );
  }
  return maxBytes;
}

/**
 * Pure, deterministic, secret-scrubbed Markdown summary renderer (`<= 65,536` bytes)
 * over public `EvolutionCampaignStore` record types.
 */
export function renderCampaignSummaryMarkdown(
  input: CampaignSummaryInput,
  options: RenderCampaignSummaryOptions = {},
): string {
  const scrubber = options.scrubber ?? DEFAULT_SECRET_SCRUBBER;
  const maxBytes = resolveMaxBytes(options.maxBytes);

  const { campaign } = input;
  const evaluationMode = campaign.manifest.spec.evaluationMode ?? 'host-execution';

  const islands = [...input.islands].sort((a, b) => a.islandId - b.islandId);
  const individuals = [...input.individuals].sort((a, b) => {
    if (a.generation !== b.generation) return a.generation - b.generation;
    if (a.islandId !== b.islandId) return a.islandId - b.islandId;
    return compareUtf16(a.individualId, b.individualId);
  });
  const teamConfigs = [...input.teamConfigs].sort((a, b) => {
    if (a.islandId !== b.islandId) return a.islandId - b.islandId;
    if (a.createdGeneration !== b.createdGeneration) return a.createdGeneration - b.createdGeneration;
    return compareUtf16(a.teamConfigId, b.teamConfigId);
  });
  const banditArms = [...input.modelBanditArms].sort((a, b) => compareUtf16(a.modelId, b.modelId));
  const scratchpads = [...input.scratchpadSnapshots].sort((a, b) => {
    if (a.generation !== b.generation) return a.generation - b.generation;
    return compareUtf16(a.snapshotId, b.snapshotId);
  });

  let passedCount = 0;
  let softPassedCount = 0;
  let failedCount = 0;
  let preemptedCount = 0;
  for (const ind of individuals) {
    if (ind.status === 'passed') passedCount += 1;
    else if (ind.status === 'soft_passed') softPassedCount += 1;
    else if (ind.status === 'preempted') preemptedCount += 1;
    else failedCount += 1;
  }

  const paretoFrontier = individuals
    .filter(ind => ind.status === 'passed' && ind.paretoRank === 1)
    .sort((a, b) => {
      const fA = a.scalarFitness ?? Number.NEGATIVE_INFINITY;
      const fB = b.scalarFitness ?? Number.NEGATIVE_INFINITY;
      if (fA !== fB) return fB - fA;
      return compareUtf16(a.individualId, b.individualId);
    });

  const lines: string[] = [];
  lines.push(`# Campaign Summary: ${sanitizeCell(campaign.name, scrubber, 128)}`);
  lines.push('');
  lines.push('## Overview');
  lines.push('');
  lines.push(`- **Campaign ID:** \`${sanitizeCell(campaign.campaignId, scrubber, 128)}\``);
  lines.push(`- **Status:** \`${campaign.status}\``);
  lines.push(`- **Evaluation Mode:** \`${evaluationMode}\``);
  lines.push(`- **Stage Phase:** \`${campaign.stagePhase}\``);
  if (campaign.manifest.spec.targetCellId !== undefined) {
    lines.push(`- **Target Cell:** \`${sanitizeCell(campaign.manifest.spec.targetCellId, scrubber, 128)}\``);
  }
  lines.push(`- **Current Generation:** ${campaign.currentGeneration}`);
  lines.push(`- **Evaluations Used:** ${campaign.evaluationsUsed} / ${campaign.manifest.spec.budgets.maxEvaluations}`);
  lines.push(`- **Preemptions:** ${campaign.preemptionsCount}`);
  lines.push(`- **Base Revision:** \`${sanitizeCell(campaign.baseRevision, scrubber, 64)}\``);
  lines.push(`- **Manifest Digest:** \`sha256:${campaign.manifestDigest.hex}\``);
  lines.push(`- **Lock Hash:** \`sha256:${campaign.lockHash.hex}\``);
  if (input.snapshotProvenance !== undefined && input.snapshotProvenance !== null) {
    lines.push(`- **Imported Snapshot Digest:** \`sha256:${input.snapshotProvenance.snapshotDigest.hex}\``);
  }

  const objectivesText = campaign.manifest.spec.objectives
    .map(obj => `${sanitizeCell(obj.metric, scrubber, 64)} (${obj.direction})`)
    .join(', ');
  lines.push(`- **Objectives:** ${objectivesText}`);
  if (campaign.manifest.spec.budgets.weightedBucketTarget !== undefined) {
    const wbt = campaign.manifest.spec.budgets.weightedBucketTarget;
    lines.push(
      `- **Weighted Bucket Target:** scope=\`${wbt.scope}\`, metric=\`${sanitizeCell(wbt.metric, scrubber, 64)}\`, target=${formatNumber(wbt.targetValue)} ${sanitizeCell(wbt.units, scrubber, 32)}`,
    );
  }

  lines.push('');
  lines.push('## Population Counts');
  lines.push('');
  lines.push('| Status | Count |');
  lines.push('| --- | ---: |');
  lines.push(`| passed | ${passedCount} |`);
  lines.push(`| soft_passed | ${softPassedCount} |`);
  lines.push(`| failed | ${failedCount} |`);
  lines.push(`| preempted | ${preemptedCount} |`);
  lines.push(`| total | ${individuals.length} |`);
  lines.push(`| lineage_edges | ${input.lineageEdges.length} |`);

  lines.push('');
  lines.push('## Pareto Frontier');
  lines.push('');
  if (paretoFrontier.length === 0) {
    lines.push('_No rank-1 passed individuals._');
  } else {
    lines.push('| Individual | Island | Gen | Mutation | Receipt | Buckets | Metrics |');
    lines.push('| --- | ---: | ---: | --- | --- | ---: | --- |');
    for (const ind of paretoFrontier) {
      const receiptLabel = ind.verdictReceiptCasDigest !== null
        ? `sha256:${ind.verdictReceiptCasDigest.hex.slice(0, 12)}`
        : 'null';
      const bucketCount = ind.bucketMetrics?.length ?? 0;
      lines.push(
        `| \`${sanitizeCell(ind.individualId, scrubber, 64)}\` | ${ind.islandId} | ${ind.generation} | ${ind.mutationKind} | \`${receiptLabel}\` | ${bucketCount} | ${formatMetricsCompact(ind.metrics, scrubber)} |`,
      );
    }
  }

  const frontierWithBuckets = paretoFrontier.filter(
    ind => ind.bucketMetrics !== undefined && ind.bucketMetrics.length > 0,
  );
  if (frontierWithBuckets.length > 0) {
    lines.push('');
    lines.push('## Bucket Breakdown (Pareto Frontier)');
    lines.push('');
    lines.push('| Individual | Bucket | Metrics |');
    lines.push('| --- | --- | --- |');
    for (const ind of frontierWithBuckets) {
      const sortedBuckets = [...ind.bucketMetrics!].sort((a, b) => compareUtf16(a.bucketId, b.bucketId));
      for (const b of sortedBuckets) {
        const numericMetrics = Object.create(null) as Record<string, number>;
        for (const k of Object.keys(b.metrics)) {
          if (!Object.hasOwn(b.metrics, k)) continue;
          const v = b.metrics[k];
          if (typeof v === 'number' && Number.isFinite(v)) numericMetrics[k] = v;
        }
        lines.push(
          `| \`${sanitizeCell(ind.individualId, scrubber, 64)}\` | \`${sanitizeCell(b.bucketId, scrubber, 64)}\` | ${formatMetricsCompact(numericMetrics, scrubber)} |`,
        );
      }
    }
  }

  lines.push('');
  lines.push('## Islands');
  lines.push('');
  if (islands.length === 0) {
    lines.push('_No islands initialized._');
  } else {
    lines.push('| Island | Active Team | Gen | No-Gain Streak | Last Hypervolume | Best Roofline Headroom |');
    lines.push('| ---: | --- | ---: | ---: | ---: | ---: |');
    for (const isl of islands) {
      lines.push(
        `| ${isl.islandId} | \`${sanitizeCell(isl.activeTeamConfigId, scrubber, 64)}\` | ${isl.currentGeneration} | ${isl.consecutiveNoGainGenerations} | ${formatNumber(isl.lastHypervolume)} | ${formatNumber(isl.bestRooflineHeadroom)} |`,
      );
    }
  }

  if (teamConfigs.length > 0) {
    lines.push('');
    lines.push('## Team Configurations');
    lines.push('');
    lines.push('| Team Config | Island | Status | Created Gen | Trial Used/Budget | Pareto Advances |');
    lines.push('| --- | ---: | --- | ---: | --- | ---: |');
    for (const tc of teamConfigs) {
      lines.push(
        `| \`${sanitizeCell(tc.teamConfigId, scrubber, 64)}\` | ${tc.islandId} | ${tc.status} | ${tc.createdGeneration} | ${tc.trialUsedGenerations}/${tc.trialBudgetGenerations} | ${tc.paretoAdvances} |`,
      );
    }
  }

  if (banditArms.length > 0) {
    lines.push('');
    lines.push('## Model Bandit Arms');
    lines.push('');
    lines.push('| Model | Pulls | Total Reward | Mean Reward | Last Gen |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const arm of banditArms) {
      lines.push(
        `| \`${sanitizeCell(arm.modelId, scrubber, 80)}\` | ${arm.pullCount} | ${formatNumber(arm.totalReward)} | ${formatNumber(arm.meanReward)} | ${arm.lastPulledGeneration ?? 'n/a'} |`,
      );
    }
  }

  if (scratchpads.length > 0) {
    lines.push('');
    lines.push('## Scratchpad Snapshots');
    lines.push('');
    lines.push('| Snapshot | Gen | Bytes | Top Gains | Failure Patterns | CAS Digest |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const snap of scratchpads) {
      lines.push(
        `| \`${sanitizeCell(snap.snapshotId, scrubber, 64)}\` | ${snap.generation} | ${snap.byteLength} | ${snap.topGainsCount} | ${snap.failurePatternsCount} | \`sha256:${snap.casDigest.hex.slice(0, 16)}\` |`,
      );
    }
  }

  const rawMarkdown = `${scrubber.scrub(lines.join('\n'))}\n`;
  return truncateUtf8Safely(rawMarkdown, maxBytes).content;
}

/**
 * Export a deterministic, secret-scrubbed `campaign-summary.md` (`<= 65,536` bytes) via
 * public `EvolutionCampaignStore` read APIs only (zero raw SQL) using an atomic `O_NOFOLLOW` write.
 */
export async function exportCampaignSummary(
  store: EvolutionCampaignStore,
  campaignId: string,
  outPath: string,
  options: ExportCampaignSummaryOptions = {},
): Promise<ExportCampaignSummaryResult> {
  const scrubber = options.scrubber ?? DEFAULT_SECRET_SCRUBBER;
  const maxBytes = resolveMaxBytes(options.maxBytes);
  const overwrite = options.overwrite !== false;

  const resolvedOutPath = validateAbsoluteFilesystemPath(outPath, 'outPath');
  await assertNoSymlinkPath(resolvedOutPath, { checkLeaf: true, diagPath: '/outPath' });

  const existingStat = await lstat(resolvedOutPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at ${resolvedOutPath}`, '/outPath');
    }
    throw err;
  });
  if (existingStat !== null) {
    if (existingStat.isSymbolicLink()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `output file cannot be a symlink: ${resolvedOutPath}`, '/outPath');
    }
    if (existingStat.isDirectory()) {
      throw new EvolutionError('EVOLUTION_CONFLICT', `output path is a directory: ${resolvedOutPath}`, '/outPath');
    }
    if (!overwrite) {
      throw new EvolutionError('EVOLUTION_CONFLICT', `output file already exists: ${resolvedOutPath}`, '/outPath');
    }
  }

  // Read exclusively via public EvolutionCampaignStore APIs (zero raw SQL).
  const campaign = await store.getCampaign(campaignId);
  if (campaign === null) {
    throw new EvolutionError('EVOLUTION_NOT_FOUND', `campaign "${campaignId}" not found`, '/campaignId');
  }
  const [
    islands,
    individuals,
    teamConfigs,
    lineageEdges,
    modelBanditArms,
    scratchpadSnapshots,
    snapshotProvenance,
  ] = await Promise.all([
    store.listIslands(campaignId),
    store.listIndividuals(campaignId),
    store.listTeamConfigs(campaignId),
    store.listLineageEdges(campaignId),
    store.listModelBanditArms(campaignId),
    store.listScratchpadSnapshots(campaignId),
    store.getSnapshotProvenance(campaignId),
  ]);

  const markdown = renderCampaignSummaryMarkdown(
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
    { scrubber, maxBytes },
  );
  const truncated = markdown.endsWith(TRUNCATION_MARKER);
  const bytes = Buffer.from(markdown, 'utf8');

  const parentDir = dirname(resolvedOutPath);
  await ensureDirectoryChainNoSymlink(parentDir, 0o755);

  const tmpPath = join(parentDir, `.campaign-summary-${randomBytes(8).toString('hex')}.tmp`);
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  let tmpCreated = false;
  try {
    const handle = await open(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o644,
    );
    tmpCreated = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Re-check destination is still not a symlink right before atomic rename.
    const preRenameStat = await lstat(resolvedOutPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (preRenameStat !== null && preRenameStat.isSymbolicLink()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `output file cannot be a symlink: ${resolvedOutPath}`, '/outPath');
    }
    await rename(tmpPath, resolvedOutPath);
    tmpCreated = false;
  } finally {
    if (tmpCreated) {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  return Object.freeze({
    campaignId,
    outPath: resolvedOutPath,
    byteLength: bytes.byteLength,
    digest: makeDigest(sha256Hex(bytes)),
    truncated,
  });
}
