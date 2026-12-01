import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  LIMITS,
  SecretScrubber,
  validateRelativePath,
  type BucketMetricEntry,
  type Digest,
  type HardwareDiagnostics,
  type HardwareProvenance,
} from '@loopwright/core';
import {
  MAX_RECEIPT_FILE_BYTES,
  verifyBenchmarkVerdictSignature,
  type BenchmarkOutputArtifact,
  type SignedBenchmarkVerdictReceipt,
} from '@loopwright/hardware-runner';
import {
  canonicalizeJson,
  parseBucketMetricsJson,
  parseHardwareDiagnosticsJson,
  parseHardwareProvenanceJson,
  parseMetricsRecordJson,
  parseNullProtoJson,
  type NullProtoJson,
} from './schema.js';
import { EvolutionError, type IndividualRecord, type TeamConfigRecord } from './types.js';

/**
 * Internal helpers shared by `bundle.ts` and `snapshot.ts`: symlink-hardened filesystem and CAS
 * I/O, atomic staging publication, and fail-closed verdict receipt verification.
 * NOT re-exported from `index.ts`; treat every export here as package-private.
 */

export const DEFAULT_SECRET_SCRUBBER = new SecretScrubber();

export const DEFAULT_MAX_BLOB_BYTES = 67_108_864; // 64 MiB

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const SAFE_FILENAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const BUCKET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export const PRINTABLE_ASCII_RE = /^[\x20-\x7E]+$/;

export const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const DARWIN_ROOT_SYMLINKS: ReadonlySet<string> = new Set(['/var', '/tmp', '/etc']);

const RECEIPT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'version',
  'kind',
  'storeId',
  'runId',
  'lockHash',
  'operationId',
  'dispatchId',
  'dispatchGeneration',
  'gateId',
  'checkId',
  'candidateDigest',
  'status',
  'reason',
  'expiresAtMs',
  'preemptionCount',
  'retryablePreemption',
  'detail',
  'metrics',
  'findings',
  'hardwareProvenance',
  'outputArtifacts',
  'bucketMetrics',
  'hardwareDiagnostics',
  'heldOutWorkloadId',
  'signature',
]);

const RECEIPT_REQUIRED_KEYS: readonly string[] = Object.freeze([
  'version',
  'kind',
  'storeId',
  'runId',
  'lockHash',
  'operationId',
  'dispatchId',
  'dispatchGeneration',
  'gateId',
  'checkId',
  'candidateDigest',
  'status',
  'reason',
  'expiresAtMs',
  'preemptionCount',
  'signature',
]);

const ARTIFACT_ENTRY_KEYS: ReadonlySet<string> = new Set(['name', 'digest', 'byteLength', 'mediaType']);

export type ReceiptSignatureVerifier = (
  receipt: SignedBenchmarkVerdictReceipt,
  rawReceiptBytes: Uint8Array,
  individualId: string,
) => boolean | Promise<boolean>;

export interface ParsedReceiptBundle {
  readonly receipt: SignedBenchmarkVerdictReceipt;
  readonly rawBytes: Buffer;
  readonly rawDigest: Digest;
  readonly provenance: HardwareProvenance;
  readonly outputArtifacts: readonly BenchmarkOutputArtifact[];
  readonly metrics?: Readonly<Record<string, number>>;
  readonly bucketMetrics?: readonly BucketMetricEntry[];
  readonly hardwareDiagnostics?: HardwareDiagnostics;
  readonly heldOutWorkloadId?: string;
}

const TEXT_ARTIFACT_EXTENSIONS: readonly string[] = Object.freeze([
  '.json',
  '.yaml',
  '.yml',
  '.txt',
  '.md',
  '.toml',
  '.cfg',
]);

export function isTextualArtifact(name: string, mediaType: string | null | undefined): boolean {
  const lowerName = name.toLowerCase();
  if (TEXT_ARTIFACT_EXTENSIONS.some(ext => lowerName.endsWith(ext))) {
    return true;
  }
  if (typeof mediaType === 'string') {
    const lowerMt = mediaType.toLowerCase();
    if (lowerMt.startsWith('text/') || lowerMt.includes('json') || lowerMt.includes('yaml')) {
      return true;
    }
  }
  return false;
}

export function createNullRecord<T extends Record<string, unknown>>(): T {
  return Object.create(null) as T;
}

export function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function makeDigest(hex: string): Digest {
  if (!SHA256_HEX_RE.test(hex)) {
    throw new EvolutionError('ARTIFACT_INVALID', `invalid sha256 digest hex "${hex}"`);
  }
  const out = createNullRecord<{ algorithm: 'sha256'; hex: string }>();
  out.algorithm = 'sha256';
  out.hex = hex;
  return out;
}

function isAllowedOsRootSymlink(targetPath: string): boolean {
  return process.platform === 'darwin' && DARWIN_ROOT_SYMLINKS.has(targetPath);
}

export function decodeUtf8Strict(bytes: Uint8Array, diagPath: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new EvolutionError('ARTIFACT_INVALID', 'payload bytes are not valid UTF-8', diagPath);
  }
}

export function assertCleanSecretText(text: string, scrubber: SecretScrubber, diagPath: string): void {
  if (scrubber.containsSecret(text)) {
    throw new EvolutionError('SECRET_LEAK_DETECTED', `secret material detected at ${diagPath}`, diagPath);
  }
}

export function validateAbsoluteFilesystemPath(rawPath: string, label: string): string {
  if (
    typeof rawPath !== 'string'
    || rawPath.length === 0
    || rawPath.length > 4_096
    || /[\0\r\n]/.test(rawPath)
    || LONE_SURROGATE_RE.test(rawPath)
  ) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `${label} must be a clean non-empty path`, `/${label}`);
  }
  const resolved = resolve(rawPath);
  if (!isAbsolute(resolved)) {
    throw new EvolutionError('EVOLUTION_SCHEMA_INVALID', `${label} must resolve to an absolute path`, `/${label}`);
  }
  return resolved;
}

export async function assertNoSymlinkPath(
  targetPath: string,
  options: { readonly checkLeaf?: boolean; readonly diagPath?: string } = {},
): Promise<void> {
  const diagPath = options.diagPath ?? targetPath;
  const normalized = validateAbsoluteFilesystemPath(targetPath, 'path');
  let cursor = options.checkLeaf === false ? dirname(normalized) : normalized;
  let depth = 0;

  while (true) {
    if (++depth > 128) {
      throw new EvolutionError('ARTIFACT_INVALID', `path exceeds maximum directory depth: ${normalized}`, diagPath);
    }
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      if (err.code === 'ELOOP') {
        throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden along ${normalized}`, diagPath);
      }
      throw err;
    });

    if (st !== null) {
      if (st.isSymbolicLink() && !isAllowedOsRootSymlink(cursor)) {
        throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at ${cursor}`, diagPath);
      }
      const isCheckedLeaf = options.checkLeaf !== false && cursor === normalized;
      if (!isCheckedLeaf && !st.isDirectory() && !isAllowedOsRootSymlink(cursor)) {
        throw new EvolutionError('ARTIFACT_INVALID', `ancestor component is not a directory: ${cursor}`, diagPath);
      }
    }

    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

export async function ensureDirectoryChainNoSymlink(targetDir: string, mode = 0o755): Promise<void> {
  const normalized = resolve(targetDir);
  await assertNoSymlinkPath(normalized, { checkLeaf: true, diagPath: normalized });

  const missing: string[] = [];
  let cursor = normalized;
  while (true) {
    const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      if (err.code === 'ELOOP') {
        throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden along ${cursor}`, cursor);
      }
      throw err;
    });
    if (st !== null) {
      if (st.isSymbolicLink() && !isAllowedOsRootSymlink(cursor)) {
        throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `directory cannot be a symlink: ${cursor}`, cursor);
      }
      if (!st.isDirectory() && !isAllowedOsRootSymlink(cursor)) {
        throw new EvolutionError('ARTIFACT_INVALID', `expected directory at ${cursor}`, cursor);
      }
      break;
    }
    missing.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    const dirToMake = missing[i]!;
    await mkdir(dirToMake, { mode, recursive: false }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    const created = await lstat(dirToMake);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `created path is not a regular directory: ${dirToMake}`, dirToMake);
    }
  }
}

export async function verifyNonSymlinkDirectoryFd(dirPath: string): Promise<void> {
  const st = await lstat(dirPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      throw new EvolutionError('ARTIFACT_MISSING', `directory not found: ${dirPath}`, dirPath);
    }
    if (err.code === 'ELOOP') {
      throw new EvolutionError('ARTIFACT_INVALID', `symlink forbidden along directory: ${dirPath}`, dirPath);
    }
    throw err;
  });
  if (st.isSymbolicLink()) {
    throw new EvolutionError('ARTIFACT_INVALID', `directory cannot be a symlink: ${dirPath}`, dirPath);
  }
  if (!st.isDirectory()) {
    throw new EvolutionError('ARTIFACT_INVALID', `expected directory at ${dirPath}`, dirPath);
  }
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const dirFlag = 'O_DIRECTORY' in fsConstants ? fsConstants.O_DIRECTORY : 0;
  const handle = await open(dirPath, fsConstants.O_RDONLY | noFollow | dirFlag).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ELOOP' || err.code === 'EFTYPE') {
      throw new EvolutionError('ARTIFACT_INVALID', `symlink directory forbidden: ${dirPath}`, dirPath);
    }
    throw err;
  });
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isDirectory() || fdStat.dev !== st.dev || fdStat.ino !== st.ino) {
      throw new EvolutionError('ARTIFACT_INVALID', `directory identity changed during open: ${dirPath}`, dirPath);
    }
  } finally {
    await handle.close();
  }
}

export async function readVerifiedRegularFileNoFollow(
  filePath: string,
  options: {
    readonly expectedSha256Hex?: string;
    readonly expectedByteLength?: number;
    readonly maxBytes: number;
    readonly missingCode?: 'ARTIFACT_MISSING' | 'ARTIFACT_INVALID';
  },
): Promise<Buffer> {
  const missingCode = options.missingCode ?? 'ARTIFACT_MISSING';
  const st = await lstat(filePath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      throw new EvolutionError(missingCode, `file not found: ${filePath}`, filePath);
    }
    if (err.code === 'ELOOP') {
      throw new EvolutionError('ARTIFACT_INVALID', `symlink forbidden at ${filePath}`, filePath);
    }
    throw err;
  });

  if (st.isSymbolicLink()) {
    throw new EvolutionError('ARTIFACT_INVALID', `symlink artifact is forbidden: ${filePath}`, filePath);
  }
  if (!st.isFile()) {
    throw new EvolutionError('ARTIFACT_INVALID', `artifact must be a regular file: ${filePath}`, filePath);
  }
  if (st.nlink !== 1) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `artifact hardlink forbidden (nlink=${st.nlink}, expected 1): ${filePath}`,
      filePath,
    );
  }
  if (st.size > options.maxBytes) {
    throw new EvolutionError('ARTIFACT_INVALID', `artifact exceeds maximum size ${options.maxBytes}: ${filePath}`, filePath);
  }
  if (options.expectedByteLength !== undefined && st.size !== options.expectedByteLength) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `artifact byteLength mismatch (expected ${options.expectedByteLength}, observed ${st.size}): ${filePath}`,
      filePath,
    );
  }

  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(filePath, fsConstants.O_RDONLY | noFollow).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ELOOP' || err.code === 'EFTYPE') {
      throw new EvolutionError('ARTIFACT_INVALID', `symlink forbidden on open: ${filePath}`, filePath);
    }
    if (err.code === 'ENOENT') {
      throw new EvolutionError(missingCode, `file not found: ${filePath}`, filePath);
    }
    throw err;
  });

  try {
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile()
      || fdStat.nlink !== 1
      || fdStat.size !== st.size
      || fdStat.dev !== st.dev
      || fdStat.ino !== st.ino
      || fdStat.size > options.maxBytes
    ) {
      throw new EvolutionError('ARTIFACT_INVALID', `artifact changed or failed fd stat verification: ${filePath}`, filePath);
    }
    if (options.expectedByteLength !== undefined && fdStat.size !== options.expectedByteLength) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `artifact byteLength mismatch on fd stat: ${filePath}`,
        filePath,
      );
    }

    const buf = Buffer.alloc(fdStat.size);
    let offset = 0;
    while (offset < fdStat.size) {
      const res = await handle.read(buf, offset, fdStat.size - offset, offset);
      if (res.bytesRead === 0) break;
      offset += res.bytesRead;
    }
    if (offset !== fdStat.size) {
      throw new EvolutionError('ARTIFACT_INVALID', `incomplete read for artifact: ${filePath}`, filePath);
    }
    if (options.expectedSha256Hex !== undefined) {
      const observedHex = sha256Hex(buf);
      if (observedHex !== options.expectedSha256Hex) {
        throw new EvolutionError(
          'ARTIFACT_INVALID',
          `artifact SHA-256 mismatch (expected ${options.expectedSha256Hex}, observed ${observedHex}): ${filePath}`,
          filePath,
        );
      }
    }
    return buf;
  } finally {
    await handle.close();
  }
}

export async function readVerifiedCasBlob(
  campaignRoot: string,
  digestHex: string,
  options: {
    readonly expectedByteLength?: number;
    readonly maxBytes: number;
  },
): Promise<Buffer> {
  if (!SHA256_HEX_RE.test(digestHex)) {
    throw new EvolutionError('ARTIFACT_INVALID', `invalid CAS sha256 hex "${digestHex}"`);
  }
  await verifyNonSymlinkDirectoryFd(campaignRoot);
  const casDir = join(campaignRoot, 'cas');
  const shaDir = join(casDir, 'sha256');
  await verifyNonSymlinkDirectoryFd(casDir);
  await verifyNonSymlinkDirectoryFd(shaDir);

  const blobPath = join(shaDir, digestHex);
  return readVerifiedRegularFileNoFollow(blobPath, {
    expectedSha256Hex: digestHex,
    ...(options.expectedByteLength !== undefined ? { expectedByteLength: options.expectedByteLength } : {}),
    maxBytes: options.maxBytes,
    missingCode: 'ARTIFACT_MISSING',
  });
}

export async function writeNewFileNoFollow(filePath: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  const noFollow = 'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
  const handle = await open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
    mode,
  );
  try {
    let written = 0;
    while (written < bytes.byteLength) {
      const res = await handle.write(bytes, written, bytes.byteLength - written, written);
      if (res.bytesWritten <= 0) {
        throw new EvolutionError('EVOLUTION_STORE_ERROR', `short write staging file ${filePath}`, filePath);
      }
      written += res.bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function expectRecord(
  value: NullProtoJson | undefined,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: readonly string[],
  code: 'ARTIFACT_INVALID' | 'EXPORT_UNVERIFIED_FORBIDDEN',
  diagPath: string,
): Record<string, NullProtoJson> {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new EvolutionError(code, 'expected object record', diagPath);
  }
  const obj = value as Record<string, NullProtoJson>;
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(obj, key)) continue;
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key) || !allowedKeys.has(key)) {
      throw new EvolutionError(code, `unknown or forbidden field "${key}"`, `${diagPath}/${key}`);
    }
  }
  for (const req of requiredKeys) {
    if (!Object.hasOwn(obj, req) || obj[req] === undefined) {
      throw new EvolutionError(code, `missing required field "${req}"`, `${diagPath}/${req}`);
    }
  }
  return obj;
}

export function parseDigestValue(
  value: NullProtoJson | undefined,
  code: 'ARTIFACT_INVALID' | 'EXPORT_UNVERIFIED_FORBIDDEN',
  diagPath: string,
): Digest {
  const obj = expectRecord(value, new Set(['algorithm', 'hex']), ['algorithm', 'hex'], code, diagPath);
  if (obj['algorithm'] !== 'sha256') {
    throw new EvolutionError(code, 'digest algorithm must be "sha256"', `${diagPath}/algorithm`);
  }
  if (typeof obj['hex'] !== 'string' || !SHA256_HEX_RE.test(obj['hex'])) {
    throw new EvolutionError(code, 'digest hex must be 64 lowercase hex characters', `${diagPath}/hex`);
  }
  return makeDigest(obj['hex']);
}

function parseReceiptOutputArtifacts(
  raw: NullProtoJson | undefined,
  maxBlobBytes: number,
  diagPath: string,
): readonly BenchmarkOutputArtifact[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > LIMITS.manifest) {
    throw new EvolutionError('ARTIFACT_INVALID', 'receipt outputArtifacts must be a bounded array', diagPath);
  }
  const seenNames = new Set<string>();
  const out: BenchmarkOutputArtifact[] = [];
  for (let i = 0; i < raw.length; i++) {
    const itemPath = `${diagPath}/${i}`;
    const obj = expectRecord(raw[i], ARTIFACT_ENTRY_KEYS, ['name', 'digest', 'byteLength'], 'ARTIFACT_INVALID', itemPath);
    const rawName = obj['name'];
    if (typeof rawName !== 'string' || rawName.length < 1 || rawName.length > LIMITS.path) {
      throw new EvolutionError('ARTIFACT_INVALID', 'invalid artifact name', `${itemPath}/name`);
    }
    const validRel = validateRelativePath(rawName);
    if (!validRel.ok) {
      throw new EvolutionError('ARTIFACT_INVALID', `invalid artifact relative path "${rawName}"`, `${itemPath}/name`);
    }
    if (seenNames.has(validRel.value)) {
      throw new EvolutionError('ARTIFACT_INVALID', `duplicate receipt outputArtifact "${validRel.value}"`, `${itemPath}/name`);
    }
    seenNames.add(validRel.value);

    const digest = parseDigestValue(obj['digest'], 'ARTIFACT_INVALID', `${itemPath}/digest`);
    const byteLength = obj['byteLength'];
    if (
      typeof byteLength !== 'number'
      || !Number.isSafeInteger(byteLength)
      || Object.is(byteLength, -0)
      || byteLength < 0
      || byteLength > maxBlobBytes
    ) {
      throw new EvolutionError('ARTIFACT_INVALID', 'invalid artifact byteLength', `${itemPath}/byteLength`);
    }

    const entry = createNullRecord<{
      name: string;
      digest: Digest;
      byteLength: number;
      mediaType?: string | null;
    }>();
    entry.name = validRel.value;
    entry.digest = digest;
    entry.byteLength = byteLength;
    if (Object.hasOwn(obj, 'mediaType') && obj['mediaType'] !== undefined) {
      if (obj['mediaType'] === null) {
        entry.mediaType = null;
      } else if (
        typeof obj['mediaType'] === 'string'
        && obj['mediaType'].length >= 1
        && obj['mediaType'].length <= LIMITS.mediaType
        && PRINTABLE_ASCII_RE.test(obj['mediaType'])
      ) {
        entry.mediaType = obj['mediaType'];
      } else {
        throw new EvolutionError('ARTIFACT_INVALID', 'invalid artifact mediaType', `${itemPath}/mediaType`);
      }
    }
    out.push(entry as BenchmarkOutputArtifact);
  }
  return out;
}

export interface ReceiptVerificationOptions {
  readonly individualId: string;
  readonly expectedLockHash?: Digest;
  readonly expectedTargetCellId?: string;
  readonly allowSyntheticProbe: boolean;
  readonly allowHostAttested: boolean;
  readonly receiptSigningSecret?: string;
  readonly verifyReceiptSignature?: ReceiptSignatureVerifier;
  readonly scrubber: SecretScrubber;
  readonly maxBlobBytes: number;
}

/**
 * Fail-closed verdict receipt verification shared by bundle export, bundle verification, and
 * campaign snapshots: bounds, strict UTF-8, `SecretScrubber`, strict key set, HMAC or callback
 * signature, `approved` status, hardware provenance, target cell, and probe/isolation gates.
 */

export async function parseAndVerifyReceiptBytes(
  rawBytes: Buffer,
  options: ReceiptVerificationOptions,
): Promise<ParsedReceiptBundle> {
  const diagPath = `/receipts/${options.individualId}`;
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_RECEIPT_FILE_BYTES) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `receipt exceeds bounds (1..${MAX_RECEIPT_FILE_BYTES} bytes) for ${options.individualId}`,
      diagPath,
    );
  }
  const text = decodeUtf8Strict(rawBytes, diagPath);
  assertCleanSecretText(text, options.scrubber, diagPath);

  let parsedRaw: NullProtoJson;
  try {
    parsedRaw = parseNullProtoJson(text, MAX_RECEIPT_FILE_BYTES, diagPath);
  } catch (err: unknown) {
    if (err instanceof EvolutionError) {
      throw new EvolutionError('ARTIFACT_INVALID', `malformed verdict receipt JSON: ${err.message}`, diagPath);
    }
    throw err;
  }

  const obj = expectRecord(
    parsedRaw,
    RECEIPT_ALLOWED_KEYS,
    RECEIPT_REQUIRED_KEYS,
    'ARTIFACT_INVALID',
    diagPath,
  );

  if (obj['version'] !== 1 || obj['kind'] !== 'benchmark_verdict') {
    throw new EvolutionError('ARTIFACT_INVALID', 'receipt must have version: 1 and kind: "benchmark_verdict"', diagPath);
  }
  if (typeof obj['storeId'] !== 'string' || !SAFE_ID_RE.test(obj['storeId'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt storeId', `${diagPath}/storeId`);
  }
  if (typeof obj['runId'] !== 'string' || obj['runId'].length < 1 || obj['runId'].length > LIMITS.identifier) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt runId', `${diagPath}/runId`);
  }
  if (typeof obj['operationId'] !== 'string' || !SAFE_FILENAME_ID_RE.test(obj['operationId'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt operationId', `${diagPath}/operationId`);
  }
  if (typeof obj['dispatchId'] !== 'string' || !SAFE_ID_RE.test(obj['dispatchId'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt dispatchId', `${diagPath}/dispatchId`);
  }
  if (
    typeof obj['dispatchGeneration'] !== 'number'
    || !Number.isSafeInteger(obj['dispatchGeneration'])
    || Object.is(obj['dispatchGeneration'], -0)
    || obj['dispatchGeneration'] < 0
  ) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt dispatchGeneration', `${diagPath}/dispatchGeneration`);
  }
  if (typeof obj['gateId'] !== 'string' || obj['gateId'].length < 1 || obj['gateId'].length > 128 || !PRINTABLE_ASCII_RE.test(obj['gateId'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt gateId', `${diagPath}/gateId`);
  }
  if (typeof obj['checkId'] !== 'string' || obj['checkId'].length < 1 || obj['checkId'].length > LIMITS.identifier) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt checkId', `${diagPath}/checkId`);
  }
  if (typeof obj['candidateDigest'] !== 'string' || !SHA256_HEX_RE.test(obj['candidateDigest'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt candidateDigest', `${diagPath}/candidateDigest`);
  }
  if (typeof obj['expiresAtMs'] !== 'string' || !/^(?:0|[1-9][0-9]{0,17})$/.test(obj['expiresAtMs'])) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt expiresAtMs', `${diagPath}/expiresAtMs`);
  }
  if (
    typeof obj['preemptionCount'] !== 'number'
    || !Number.isSafeInteger(obj['preemptionCount'])
    || Object.is(obj['preemptionCount'], -0)
    || obj['preemptionCount'] < 0
    || obj['preemptionCount'] > 16
  ) {
    throw new EvolutionError('ARTIFACT_INVALID', 'invalid receipt preemptionCount', `${diagPath}/preemptionCount`);
  }

  const lockHash = parseDigestValue(obj['lockHash'], 'ARTIFACT_INVALID', `${diagPath}/lockHash`);
  if (options.expectedLockHash !== undefined && lockHash.hex !== options.expectedLockHash.hex) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `receipt lockHash mismatch for ${options.individualId}`,
      `${diagPath}/lockHash`,
    );
  }

  const signature = obj['signature'];
  if (typeof signature !== 'string' || !SHA256_HEX_RE.test(signature)) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `receipt missing valid HMAC signature for ${options.individualId}`,
      `${diagPath}/signature`,
    );
  }

  if (options.receiptSigningSecret !== undefined) {
    const validHmac = verifyBenchmarkVerdictSignature(
      options.receiptSigningSecret,
      obj as Readonly<Record<string, unknown>>,
      signature,
    );
    if (!validHmac) {
      throw new EvolutionError(
        'EXPORT_UNVERIFIED_FORBIDDEN',
        `verdict receipt HMAC verification failed for ${options.individualId}`,
        `${diagPath}/signature`,
      );
    }
  }

  if (options.verifyReceiptSignature !== undefined) {
    const verifiedByCallback = await options.verifyReceiptSignature(
      obj as unknown as SignedBenchmarkVerdictReceipt,
      rawBytes,
      options.individualId,
    );
    if (!verifiedByCallback) {
      throw new EvolutionError(
        'EXPORT_UNVERIFIED_FORBIDDEN',
        `verdict receipt signature verifier rejected ${options.individualId}`,
        `${diagPath}/signature`,
      );
    }
  }

  const status = obj['status'];
  if (status !== 'approved') {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `verdict receipt status must be "approved" (got "${String(status)}") for ${options.individualId}`,
      `${diagPath}/status`,
    );
  }
  if (obj['reason'] !== null) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `approved verdict receipt must have null reason for ${options.individualId}`,
      `${diagPath}/reason`,
    );
  }

  if (!Object.hasOwn(obj, 'hardwareProvenance') || obj['hardwareProvenance'] === undefined) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `verdict receipt missing hardwareProvenance for ${options.individualId}`,
      `${diagPath}/hardwareProvenance`,
    );
  }

  let provenance: HardwareProvenance;
  try {
    provenance = parseHardwareProvenanceJson(
      obj['hardwareProvenance'],
      `${diagPath}/hardwareProvenance`,
    );
  } catch (err: unknown) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `invalid hardwareProvenance on receipt for ${options.individualId}: ${err instanceof Error ? err.message : String(err)}`,
      `${diagPath}/hardwareProvenance`,
    );
  }

  if (options.expectedTargetCellId !== undefined && provenance.targetCellId !== options.expectedTargetCellId) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `receipt targetCellId "${provenance.targetCellId}" does not match campaign targetCellId "${options.expectedTargetCellId}"`,
      `${diagPath}/hardwareProvenance/targetCellId`,
    );
  }

  if (provenance.probeKind !== 'physical' && !options.allowSyntheticProbe) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `refusing to export "${provenance.probeKind}" hardware receipt for ${options.individualId} without allowSyntheticProbe: true`,
      `${diagPath}/hardwareProvenance/probeKind`,
    );
  }

  if (provenance.isolation === 'host_attested' && !options.allowHostAttested) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `refusing to export "host_attested" hardware receipt for ${options.individualId} without allowHostAttested: true`,
      `${diagPath}/hardwareProvenance/isolation`,
    );
  }

  const outputArtifacts = parseReceiptOutputArtifacts(
    obj['outputArtifacts'],
    options.maxBlobBytes,
    `${diagPath}/outputArtifacts`,
  );

  let metrics: Readonly<Record<string, number>> | undefined;
  if (Object.hasOwn(obj, 'metrics') && obj['metrics'] !== undefined) {
    try {
      metrics = parseMetricsRecordJson(obj['metrics'], `${diagPath}/metrics`);
    } catch (err: unknown) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `invalid metrics on receipt for ${options.individualId}: ${err instanceof Error ? err.message : String(err)}`,
        `${diagPath}/metrics`,
      );
    }
  }

  let bucketMetrics: readonly BucketMetricEntry[] | undefined;
  if (Object.hasOwn(obj, 'bucketMetrics') && obj['bucketMetrics'] !== undefined) {
    bucketMetrics = parseBucketMetricsJson(obj['bucketMetrics'], options.scrubber);
  }

  let hardwareDiagnostics: HardwareDiagnostics | undefined;
  if (Object.hasOwn(obj, 'hardwareDiagnostics') && obj['hardwareDiagnostics'] !== undefined) {
    hardwareDiagnostics = parseHardwareDiagnosticsJson(obj['hardwareDiagnostics'], options.scrubber);
  }

  let heldOutWorkloadId: string | undefined;
  if (Object.hasOwn(obj, 'heldOutWorkloadId') && obj['heldOutWorkloadId'] !== undefined) {
    const rawWl = obj['heldOutWorkloadId'];
    if (typeof rawWl !== 'string' || !BUCKET_ID_RE.test(rawWl) || rawWl.length > LIMITS.bucketId) {
      throw new EvolutionError('ARTIFACT_INVALID', 'invalid heldOutWorkloadId on receipt', `${diagPath}/heldOutWorkloadId`);
    }
    heldOutWorkloadId = rawWl;
  }

  return {
    receipt: obj as unknown as SignedBenchmarkVerdictReceipt,
    rawBytes,
    rawDigest: makeDigest(sha256Hex(rawBytes)),
    provenance,
    outputArtifacts,
    ...(metrics !== undefined ? { metrics } : {}),
    ...(bucketMetrics !== undefined ? { bucketMetrics } : {}),
    ...(hardwareDiagnostics !== undefined ? { hardwareDiagnostics } : {}),
    ...(heldOutWorkloadId !== undefined ? { heldOutWorkloadId } : {}),
  };
}

export async function verifyIndividualReceiptBytes(
  rawBytes: Buffer,
  individual: Pick<
    IndividualRecord,
    'individualId' | 'status' | 'outputArtifacts' | 'hardwareProvenance' | 'metrics' | 'bucketMetrics' | 'hardwareDiagnostics'
  >,
  options: Omit<ReceiptVerificationOptions, 'individualId'> & {
    readonly bindReceiptFields?: boolean;
  },
): Promise<ParsedReceiptBundle> {
  const parsed = await parseAndVerifyReceiptBytes(rawBytes, {
    ...options,
    individualId: individual.individualId,
  });

  if (parsed.receipt.runId.startsWith('ind-') && parsed.receipt.runId !== individual.individualId) {
    throw new EvolutionError(
      'EXPORT_UNVERIFIED_FORBIDDEN',
      `receipt runId "${parsed.receipt.runId}" does not match individual "${individual.individualId}"`,
      `/receipts/${individual.individualId}/runId`,
    );
  }

  if (
    individual.hardwareProvenance !== undefined
    && canonicalizeJson(individual.hardwareProvenance) !== canonicalizeJson(parsed.provenance)
  ) {
    throw new EvolutionError(
      'ARTIFACT_INVALID',
      `individual "${individual.individualId}" persisted hardwareProvenance diverges from signed verdict receipt`,
    );
  }

  assertIndividualArtifactsBoundToReceipt(individual, parsed.outputArtifacts);

  if (options.bindReceiptFields === true) {
    if (individual.status !== 'passed') {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `individual "${individual.individualId}" has status "${individual.status}" with a signed receipt (expected "passed")`,
        '/individuals.jsonl',
      );
    }
    if (parsed.metrics !== undefined && canonicalizeJson(individual.metrics) !== canonicalizeJson(parsed.metrics)) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `individual "${individual.individualId}" metrics diverge from its signed verdict receipt`,
        '/individuals.jsonl',
      );
    }
    if (
      parsed.bucketMetrics !== undefined
      && (individual.bucketMetrics === undefined
        || canonicalizeJson(individual.bucketMetrics) !== canonicalizeJson(parsed.bucketMetrics))
    ) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `individual "${individual.individualId}" bucketMetrics diverge from its signed verdict receipt`,
        '/individuals.jsonl',
      );
    }
    if (
      parsed.hardwareDiagnostics !== undefined
      && (individual.hardwareDiagnostics === undefined
        || canonicalizeJson(individual.hardwareDiagnostics) !== canonicalizeJson(parsed.hardwareDiagnostics))
    ) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `individual "${individual.individualId}" hardwareDiagnostics diverge from its signed verdict receipt`,
        '/individuals.jsonl',
      );
    }
  }

  return parsed;
}

export function assertIndividualArtifactsBoundToReceipt(
  individual: Pick<IndividualRecord, 'individualId' | 'outputArtifacts'>,
  receiptArtifacts: readonly BenchmarkOutputArtifact[],
): void {
  if (individual.outputArtifacts.length === 0) return;
  const byDigest = new Map<string, number>();
  for (const art of receiptArtifacts) {
    byDigest.set(art.digest.hex, art.byteLength);
  }
  for (const ref of individual.outputArtifacts) {
    const expectedLen = byDigest.get(ref.digest.hex);
    if (expectedLen === undefined || expectedLen !== ref.byteLength) {
      throw new EvolutionError(
        'ARTIFACT_INVALID',
        `individual "${individual.individualId}" outputArtifact "${ref.name}" does not match signed verdict receipt`,
      );
    }
  }
}

export async function assertWritableOutputDir(
  rawDir: string,
  label: string,
  overwrite: boolean,
): Promise<string> {
  const resolvedDir = validateAbsoluteFilesystemPath(rawDir, label);
  await assertNoSymlinkPath(resolvedDir, { checkLeaf: true, diagPath: resolvedDir });

  const preOutStat = await lstat(resolvedDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at ${label}: ${resolvedDir}`, resolvedDir);
    }
    throw err;
  });
  if (preOutStat !== null) {
    if (preOutStat.isSymbolicLink()) {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `${label} cannot be a symlink: ${resolvedDir}`, resolvedDir);
    }
    if (!preOutStat.isDirectory()) {
      throw new EvolutionError('ARTIFACT_INVALID', `${label} exists and is not a directory: ${resolvedDir}`, resolvedDir);
    }
    if (!overwrite) {
      throw new EvolutionError('EVOLUTION_CONFLICT', `${label} already exists: ${resolvedDir}`, resolvedDir);
    }
  }
  return resolvedDir;
}

function compareTeamConfigOrder(a: TeamConfigRecord, b: TeamConfigRecord): number {
  if (a.createdGeneration !== b.createdGeneration) return a.createdGeneration - b.createdGeneration;
  return compareUtf16(a.teamConfigId, b.teamConfigId);
}

/**
 * Topologically order `team_configs` so every parent precedes its children, breaking ties
 * deterministically by `(createdGeneration, teamConfigId)`, and reject duplicates, unknown
 * parents, self-parents, or parent cycles.
 */
export function sortTeamConfigsTopologically(
  teamConfigs: readonly TeamConfigRecord[],
  errorCode: 'ARTIFACT_INVALID' | 'EVOLUTION_SCHEMA_INVALID',
  diagPath: string,
): readonly TeamConfigRecord[] {
  const byId = new Map<string, TeamConfigRecord>();
  const children = new Map<string, TeamConfigRecord[]>();
  for (const tc of teamConfigs) {
    if (byId.has(tc.teamConfigId)) {
      throw new EvolutionError(errorCode, `duplicate teamConfigId "${tc.teamConfigId}"`, diagPath);
    }
    byId.set(tc.teamConfigId, tc);
    children.set(tc.teamConfigId, []);
  }

  const ready: TeamConfigRecord[] = [];
  for (const tc of teamConfigs) {
    if (tc.parentTeamConfigId === null) {
      ready.push(tc);
    } else {
      if (tc.parentTeamConfigId === tc.teamConfigId) {
        throw new EvolutionError(errorCode, `team_config "${tc.teamConfigId}" cannot be its own parent`, diagPath);
      }
      if (!byId.has(tc.parentTeamConfigId)) {
        throw new EvolutionError(
          errorCode,
          `team_config "${tc.teamConfigId}" references unknown parent "${tc.parentTeamConfigId}"`,
          diagPath,
        );
      }
      children.get(tc.parentTeamConfigId)!.push(tc);
    }
  }

  ready.sort(compareTeamConfigOrder);
  const ordered: TeamConfigRecord[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(current);
    const next = children.get(current.teamConfigId);
    if (next !== undefined && next.length > 0) {
      ready.push(...next);
      ready.sort(compareTeamConfigOrder);
    }
  }

  if (ordered.length !== teamConfigs.length) {
    throw new EvolutionError(errorCode, 'team_configs contains a parent cycle', diagPath);
  }
  return ordered;
}

export async function publishStagingDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
  overwrite: boolean,
): Promise<void> {
  const existing = await lstat(targetDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    if (err.code === 'ELOOP') {
      throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `symlink forbidden at outputDir: ${targetDir}`, targetDir);
    }
    throw err;
  });

  if (existing === null) {
    await rename(stagingDir, targetDir);
    return;
  }

  if (existing.isSymbolicLink()) {
    throw new EvolutionError('EVOLUTION_SYMLINK_FORBIDDEN', `outputDir cannot be a symlink: ${targetDir}`, targetDir);
  }
  if (!existing.isDirectory()) {
    throw new EvolutionError('ARTIFACT_INVALID', `outputDir exists and is not a directory: ${targetDir}`, targetDir);
  }
  if (!overwrite) {
    throw new EvolutionError('EVOLUTION_CONFLICT', `outputDir already exists: ${targetDir}`, targetDir);
  }

  const backupDir = join(dirname(targetDir), `.evolution-bundle-backup-${randomBytes(8).toString('hex')}`);
  await rename(targetDir, backupDir);
  try {
    await rename(stagingDir, targetDir);
  } catch (err) {
    await rename(backupDir, targetDir).catch(() => undefined);
    throw err;
  }
  await rm(backupDir, { recursive: true, force: true }).catch(async () => {
    await chmod(backupDir, 0o700).catch(() => undefined);
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  });
}
