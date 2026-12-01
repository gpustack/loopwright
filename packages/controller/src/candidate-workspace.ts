/**
 * Candidate attempt workspace helpers shared by `step.ts` and the local-check executor.
 * This module imports `isWritableCandidateFile` and `resolveCurrentFileModes` from `./step.js`,
 * and `step.ts` imports the two functions below, so the two modules form a cycle. LIMITED: only
 * hoisted `function` declarations may cross this cycle. Never add a module-level `const`, `class`,
 * or evaluated call that reads the other module's bindings at init time; it throws a TDZ error.
 * The controller suite exercises every caller.
 */
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { digestArtifact, digestArtifactFromMetadata, identifyManifest, isWritablePath, type ArtifactManifest, type ArtifactRef, type Digest, type TaskContract } from '@loopwright/core';
import { type DelegatedCaptureOverlayEntryV2 } from './capture.js';
import { approvedState } from './config.js';
import { roleResourcesFor, Cycle } from './controller.js';
import { refuse, type ControllerDiagnostic } from './errors.js';
import { copyVerifiedFileReadOnly, STREAM_CHUNK_BYTES } from './files.js';
import { materializeContextFilesDir } from './handoff.js';
import { hash, same } from './schema.js';
import {
  attachVerifiedCasSeal,
  canonicalizeCandidateManifest,
  compareUtf16,
  isHostProtectedPath,
  materializeBaseline,
  overlayManifestBounds,
  type FrozenSource,
  type HostPathProtectionOptions,
} from './source.js';
import { ArtifactStore, privateDirectory, resolveCanonicalCasBlobPath } from './storage.js';
import {
  type AttemptHandoffExtract,
  type CasCandidateFile,
  type CompiledPlan,
  type ControllerAttempt,
  type PlannedRole,
} from './types.js';
import { isWritableCandidateFile, resolveCurrentFileModes } from './step.js';

/**
 * `role: null` materializes a check workspace (`command.v1`): every file writable, and `activeResources`
 * names the staged context because a check has no role to select resources.
 */
export async function materializeAttemptWorkspace(
  cycle: Cycle,
  runRoot: string,
  attemptId: string,
  role: PlannedRole | null,
  repair: ControllerAttempt['repair'],
  hostProtection: HostPathProtectionOptions,
  activeResources?: ReturnType<typeof roleResourcesFor>,
  handoffExtracts: readonly AttemptHandoffExtract[] = [],
  phase: ControllerDiagnostic['phase'] = 'execution',
): Promise<{ readonly candidateDir: string; readonly contextFiles: readonly string[] }> {
  const { context } = cycle;
  const { plan, loaded, source, owner, artifacts } = context;
  const state = approvedState(loaded);
  const excluded = [context.descriptor.repository, ...state.input.untrustedRoots];
  const workspacesRoot = join(resolve(runRoot), 'workspaces');
  const runWorkspaceDir = join(workspacesRoot, context.lock.spec.runId);
  const attemptWorkspaceDir = join(runWorkspaceDir, attemptId);
  const stagingWorkspaceDir = join(runWorkspaceDir, `.stage-${attemptId}`);
  const stagingCandidateDir = join(stagingWorkspaceDir, 'candidate');
  const stagingContextDir = join(stagingWorkspaceDir, 'context');
  const candidateDir = join(attemptWorkspaceDir, 'candidate');
  const contextDir = join(attemptWorkspaceDir, 'context');

  await privateDirectory(workspacesRoot, excluded);
  await privateDirectory(runWorkspaceDir, excluded);
  await rm(stagingWorkspaceDir, { recursive: true, force: true });
  await privateDirectory(stagingWorkspaceDir, excluded);
  await privateDirectory(stagingCandidateDir, excluded);
  await privateDirectory(stagingContextDir, excluded);

  try {
    if (role === null && activeResources === undefined) refuse('CONFIG_SCHEMA', '/spec/profiles/roles', phase);
    const effectiveTools = repair === 'format' ? [] : role?.policy.tools ?? [];
    const readOnlyRole = role !== null && (repair === 'format' || !effectiveTools.some(tool => tool === 'write' || tool === 'edit' || tool === 'delete' || tool === 'bash'));
    const modes = await resolveCurrentFileModes(context, cycle.head, cycle.candidate.files);

    if (source.version === 2) {
      await materializeBaseline(source, stagingCandidateDir, owner, cycle.deadline);
      await chmod(stagingCandidateDir, 0o700);
      const deletedSet = new Set(cycle.candidate.manifest.spec.deleted ?? []);
      for (const delPath of deletedSet) {
        await rm(join(stagingCandidateDir, delPath), { force: true });
      }
      for (const item of cycle.candidate.files) {
        const targetPath = join(stagingCandidateDir, item.name);
        await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
        await rm(targetPath, { recursive: true, force: true });
        if ('bytes' in item) {
          const file = await open(targetPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try {
            await file.writeFile(item.bytes);
            await file.sync();
          } finally {
            await file.close();
          }
        } else {
          const canonicalBlobPath = await resolveCanonicalCasBlobPath(artifacts.directory, item.digest.hex, item.blobPath, 'execution');
          await copyVerifiedFileReadOnly(canonicalBlobPath, targetPath, {
            expectedBytes: item.byteLength,
            expectedSha256: item.digest.hex,
            mode: 0o600,
            ownedSource: true,
            requireReadOnlySource: true,
            verifyCanonicalSource: true,
            path: item.name,
            phase: 'execution',
          });
        }
      }
      const allPaths = new Set<string>();
      for (const entry of source.baselineEntries ?? []) {
        if (!deletedSet.has(entry.name)) allPaths.add(entry.name);
      }
      for (const file of cycle.candidate.files) allPaths.add(file.name);
      for (const relPath of allPaths) {
        const gitMode = modes.get(relPath) ?? '100644';
        const writable = role === null || (!readOnlyRole && isWritableCandidateFile(relPath, plan.scope, hostProtection));
        const perm = gitMode === '100755' ? (writable ? 0o700 : 0o500) : (writable ? 0o600 : 0o400);
        await chmod(join(stagingCandidateDir, relPath), perm);
      }
    } else {
      for (const item of cycle.candidate.files) {
        const targetPath = join(stagingCandidateDir, item.name);
        await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
        const gitMode = modes.get(item.name) ?? '100644';
        const writable = role === null || (!readOnlyRole && isWritableCandidateFile(item.name, plan.scope, hostProtection));
        const perm = gitMode === '100755' ? (writable ? 0o700 : 0o500) : (writable ? 0o600 : 0o400);
        if ('bytes' in item) {
          const file = await open(targetPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, perm);
          try {
            await file.writeFile(item.bytes);
            await file.chmod(perm);
            await file.sync();
          } finally {
            await file.close();
          }
        } else {
          const canonicalBlobPath = await resolveCanonicalCasBlobPath(artifacts.directory, item.digest.hex, item.blobPath, 'execution');
          await copyVerifiedFileReadOnly(canonicalBlobPath, targetPath, {
            expectedBytes: item.byteLength,
            expectedSha256: item.digest.hex,
            mode: perm,
            ownedSource: true,
            requireReadOnlySource: true,
            verifyCanonicalSource: true,
            path: item.name,
            phase: 'execution',
          });
        }
      }
    }

    const effectiveResources = activeResources ?? (role === null ? refuse('CONFIG_SCHEMA', '/spec/profiles/roles', phase) : roleResourcesFor(loaded, plan, role.roleId));
    const stagedContextFiles = await materializeContextFilesDir(
      stagingContextDir,
      effectiveResources,
      handoffExtracts,
      artifacts.directory,
      phase,
    );

    const backupWorkspaceDir = join(runWorkspaceDir, `.prev-${attemptId}`);
    await rm(backupWorkspaceDir, { recursive: true, force: true });
    let movedPriorAside = false;
    if (await lstat(attemptWorkspaceDir).then(() => true, () => false)) {
      await rename(attemptWorkspaceDir, backupWorkspaceDir);
      movedPriorAside = true;
    }
    try {
      await rename(stagingWorkspaceDir, attemptWorkspaceDir);
    } catch (renameError) {
      if (movedPriorAside) {
        await rename(backupWorkspaceDir, attemptWorkspaceDir).catch(() => undefined);
      }
      throw renameError;
    }
    if (movedPriorAside) {
      await rm(backupWorkspaceDir, { recursive: true, force: true }).catch(() => undefined);
    }
    const contextFiles = stagedContextFiles.map(filePath => join(contextDir, relative(stagingContextDir, filePath)));
    return { candidateDir, contextFiles };
  } catch (error) {
    await rm(stagingWorkspaceDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function scanCandidateDirectory(
  candidateDir: string,
  source: FrozenSource,
  task: TaskContract,
  previousDigest: Digest,
  previousModes: ReadonlyMap<string, '100644' | '100755'>,
  disallowMutations: boolean,
  overlayConfig: CompiledPlan['budgets']['overlay'],
  artifacts: ArtifactStore,
  hostProtection: HostPathProtectionOptions,
): Promise<{
  readonly manifest: ArtifactManifest;
  readonly files: readonly CasCandidateFile[];
  readonly overlay: readonly DelegatedCaptureOverlayEntryV2[];
  readonly deleted: readonly string[];
}> {
  const bounds = overlayManifestBounds(overlayConfig);
  const v2BaseTree = source.version === 2 ? source.manifest.spec.baseTree! : undefined;
  const v2BaselineByPath =
    source.version === 2
      ? new Map((source.baselineEntries ?? []).map(entry => [entry.name, entry]))
      : undefined;
  const v1BaselineByPath =
    source.version === 1
      ? new Map(
          source.artifacts.map(artifact => [
            artifact.name,
            { byteLength: artifact.bytes.byteLength, mode: artifact.mode ?? ('100644' as const) },
          ]),
        )
      : undefined;
  let rootStat;
  try {
    rootStat = await lstat(candidateDir);
  } catch {
    refuse('ARTIFACT_INVALID', '', 'execution');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'execution');

  interface ScannedRegularEntry {
    readonly absPath: string;
    readonly name: string;
    readonly mode: '100644' | '100755';
    readonly byteLength: number;
    readonly sha256: string;
    readonly gitOid?: string | undefined;
  }

  const scannedFiles: ScannedRegularEntry[] = [];
  const seenPaths = new Set<string>();
  const streamChunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const probeByte = Buffer.allocUnsafe(1);
  let entriesSeen = 0;
  let knownOverlayFiles = 0;
  let knownOverlayBytes = 0;
  let knownClassicFiles = 0;
  let knownClassicBytes = 0;

  const visit = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 32) refuse('ARTIFACT_INVALID', '', 'execution');
    const dirEntries = await readdir(absDir, { withFileTypes: true });
    entriesSeen += dirEntries.length;
    if (entriesSeen > 131_072) refuse('OUTPUT_LIMIT', '', 'execution');
    dirEntries.sort((a, b) => compareUtf16(a.name, b.name));
    for (const d of dirEntries) {
      if (d.name.toLowerCase() === '.git' || Buffer.byteLength(d.name, 'utf8') > 255) refuse('ARTIFACT_INVALID', '', 'execution');
      const absPath = join(absDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const st = await lstat(absPath);
      if (st.isSymbolicLink()) refuse('ARTIFACT_INVALID', '', 'execution');
      if (st.isDirectory()) {
        await visit(absPath, relPath, depth + 1);
        continue;
      }
      if (!st.isFile() || st.nlink !== 1) refuse('ARTIFACT_INVALID', '', 'execution');
      if (!digestArtifact(relPath, new Uint8Array()).ok) refuse('ARTIFACT_INVALID', '', 'execution');

      const fh = await open(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      let byteLength: number;
      let mode: '100644' | '100755';
      let sha256: string;
      let gitOid: string | undefined;
      let sizeChangedOrAdded = false;
      try {
        const fst = await fh.stat();
        if (fst.dev !== st.dev || fst.ino !== st.ino || fst.nlink !== 1 || !fst.isFile() || fst.size !== st.size) {
          refuse('ARTIFACT_INVALID', '', 'execution');
        }
        if (source.version === 2) {
          const baseEntry = v2BaselineByPath!.get(relPath);
          sizeChangedOrAdded = baseEntry === undefined || baseEntry.byteLength !== fst.size;
          if (sizeChangedOrAdded) {
            if (isHostProtectedPath(relPath, hostProtection)) {
              refuse('ARTIFACT_INVALID', '', 'execution');
            }
            if (
              fst.size > bounds.perFileMaxBytes ||
              knownOverlayFiles + 1 > bounds.maxFiles ||
              knownOverlayBytes + fst.size > bounds.maxBytes
            ) {
              refuse('OUTPUT_LIMIT', '', 'execution');
            }
            knownOverlayFiles += 1;
            knownOverlayBytes += fst.size;
          }
        } else {
          const baseEntry = v1BaselineByPath!.get(relPath);
          const observedMode: '100644' | '100755' = (fst.mode & 0o111) !== 0 ? '100755' : '100644';
          if (
            (baseEntry === undefined || baseEntry.byteLength !== fst.size || baseEntry.mode !== observedMode)
            && isHostProtectedPath(relPath, hostProtection)
          ) {
            refuse('ARTIFACT_INVALID', '', 'execution');
          }
          if (
            fst.size > bounds.perFileMaxBytes ||
            knownClassicFiles + 1 > bounds.maxFiles ||
            knownClassicBytes + fst.size > bounds.maxBytes
          ) {
            refuse('OUTPUT_LIMIT', '', 'execution');
          }
          knownClassicFiles += 1;
          knownClassicBytes += fst.size;
        }
        const shaHasher = createHash('sha256');
        const gitHasher =
          v2BaseTree !== undefined
            ? createHash(v2BaseTree.objectFormat === 'sha256' ? 'sha256' : 'sha1').update(`blob ${fst.size}\0`, 'utf8')
            : null;
        let offset = 0;
        while (offset < fst.size) {
          const toRead = Math.min(streamChunk.length, fst.size - offset);
          const { bytesRead } = await fh.read(streamChunk, 0, toRead, offset);
          if (bytesRead <= 0) break;
          const slice = streamChunk.subarray(0, bytesRead);
          shaHasher.update(slice);
          gitHasher?.update(slice);
          offset += bytesRead;
        }
        const { bytesRead: extraBytes } = await fh.read(probeByte, 0, 1, offset);
        const after = await fh.stat();
        if (
          extraBytes !== 0 ||
          offset !== fst.size ||
          after.dev !== fst.dev ||
          after.ino !== fst.ino ||
          after.nlink !== 1 ||
          !after.isFile() ||
          after.size !== fst.size ||
          after.mtimeMs !== fst.mtimeMs ||
          after.ctimeMs !== fst.ctimeMs
        ) {
          refuse('ARTIFACT_INVALID', '', 'execution');
        }
        byteLength = fst.size;
        mode = (fst.mode & 0o111) !== 0 ? '100755' : '100644';
        sha256 = shaHasher.digest('hex');
        gitOid = gitHasher?.digest('hex');
      } finally {
        await fh.close();
      }
      if (source.version === 2 && !sizeChangedOrAdded) {
        const baseEntry = v2BaselineByPath!.get(relPath);
        if (baseEntry !== undefined && gitOid !== baseEntry.oid) {
          if (isHostProtectedPath(relPath, hostProtection)) {
            refuse('ARTIFACT_INVALID', '', 'execution');
          }
          if (
            byteLength > bounds.perFileMaxBytes ||
            knownOverlayFiles + 1 > bounds.maxFiles ||
            knownOverlayBytes + byteLength > bounds.maxBytes
          ) {
            refuse('OUTPUT_LIMIT', '', 'execution');
          }
          knownOverlayFiles += 1;
          knownOverlayBytes += byteLength;
        }
      }
      seenPaths.add(relPath);
      scannedFiles.push({ absPath, name: relPath, mode, byteLength, sha256, gitOid });
    }
  };

  await visit(candidateDir, '', 1);
  scannedFiles.sort((a, b) => compareUtf16(a.name, b.name));

  if (source.version === 2) {
    const baseTree = v2BaseTree!;
    const baselineByPath = v2BaselineByPath!;
    const deleted: string[] = [];
    for (const baseEntry of source.baselineEntries ?? []) {
      if (!seenPaths.has(baseEntry.name)) {
        if (isHostProtectedPath(baseEntry.name, hostProtection)) refuse('ARTIFACT_INVALID', '', 'execution');
        deleted.push(baseEntry.name);
      }
    }
    deleted.sort(compareUtf16);
    const overlay: DelegatedCaptureOverlayEntryV2[] = [];
    const files: CasCandidateFile[] = [];
    const manifestEntries: ArtifactRef[] = [];
    let totalOverlayBytes = 0;
    for (const file of scannedFiles) {
      const baseEntry = baselineByPath.get(file.name);
      const expectedMode = previousModes.get(file.name) ?? baseEntry?.mode ?? '100644';
      if (baseEntry && file.gitOid === baseEntry.oid) {
        if (file.mode !== expectedMode) {
          refuse('ARTIFACT_INVALID', '', 'execution');
        }
        continue;
      }
      if (disallowMutations && file.mode !== expectedMode) {
        refuse('ARTIFACT_INVALID', '', 'execution');
      }
      const effectiveMode = disallowMutations ? expectedMode : file.mode;
      if (isHostProtectedPath(file.name, hostProtection)) refuse('ARTIFACT_INVALID', '', 'execution');
      if (
        file.byteLength > bounds.perFileMaxBytes ||
        overlay.length >= bounds.maxFiles ||
        (totalOverlayBytes += file.byteLength) > bounds.maxBytes
      ) {
        refuse('OUTPUT_LIMIT', '', 'execution');
      }
      const pointer = await artifacts.putCasBlobFromFile(file.name, file.absPath, bounds.perFileMaxBytes, {
        gitObjectFormat: baseTree.objectFormat,
      });
      if (
        pointer.sha256 !== file.sha256
        || pointer.byteLength !== file.byteLength
        || (pointer.verifiedSeal !== undefined && file.gitOid !== undefined && pointer.verifiedSeal.gitOid !== file.gitOid)
      ) {
        refuse('ARTIFACT_INVALID', '', 'execution');
      }
      const ref = digestArtifactFromMetadata(file.name, {
        digest: { algorithm: 'sha256', hex: pointer.sha256 },
        byteLength: pointer.byteLength,
      });
      if (!ref.ok) refuse('ARTIFACT_INVALID', '', 'execution');
      overlay.push({
        name: file.name,
        mode: effectiveMode,
        sha256: pointer.sha256,
        byteLength: pointer.byteLength,
        blobRef: pointer.blobRef,
      });
      const casFile: CasCandidateFile = {
        name: file.name,
        byteLength: pointer.byteLength,
        digest: ref.value.digest,
        blobPath: pointer.path,
        mode: effectiveMode,
      };
      if (pointer.verifiedSeal !== undefined) {
        attachVerifiedCasSeal(casFile, pointer.verifiedSeal);
      }
      files.push(casFile);
      manifestEntries.push(ref.value);
    }
    const identified = identifyManifest(
      canonicalizeCandidateManifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'ArtifactManifest',
        metadata: { id: 'candidate' },
        spec: { baseTree, entries: manifestEntries, deleted },
      }),
      bounds.options,
    );
    if (!identified.ok) refuse('ARTIFACT_INVALID', '', 'execution');
    if (disallowMutations && !same(identified.value.digest, previousDigest)) {
      refuse('ARTIFACT_INVALID', '', 'execution');
    }
    return { manifest: identified.value.manifest, files, overlay, deleted };
  }

  // source.version === 1 (classic mode)
  if (scannedFiles.length > bounds.maxFiles) refuse('OUTPUT_LIMIT', '', 'execution');
  let totalBytes = 0;
  const baselineByPath = new Map(
    source.artifacts.map(item => [
      item.name,
      { byteLength: item.bytes.byteLength, sha256: hash(item.bytes).hex, mode: item.mode ?? ('100644' as const) },
    ]),
  );
  const scannedNames = new Set(scannedFiles.map(item => item.name));
  const deleted: string[] = [];
  for (const baseName of baselineByPath.keys()) {
    if (!scannedNames.has(baseName)) {
      if (isHostProtectedPath(baseName, hostProtection)) refuse('ARTIFACT_INVALID', '', 'execution');
      deleted.push(baseName);
    }
  }
  deleted.sort(compareUtf16);
  const overlay: DelegatedCaptureOverlayEntryV2[] = [];
  const files: CasCandidateFile[] = [];
  const manifestEntries: ArtifactRef[] = [];
  for (const file of scannedFiles) {
    const baseInfo = baselineByPath.get(file.name);
    const expectedMode = previousModes.get(file.name) ?? baseInfo?.mode ?? '100644';
    if (disallowMutations && file.mode !== expectedMode) {
      refuse('ARTIFACT_INVALID', '', 'execution');
    }
    const effectiveMode = disallowMutations ? expectedMode : file.mode;
    const modeChangedFromBaseline = baseInfo !== undefined && baseInfo.mode !== effectiveMode;
    const modifiedOrAdded =
      baseInfo === undefined
      || baseInfo.byteLength !== file.byteLength
      || baseInfo.sha256 !== file.sha256
      || modeChangedFromBaseline;
    if (modifiedOrAdded && isHostProtectedPath(file.name, hostProtection)) {
      refuse('ARTIFACT_INVALID', '', 'execution');
    }
    if (modeChangedFromBaseline) {
      if (baseInfo.byteLength === file.byteLength && baseInfo.sha256 === file.sha256) {
        refuse('ARTIFACT_INVALID', '', 'execution');
      }
      const writable = isWritablePath(task, file.name);
      if (!writable.ok || !writable.value) {
        refuse('ARTIFACT_INVALID', '', 'execution');
      }
    }
    if (file.byteLength > bounds.perFileMaxBytes || (totalBytes += file.byteLength) > bounds.maxBytes) {
      refuse('OUTPUT_LIMIT', '', 'execution');
    }
    const pointer = !modifiedOrAdded
      ? (await artifacts.tryReuseCasBlob(file.name, file.sha256, file.byteLength))
        ?? await artifacts.putCasBlobFromFile(file.name, file.absPath, bounds.perFileMaxBytes)
      : await artifacts.putCasBlobFromFile(file.name, file.absPath, bounds.perFileMaxBytes);
    if (pointer.sha256 !== file.sha256 || pointer.byteLength !== file.byteLength) {
      refuse('ARTIFACT_INVALID', '', 'execution');
    }
    const ref = digestArtifactFromMetadata(file.name, {
      digest: { algorithm: 'sha256', hex: pointer.sha256 },
      byteLength: pointer.byteLength,
    });
    if (!ref.ok) refuse('ARTIFACT_INVALID', '', 'execution');
    overlay.push({
      name: file.name,
      mode: effectiveMode,
      sha256: pointer.sha256,
      byteLength: pointer.byteLength,
      blobRef: pointer.blobRef,
    });
    files.push({
      name: file.name,
      byteLength: pointer.byteLength,
      digest: ref.value.digest,
      blobPath: pointer.path,
      mode: effectiveMode,
    });
    manifestEntries.push(ref.value);
  }
  const identified = identifyManifest(
    canonicalizeCandidateManifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'ArtifactManifest',
      metadata: { id: 'candidate' },
      spec: { entries: manifestEntries },
    }),
    bounds.options,
  );
  if (!identified.ok) refuse('ARTIFACT_INVALID', '', 'execution');
  if (disallowMutations && !same(identified.value.digest, previousDigest)) {
    refuse('ARTIFACT_INVALID', '', 'execution');
  }
  return { manifest: identified.value.manifest, files, overlay, deleted };
}
