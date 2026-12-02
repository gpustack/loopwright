export { MemoryDiagnosticError, diagnostic, fail, digestEqual, canonical, hashDomain, digestBytes, storeDigestOf,
  incidentReferenceDigest, syntheticIncidentArtifact, memoryIdentifierPattern, hasControlCharacter, hardwareMemoryScopeSchema,
  memoryEntrySchema, memoryStoreIndexSchema, memoryProposalSchema, renderEntryMarkdown, serializeMemoryStoreIndex,
  parseEntryMarkdown, unifiedFileDiff, MEMORY_STORE_DIGEST_DOMAIN, MEMORY_ENTRY_HEADER_FENCE, MEMORY_CREDENTIAL_PATTERNS } from './schema.js';
export { MEMORY_ROOT, normalizeMemoryRoot, memoryDirectoryFor, forbiddenMemoryArtifactName, isMemoryManagedPath, emptyMemoryStoreIndex,
  loadMemoryStore, computeCodeFingerprint, compileScopePattern, matchScopePattern, entryFileBytes, projectMemoryStore,
  ensureMemoryDirectories } from './store.js';
export {
  DEFAULT_MEMORY_TTL_DAYS,
  DEFAULT_MEMORY_TTL_MS,
  DEFAULT_MEMORY_MAX_ENTRIES,
  DEFAULT_MEMORY_MAX_PROMPT_ENTRIES,
  DEFAULT_MEMORY_MAX_PROMPT_BYTES,
  MAX_MEMORY_ENTRY_FILE_BYTES,
  MAX_MEMORY_INDEX_FILE_BYTES,
  MAX_MEMORY_INDEX_BLOB_BYTES,
} from './types.js';
export { selectActiveMemory, bindMemorySnapshotToResource, memorySnapshotBindingMatches, memorySnapshotResourceId } from './selector.js';
export { finalizeRunMemory, resolveSettledCycleContext, type ResolvedSettledCycleContext } from './finalizer.js';
export { verifyMemoryProposal, verifyRebasedProposal, MEMORY_INJECTION_PATTERNS } from './verifier.js';
export { applyMemoryProposalCAS } from './cas.js';
export { evaluateCompactionPolicy, buildCompactionSummary, restoreFromCompactionLedger } from './compaction.js';
export type { HardwareMemoryScope, MemoryEntryKind, MemoryEvidenceRef, MemoryEntryScope, MemoryEntrySourceRef, MemoryEntryValidity, MemoryEntry,
  RetiredMemoryEntry, MemoryStoreIndex, MemoryOperation, MemoryProposal, MemoryGateName, MemoryGateStatus, MemoryErrorCode,
  MemoryDiagnostic, MemoryGateResult, MemoryVerificationReport, MemoryVerificationInput, MemoryExclusionReason,
  ExcludedMemoryEntry, ActiveMemorySnapshot, MemorySelectorInput, MemoryBudgetLedger, SettledRunSummary, MemoryCuratorRequest,
  MemoryCuratorPort, MemoryFinalizerConfig, SettledCycleContext, MemoryFinalizerInput, MemoryFinalizerOutcome,
  MemoryModifiedFile, SeparateMemoryPullRequestSpec, MemoryCASInput, MemoryCASRefusal, MemoryCASResult, CompactionTrigger,
  CompactionPolicyInput, CompactionDecision, CompactionSummaryInput, CompactionCheckpointSummary, CompactionLedgerState,
  CompactionRestoreInput, CompactionRestoreResult, MemoryTrustedResource } from './types.js';
