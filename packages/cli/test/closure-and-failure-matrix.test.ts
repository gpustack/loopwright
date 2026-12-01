import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOSURE_CAPABILITY_LEDGER, CLOSURE_EVIDENCE_MISSING, CLOSURE_EVIDENCE_UNTRUSTED, CLOSURE_FALSIFICATION_FORBIDDEN, evaluateClosureMatrix, verifyClosureLedgerIntegrity, type ClosureCapabilityEntry, type ClosureMatrixReport } from '../src/closure.js';
import { INTEGRATED_FAILURE_SCENARIO_IDS, runIntegratedFailureMatrix } from '../src/failure-matrix.js';
import { closureExitCode } from '../src/main.js';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
let cachedFullClosureReport: Promise<ClosureMatrixReport> | null = null;
function getFullClosureReport(): Promise<ClosureMatrixReport> {
  cachedFullClosureReport ??= evaluateClosureMatrix({ repoRoot: REPO_ROOT, verifyFailures: true });
  return cachedFullClosureReport;
}
test('closure: freezes the 26-row ledger with honest summary counts', () => {
  assert.equal(Object.isFrozen(CLOSURE_CAPABILITY_LEDGER), true);
  assert.equal(CLOSURE_CAPABILITY_LEDGER.length, 26);
  for (const entry of CLOSURE_CAPABILITY_LEDGER) {
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(entry.evidencePaths), true);
    assert.ok(entry.title.length > 0 && entry.closureCriterion.length > 0 && entry.residualBoundary.length > 0);
    assert.ok(entry.evidencePaths.length >= 1);
    if (entry.evidenceLevel !== 'unprovisioned_external') assert.equal(entry.verificationStatus, 'passed');
    else assert.ok(entry.disposition !== 'closed_local' || entry.unlockPrerequisite !== null || entry.verificationStatus !== 'passed');
  }
  const ids = new Set(CLOSURE_CAPABILITY_LEDGER.map(entry => entry.id));
  assert.equal(ids.size, 26);
  assert.equal(CLOSURE_CAPABILITY_LEDGER.filter(entry => entry.disposition === 'closed_local').length, 20);
  assert.equal(CLOSURE_CAPABILITY_LEDGER.filter(entry => entry.disposition === 'blocked_external').length, 4);
  assert.equal(CLOSURE_CAPABILITY_LEDGER.filter(entry => entry.disposition === 'deferred_owned').length, 2);
  assert.equal(CLOSURE_CAPABILITY_LEDGER.filter(entry => entry.evidenceLevel === 'unprovisioned_external').length, 6);
  const hostProfileRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'qualified-host-clock-and-storage-profile')!;
  assert.equal(hostProfileRow.ownerPackage, '@loopwright/taskpack');
  assert.ok(hostProfileRow.evidencePaths.includes('packages/taskpack/src/qualification.ts'));
  assert.ok(hostProfileRow.evidencePaths.includes('packages/taskpack/src/sandbox.ts'));
  const oauthRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'interactive-mcp-oauth-browser-flow')!;
  assert.equal(oauthRow.ownerPackage, '@loopwright/taskpack');
  assert.deepEqual(oauthRow.evidencePaths, ['packages/taskpack/src/qualification.ts']);
  const external = CLOSURE_CAPABILITY_LEDGER.filter(entry => entry.evidenceLevel === 'unprovisioned_external');
  for (const entry of external) { assert.notEqual(entry.verificationStatus, 'passed'); assert.ok(entry.unlockPrerequisite !== null && entry.unlockPrerequisite.length > 0); }
  const accelRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'external-build-and-accelerator-matrix')!;
  assert.equal(accelRow.disposition, 'blocked_external');
  assert.equal(accelRow.verificationStatus, 'blocked');
  assert.equal(accelRow.evidenceLevel, 'unprovisioned_external');
  assert.deepEqual(accelRow.evidencePaths, [
    'packages/hardware-runner/src/relay-server.ts',
    'packages/hardware-runner/src/worker.ts',
    'packages/hardware-runner/src/evaluator.ts',
    'packages/hardware-runner/test/e2e-nat-loopback.test.ts',
    'docs/configuration/sandbox-backends.md',
  ]);
  const commandDirectRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'managed-controller-command-v1-direct')!;
  assert.equal(commandDirectRow.disposition, 'closed_local');
  assert.equal(commandDirectRow.verificationStatus, 'passed');
  assert.equal(commandDirectRow.evidenceLevel, 'unit_and_integration');
  assert.equal(commandDirectRow.ownerPackage, '@loopwright/controller');
  assert.deepEqual(commandDirectRow.evidencePaths, [
    'packages/core/src/local-check-contract.ts',
    'packages/controller/src/local-check.ts',
    'packages/controller/test/local-check.test.ts',
    'packages/controller/test/local-check-integration.test.ts',
    'packages/controller/test/recovery-cycle.test.ts',
  ]);
  const execRoleRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'managed-controller-exec-role-adapter')!;
  assert.equal(execRoleRow.disposition, 'closed_local');
  assert.equal(execRoleRow.verificationStatus, 'passed');
  assert.equal(execRoleRow.evidenceLevel, 'unit_and_integration');
  assert.equal(execRoleRow.ownerPackage, '@loopwright/controller');
  assert.deepEqual(execRoleRow.evidencePaths, [
    'packages/controller/src/exec-role.ts',
    'packages/controller/test/exec-role.test.ts',
    'packages/controller/test/exec-role-integration.test.ts',
    'packages/controller/test/exec-usage.test.ts',
    'packages/controller/test/recovery-owner.test.ts',
  ]);
  const inProcessGateRow = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'in-process-benchmark-gate-hardware')!;
  assert.equal(inProcessGateRow.disposition, 'blocked_external');
  assert.equal(inProcessGateRow.verificationStatus, 'blocked');
  assert.equal(inProcessGateRow.evidenceLevel, 'unprovisioned_external');
  assert.equal(inProcessGateRow.ownerPackage, '@loopwright/hardware-runner');
  assert.deepEqual(inProcessGateRow.evidencePaths, [
    'packages/hardware-runner/test/bwrap-namespace-probe.test.ts',
    'packages/hardware-runner/test/fixtures/bwrap-namespace-probe/evidence/restricted-probe-output.jsonl',
  ]);
});
test('closure: evaluates the committed repository evidence with clean integrity', async () => {
  const report = await evaluateClosureMatrix({ repoRoot: REPO_ROOT });
  assert.equal(report.version, 1);
  assert.equal(report.integrity.ok, true, JSON.stringify(report.integrity.failures));
  assert.ok(report.integrity.checkedFiles >= 26);
  assert.equal(report.falsificationDetected, false);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.summary.total, 26);
  assert.equal(report.summary.closedLocal, 20);
  assert.equal(report.summary.blockedExternal, 4);
  assert.equal(report.summary.deferredOwned, 2);
  assert.equal(report.summary.unprovisionedExternal, 6);
  assert.equal(report.summary.passed, 20);
  assert.equal(report.failureMatrix, null);
  assert.equal(closureExitCode(report, false), 0);
  assert.equal(closureExitCode(report, true), 4);
});
test('closure: auto-runs the failure matrix when verifyFailures is set', { timeout: 60000 }, async () => {
  const report = await getFullClosureReport();
  assert.equal(report.integrity.ok, true, JSON.stringify(report.integrity.failures));
  assert.equal(report.falsificationDetected, false);
  assert.notEqual(report.failureMatrix, null);
  assert.equal(report.failureMatrix?.total, 14);
  assert.equal(report.failureMatrix?.allPassed, true);
  assert.equal(closureExitCode(report, true), 0);
});
test('closure: refuses unprovisioned external upgrades without a hash-bound receipt', async () => {
  const external = CLOSURE_CAPABILITY_LEDGER.find(entry => entry.id === 'external-build-and-accelerator-matrix')!;
  const forged: ClosureCapabilityEntry = { ...external, disposition: 'closed_local', verificationStatus: 'passed' };
  const detected = await evaluateClosureMatrix({ entries: [forged] });
  assert.equal(detected.falsificationDetected, true);
  assert.ok(detected.diagnostics.some(diagnostic => diagnostic.code === CLOSURE_FALSIFICATION_FORBIDDEN && diagnostic.capabilityId === external.id));
  const malformed = await evaluateClosureMatrix({ entries: [{ ...forged, unlockPrerequisite: null }], receipts: [{ capabilityId: external.id, targetEnvironment: 'qualified', artifactSha256: 'short', verifierSignature: 'zz', issuedAtMs: -1 }] });
  assert.equal(malformed.falsificationDetected, true);
  const receipt = { capabilityId: external.id, targetEnvironment: 'qualified-builder', artifactSha256: 'a'.repeat(64), verifierSignature: 'b'.repeat(64), issuedAtMs: 1 } as const;
  const accepted = await evaluateClosureMatrix({ entries: [{ ...forged, unlockPrerequisite: null }], receipts: [receipt] });
  assert.equal(accepted.falsificationDetected, false);
  assert.equal(accepted.diagnostics.length, 0);

  const hwRunnerEntry: ClosureCapabilityEntry = {
    ...external,
    ownerPackage: '@loopwright/hardware-runner',
  };
  const hwBlocked = await evaluateClosureMatrix({ entries: [hwRunnerEntry] });
  assert.equal(hwBlocked.falsificationDetected, false);
  assert.deepEqual(hwBlocked.diagnostics, []);
  const hwForged = await evaluateClosureMatrix({
    entries: [{ ...hwRunnerEntry, disposition: 'closed_local', verificationStatus: 'passed', unlockPrerequisite: null }],
  });
  assert.equal(hwForged.falsificationDetected, true);
  assert.ok(hwForged.diagnostics.some(diagnostic => diagnostic.code === CLOSURE_FALSIFICATION_FORBIDDEN));

  const evoRow: ClosureCapabilityEntry = {
    ...CLOSURE_CAPABILITY_LEDGER[0]!,
    ownerPackage: '@loopwright/evolution',
  };
  const evoAccepted = await evaluateClosureMatrix({ entries: [evoRow] });
  assert.equal(evoAccepted.falsificationDetected, false);
  assert.deepEqual(evoAccepted.diagnostics, []);

  const evoExternal: ClosureCapabilityEntry = {
    ...external,
    ownerPackage: '@loopwright/evolution',
  };
  const evoBlocked = await evaluateClosureMatrix({ entries: [evoExternal] });
  assert.equal(evoBlocked.falsificationDetected, false);
  assert.deepEqual(evoBlocked.diagnostics, []);
  const evoForged = await evaluateClosureMatrix({
    entries: [{ ...evoExternal, disposition: 'closed_local', verificationStatus: 'passed', unlockPrerequisite: null }],
  });
  assert.equal(evoForged.falsificationDetected, true);
  assert.ok(evoForged.diagnostics.some(diagnostic => diagnostic.code === CLOSURE_FALSIFICATION_FORBIDDEN));
});
test('closure: verifies evidence containment and refuses missing or symlinked files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lw-closure-integrity-'));
  try {
    await mkdir(join(root, 'packages', 'demo'), { recursive: true });
    await writeFile(join(root, 'packages', 'demo', 'real.ts'), 'export {};\n', { mode: 0o600 });
    await writeFile(join(root, 'outside.txt'), 'secret', { mode: 0o600 });
    await symlink(join(root, 'outside.txt'), join(root, 'packages', 'demo', 'link.ts'));
    const entry = (id: string, ...paths: string[]): ClosureCapabilityEntry => ({ ...CLOSURE_CAPABILITY_LEDGER[0]!, id: id as ClosureCapabilityEntry['id'], evidencePaths: paths });
    const entries = [entry('exclusive-owner-and-unknown-usage', 'packages/demo/real.ts'), entry('frozen-runner-parity-corpus', 'packages/demo/missing.ts'), entry('duplicate-json-pointer-rejection', 'packages/demo/link.ts'), entry('immutable-elapsed-clock-basis', '../outside.txt')];
    const verified = await verifyClosureLedgerIntegrity(root, entries);
    assert.equal(verified.ok, false);
    const byId = new Map(verified.failures.map(failure => [failure.capabilityId, failure]));
    assert.equal(byId.get('frozen-runner-parity-corpus')?.code, CLOSURE_EVIDENCE_MISSING);
    assert.equal(byId.get('duplicate-json-pointer-rejection')?.code, CLOSURE_EVIDENCE_UNTRUSTED);
    assert.equal(byId.get('immutable-elapsed-clock-basis')?.code, CLOSURE_EVIDENCE_UNTRUSTED);
    assert.equal(verified.checkedFiles, 1);
    await symlink(join(root, 'packages', 'demo'), join(root, 'packages', 'alias'));
    const throughAlias = await verifyClosureLedgerIntegrity(root, [entry('controller-recovery-cancellation-and-cli-surface', 'packages/alias/real.ts')]);
    assert.equal(throughAlias.ok, false);
    assert.equal(throughAlias.failures[0]?.code, CLOSURE_EVIDENCE_UNTRUSTED);
    assert.match(String(throughAlias.failures[0]?.detail), /symlink/);
    const evaluated = await evaluateClosureMatrix({ repoRoot: root, entries });
    assert.equal(evaluated.integrity.ok, false);
    assert.ok(evaluated.diagnostics.some(diagnostic => diagnostic.code === 'CAPABILITY_UNSUPPORTED' && diagnostic.capabilityId === 'immutable-elapsed-clock-basis'));
    assert.equal(closureExitCode(evaluated, false), 3);
    const withoutShapeError: ClosureMatrixReport = { ...evaluated, diagnostics: [] };
    assert.equal(closureExitCode(withoutShapeError, false), 8);
    await mkdir(join(root, '.github', 'workflows'), { recursive: true });
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'name: CI\n', { mode: 0o600 });
    const withRegularWorkflow = await verifyClosureLedgerIntegrity(root, [entries[0]!]);
    assert.equal(withRegularWorkflow.ok, true);
    await writeFile(join(root, '.github', 'workflows', 'untrusted.sh'), '#!/bin/sh\n', { mode: 0o600 });
    const withNonYamlWorkflow = await verifyClosureLedgerIntegrity(root, [entries[0]!]);
    assert.equal(withNonYamlWorkflow.ok, false);
    assert.ok(withNonYamlWorkflow.failures.some(failure => failure.path === '.github/workflows' && failure.code === CLOSURE_EVIDENCE_UNTRUSTED));
    await rm(join(root, '.github', 'workflows', 'untrusted.sh'));
    await symlink(join(root, 'outside.txt'), join(root, '.github', 'workflows', 'linked.yml'));
    const withSymlinkWorkflow = await verifyClosureLedgerIntegrity(root, [entries[0]!]);
    assert.equal(withSymlinkWorkflow.ok, false);
    assert.ok(withSymlinkWorkflow.failures.some(failure => failure.path === '.github/workflows' && failure.code === CLOSURE_EVIDENCE_UNTRUSTED));
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('closure: the full 14-scenario matrix passes against real public APIs', { timeout: 60000 }, async () => {
  const expected = [...INTEGRATED_FAILURE_SCENARIO_IDS];
  assert.equal(expected.length, 14);
  assert.equal(new Set(expected).size, 14);
  const fullReport = await getFullClosureReport();
  assert.notEqual(fullReport.failureMatrix, null);
  const report = fullReport.failureMatrix!;
  assert.equal(report.version, 1);
  assert.equal(report.total, 14);
  assert.equal(report.passed, 14);
  assert.equal(report.failed, 0);
  assert.equal(report.allPassed, true);
  assert.deepEqual(report.scenarios.map(scenario => scenario.scenarioId).sort(), expected.sort());
  const codes = new Map(report.scenarios.map(scenario => [scenario.scenarioId, scenario.diagnosticCode]));
  assert.equal(codes.get('malformed_or_conflicting_json_submission'), 'JSON_DUPLICATE_MEMBER');
  assert.equal(codes.get('forged_test_pass_without_verifier_evidence'), 'EVIDENCE_CONTRADICTORY');
  assert.equal(codes.get('provider_and_decision_deadline_timeout'), 'DECISION_DEADLINE_EXCEEDED');
  assert.equal(codes.get('concurrent_owner_and_budget_exhaustion'), 'OWNER_HELD');
  assert.equal(codes.get('expired_or_stale_gate_token_rejection'), 'AUTHORITY_REFUSED');
  assert.equal(codes.get('mutated_pr_head_publication_abort'), 'RECEIPT_CONFLICT');
  assert.equal(codes.get('compaction_pending_operation_preservation'), 'COMPACTION_AUTHORITY_VIOLATION');
  assert.equal(codes.get('untrusted_taskpack_and_oauth_boundary_refusal'), 'MCP_OAUTH_UNSUPPORTED');
  const scenario13 = report.scenarios.find(scenario => scenario.scenarioId === 'untrusted_taskpack_and_oauth_boundary_refusal')!;
  assert.ok(scenario13.assertions.some(claim => claim.includes('SANDBOX_CAPABILITY_INSUFFICIENT')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('macOS Seatbelt profile')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('Linux Bubblewrap command')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('TASKPACK_HOST_BINDING_INVALID')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('allowWorkflowWrites')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('TASKPACK_UNTRUSTED_INTERPOLATION')));
  assert.ok(scenario13.assertions.some(claim => claim.includes('spec.vars')));
  assert.equal(codes.get('decision_authority_escalation_refusal'), 'DECISION_AUTHORITY_VIOLATION');
  for (const scenario of report.scenarios) { assert.ok(scenario.assertions.length > 0, scenario.scenarioId); assert.ok(scenario.elapsedMs >= 0); }
  assert.equal(closureExitCode({ version: 1, integrity: { ok: true, checkedFiles: 26, failures: [] }, falsificationDetected: false, diagnostics: [], summary: { total: 26, closedLocal: 20, deferredOwned: 2, blockedExternal: 4, unprovisionedExternal: 6, passed: 20 }, failureMatrix: report } as ClosureMatrixReport, true), 0);
});
test('closure: one injected scenario failure flips the report and maps to exit 4', { timeout: 60000 }, async () => {
  const scenarioOverrides: NonNullable<Parameters<typeof runIntegratedFailureMatrix>[0]>['scenarioOverrides'] = {};
  for (const id of INTEGRATED_FAILURE_SCENARIO_IDS) {
    scenarioOverrides[id] = id === 'stale_memory_source_exclusion'
      ? () => ({ scenarioId: id, passed: false, diagnosticCode: 'INJECTED_FAULT', assertions: ['injected'], elapsedMs: 0 })
      : () => ({ scenarioId: id, passed: true, diagnosticCode: null, assertions: ['stubbed pass'], elapsedMs: 0 });
  }
  const report = await runIntegratedFailureMatrix({ scenarioOverrides });
  assert.equal(report.allPassed, false);
  assert.equal(report.failed, 1);
  assert.equal(report.passed, 13);
  assert.equal(report.scenarios.find(scenario => !scenario.passed)?.diagnosticCode, 'INJECTED_FAULT');
  const withIntegrity: ClosureMatrixReport = { version: 1, integrity: { ok: true, checkedFiles: 26, failures: [] }, falsificationDetected: false, diagnostics: [], summary: { total: 26, closedLocal: 20, deferredOwned: 2, blockedExternal: 4, unprovisionedExternal: 6, passed: 20 }, failureMatrix: report };
  assert.equal(closureExitCode(withIntegrity, true), 4);
  const falsified: ClosureMatrixReport = { ...withIntegrity, falsificationDetected: true };
  assert.equal(closureExitCode(falsified, true), 3);
  const missingEvidence: ClosureMatrixReport = { ...withIntegrity, integrity: { ok: false, checkedFiles: 0, failures: [{ capabilityId: null, path: '.', code: CLOSURE_EVIDENCE_UNTRUSTED, detail: 'root missing' }] } };
  assert.equal(closureExitCode(missingEvidence, true), 8);
  const wrongCounts: ClosureMatrixReport = { ...withIntegrity, failureMatrix: { version: 1, total: 14, passed: 14, failed: 0, allPassed: true, scenarios: [] }, summary: { ...withIntegrity.summary, closedLocal: 19 } };
  assert.equal(closureExitCode(wrongCounts, true), 3);
  const unsupported: ClosureMatrixReport = { ...withIntegrity, diagnostics: [{ code: 'CAPABILITY_UNSUPPORTED', capabilityId: null, path: '/entries/0', detail: 'shape' }] };
  assert.equal(closureExitCode(unsupported, false), 3);
});
test('closure: production subprocess audits the repository and refuses unusable roots', { timeout: 60000 }, () => {
  const clean = spawnSync(process.execPath, [MAIN, 'closure', '--json'], { encoding: 'utf8', timeout: 30000, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const envelope = JSON.parse(clean.stdout);
  assert.equal(envelope.kind, 'closure');
  assert.equal(envelope.sequence, 1);
  assert.equal(envelope.runId, null);
  assert.equal(envelope.data.summary.closedLocal, 20);
  assert.equal(envelope.data.summary.unprovisionedExternal, 6);
  assert.equal(envelope.data.summary.blockedExternal, 4);
  assert.equal(envelope.data.summary.deferredOwned, 2);
  assert.equal(envelope.data.integrity.ok, true);
  const missingRoot = spawnSync(process.execPath, [MAIN, 'closure', '--repo', join(tmpdir(), 'lw-closure-missing-root'), '--json'], { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(missingRoot.status, 8, missingRoot.stdout + missingRoot.stderr);
  const envelope8 = JSON.parse(missingRoot.stdout);
  assert.equal(envelope8.kind, 'closure');
  assert.equal(envelope8.data.integrity.ok, false);
  const usage = spawnSync(process.execPath, [MAIN, 'closure', '--bogus'], { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(usage.status, 2, usage.stdout + usage.stderr);
  const help = spawnSync(process.execPath, [MAIN, '--help'], { encoding: 'utf8', timeout: 15000, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /closure \[--repo DIR\]/);
});
