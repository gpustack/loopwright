import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { reopenLocalRun } from '@loopwright/state';
import { inspectRun, runCycleWithPorts, type CycleExecution } from '../src/index.js';
import type { RunDescriptor } from '../src/controller.js';
import type { ControllerDiagnostic } from '../src/errors.js';
import { LOCAL_CHECK_OUTPUT_BYTES, LOCAL_CHECK_PRODUCER_ID, type LocalCheckReceipt } from '../src/local-check.js';
import { parsePrivateJson } from '../src/parser.js';
import { phaseCheckpointId } from '../src/progress.js';
import { canonical, hash, same } from '../src/schema.js';import { stateValue } from '../src/storage.js';
import type { ArtifactRef } from '@loopwright/core';
import { cleanupFixture, waitForMarker } from './local-check-fixtures.js';
import { COMMAND_CHECK_ID, commandCheckFixture, createPiMockPort } from './scheduling-fixtures.js';
import { setFixture } from './progress-fixtures.js';

function assertOk<T>(res: { readonly ok: boolean; readonly value?: T; readonly error?: ControllerDiagnostic }, msg = ''): T { assert.equal(res.ok, true, `${msg}: ${JSON.stringify(res.error)}`); if (!res.ok) throw new Error('expected ok'); return res.value as T; }

interface ReceiptLine { readonly slot: string; readonly generation: number; readonly operationId: string; readonly output: ArtifactRef | null; readonly receipt: LocalCheckReceipt | null }
interface Inspection {
  readonly directory: string; readonly runDirectory: string; readonly verification: { readonly required: { readonly checkId: string; readonly status: string; readonly evidenceId: string | null; readonly reason: string | null; readonly detail: string | null; readonly metrics?: Record<string, unknown> }[] };
  readonly receipts: readonly ReceiptLine[]; readonly candidateFiles: { readonly name: string; readonly sha256: string }[]; readonly slotOrdinal: number;
}
async function inspect(f: { readonly runRoot: string; readonly root: string }, runId: string): Promise<Inspection> {
  const directory = join(f.root, 'inspection'), runDirectory = join(f.runRoot, runId);
  const inspected = assertOk(await inspectRun({ runRoot: f.runRoot, runId, output: directory }), 'inspectRun');
  const names = inspected.manifest!.entries.map(entry => entry.name);
  for (const name of ['verification.json', 'verifier-receipts.json', 'candidate.files.json', 'plan.json']) assert.ok(names.includes(name), name + ' exported');
  const read = async <T>(name: string): Promise<T> => JSON.parse(await readFile(join(directory, name), 'utf8')) as T;
  const verification = await read<Inspection['verification']>('verification.json'), receipts = (await read<{ entries: ReceiptLine[] }>('verifier-receipts.json')).entries;
  const files = await read<{ readonly files: readonly ({ readonly name: string; readonly sha256: string } | { readonly name: string; readonly encoding: 'base64'; readonly body: string })[] }>('candidate.files.json');
  // v1 lists base64 bodies, v2 lists content digests; both name every candidate file (baseline plus overlay).
  const candidateFiles = files.files.map(file => 'sha256' in file ? { name: file.name, sha256: file.sha256 } : { name: file.name, sha256: hash(Buffer.from(file.body, 'base64')).hex });
  const plan = await read<{ readonly verifierSlots: readonly { readonly handler: { readonly implementation: string } }[] }>('plan.json');
  return { directory, runDirectory, verification, receipts, candidateFiles, slotOrdinal: plan.verifierSlots.findIndex(slot => slot.handler.implementation === 'command.v1') };
}
/** The script directory as the committed repository holds it, shaped exactly as the admission record, digested by the same pure function. */
async function committedScriptDigest(repository: string): Promise<string> {
  const names = (await readdir(join(repository, 'scripts'))).sort();
  const entries = await Promise.all(names.map(async name => {
    const path = join(repository, 'scripts', name), bytes = await readFile(path);
    return { path: 'scripts/' + name, mode: ((await stat(path)).mode & 0o111) !== 0 ? '100755' as const : '100644' as const, byteLength: bytes.byteLength, sha256: hash(bytes).hex };
  }));
  return hash('loopwright.dev/controller/local-check-script-directory/v1\0' + canonical(entries)).hex;
}
/** The observations artifact's diagnostic and verifier matrix, for assertion messages only. */
async function observationsOf(f: { readonly runRoot: string }, runId: string, execution: CycleExecution): Promise<unknown> {
  if (execution.kind !== 'result' || execution.observations === null) return execution.kind;
  const observed = JSON.parse(await readFile(join(f.runRoot, runId, 'artifacts', execution.observations.name), 'utf8')) as { readonly diagnostic: unknown; readonly verifierMatrix: unknown };
  return { diagnostic: observed.diagnostic, verifierMatrix: observed.verifierMatrix };
}
const AUTHOR_FILES = { 'packages/ok.txt': 'ok\n' } as const;
const AUTHOR = () => ({ files: { ...AUTHOR_FILES }, responseJson: { version: 1, status: 'completed', checks: [], reason: 'Implemented.' } });

test('a full cycle with a passing command.v1 script settles completed with host_execution evidence and metrics, a receipt naming method and digests exported by inspect, and an unchanged overlay', async () => {
  const f = await commandCheckFixture({ author: true }), runId = 'run-local-check-pass';
  try {
    const prompts: string[] = [];
    const execution = assertOk(await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }, { openAdapter: createPiMockPort(({ prompt }) => { prompts.push(prompt); return AUTHOR(); }) }), 'run');
    assert.equal(execution.kind, 'result', JSON.stringify(execution)); if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'completed', JSON.stringify(await observationsOf(f, runId, execution))); assert.deepEqual(execution.secondary, []);
    const row = execution.result.spec.verification.spec.required.find(item => item.checkId === COMMAND_CHECK_ID)!;
    assert.equal(row.status, 'passed'); assert.equal(row.reason, 'observed_pass'); assert.equal(row.detail, null); assert.ok(typeof row.evidenceId === 'string');
    assert.deepEqual(JSON.parse(JSON.stringify(row.metrics)), { cases: 12, failed: 0 }, 'the check-out metrics reach the verification row');
    assert.equal(prompts.length, 1, 'the author ran once');

    const inspected = await inspect(f, runId);
    assert.deepEqual(inspected.receipts.map(item => item.slot).sort(), ['check.' + COMMAND_CHECK_ID, 'controller.no-change', 'controller.scope'], 'one receipt line per slot');
    const line = inspected.receipts.find(item => item.slot === 'check.' + COMMAND_CHECK_ID)!; assert.ok(Number.isSafeInteger(line.generation) && line.generation >= 0); assert.ok(line.output); assert.ok(line.receipt);
    const receipt = line.receipt!;
    assert.equal(receipt.outcome, 'succeeded'); assert.equal(receipt.evidence.method, 'direct_script'); assert.equal(receipt.evidence.producerId, LOCAL_CHECK_PRODUCER_ID);
    assert.deepEqual(receipt.evidence.artifact, line.output, 'the receipt names the output artifact');
    assert.equal(receipt.script, 'scripts/pass.sh');
    assert.deepEqual(receipt.scriptDigest, hash(await readFile(join(process.cwd(), 'packages/controller/test/fixtures/scripts/pass.sh'))));
    assert.equal(receipt.scriptDirectoryDigest.hex, await committedScriptDigest(f.repository), 'the recorded directory digest is the committed scripts directory');
    assert.deepEqual(receipt.registryDigest, f.loaded.registryDigest, 'the receipt carries the digest-pinned registry');
    assert.ok(!JSON.stringify(receipt).includes('PROVIDER_TOKEN'), 'no credential in the exported receipt');

    const output = parsePrivateJson(await readFile(join(inspected.runDirectory, 'artifacts', line.output!.name)), LOCAL_CHECK_OUTPUT_BYTES) as { readonly disposition: { readonly status: string; readonly method: string }; readonly observation: { readonly exitCode: number; readonly output: { readonly metrics: unknown } | null; readonly stderrTail: string } };
    assert.deepEqual(output.disposition, { status: 'passed', reason: null, method: 'direct_script' });
    assert.deepEqual(output.observation.output, { metrics: { cases: 12, failed: 0 } }, 'the output artifact carries the metrics'); assert.equal(output.observation.exitCode, 0);

    const proofs = (await readdir(join(inspected.runDirectory, 'artifacts'))).filter(name => /^local-check-producer-[0-9a-f]{64}\.proof\.json$/.test(name));
    assert.equal(proofs.length, 1, 'one private proof marker');
    const evidence = (JSON.parse(await readFile(join(inspected.runDirectory, 'artifacts', proofs[0]!), 'utf8')) as { readonly evidence: { readonly spec: { readonly level: string; readonly producerId: string; readonly method: string; readonly observedStatus: string } } }).evidence.spec;
    assert.equal(evidence.level, 'host_execution'); assert.equal(evidence.producerId, LOCAL_CHECK_PRODUCER_ID); assert.equal(evidence.method, 'direct_script'); assert.equal(evidence.observedStatus, 'passed');

    // The captured overlay is byte-identical before and after the check: the two verify checkpoints share one candidate manifest, and inspect sees exactly the author's bytes.
    const descriptor = JSON.parse(await readFile(join(f.runRoot, runId, 'run.json'), 'utf8')) as RunDescriptor, store = stateValue(reopenLocalRun(descriptor.identity));
    try {
      const pre = stateValue(store.getCheckpoint(phaseCheckpointId(runId, `verify.${line.generation}.${inspected.slotOrdinal}.pre`))), post = stateValue(store.getCheckpoint(phaseCheckpointId(runId, `verify.${line.generation}.${inspected.slotOrdinal}.post`)));
      assert.equal(same(pre.subject.candidateDigest, post.subject.candidateDigest) && same(pre.workspace, post.workspace), true, 'candidate unchanged across the check');
      const overlay = inspected.candidateFiles.filter(file => !file.name.startsWith('scripts/'));
      assert.deepEqual(overlay, [{ name: 'packages/ok.txt', sha256: hash('ok\n').hex }], 'the overlay is exactly what the author wrote');
      const committed = await Promise.all((await readdir(join(f.repository, 'scripts'))).map(async name => ({ name: 'scripts/' + name, sha256: hash(await readFile(join(f.repository, 'scripts', name))).hex })));
      assert.deepEqual(inspected.candidateFiles.filter(file => file.name.startsWith('scripts/')), committed, 'the baseline files inside the candidate are byte-identical to the committed scripts');
    } finally { stateValue(store.close()); }
    assert.deepEqual(await readdir(join(f.runRoot, 'workspaces', runId)), [], 'the check workspace is discarded');
  } finally { await cleanupFixture(f); }
});

test('a failing command.v1 script settles the run failed with the check-out detail in the verification row and a failed receipt; a check that cannot accept host_execution is refused at admission', async () => {
  const f = await commandCheckFixture({ script: 'scripts/fail.sh' }), runId = 'run-local-check-fail';
  try {
    const execution = assertOk(await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }, { openAdapter: async () => { throw new Error('check-only graph'); } }), 'run');
    assert.equal(execution.kind, 'result', JSON.stringify(execution)); if (execution.kind !== 'result') return;
    assert.equal(execution.result.spec.status, 'failed', JSON.stringify(await observationsOf(f, runId, execution)));
    const row = execution.result.spec.verification.spec.required.find(item => item.checkId === COMMAND_CHECK_ID)!;
    // core's verification rows keep their own reason vocabulary; the script's check-out detail is what the row carries.
    assert.equal(row.status, 'failed'); assert.equal(row.reason, 'submitted_failed'); assert.equal(row.detail, 'case 7: expected 42, got 41');
    const inspected = await inspect(f, runId), line = inspected.receipts.find(item => item.slot === 'check.' + COMMAND_CHECK_ID)!;
    assert.equal(line.receipt!.outcome, 'failed'); assert.equal(line.receipt!.script, 'scripts/fail.sh'); assert.equal(line.receipt!.evidence.method, 'direct_script');
    const observation = (parsePrivateJson(await readFile(join(inspected.runDirectory, 'artifacts', line.output!.name)), LOCAL_CHECK_OUTPUT_BYTES) as { readonly observation: { readonly exitCode: number; readonly stderrTail: string } }).observation;
    assert.equal(observation.exitCode, 1); assert.equal(observation.stderrTail, 'forge-evaluate: 2 of 12 cases failed\n');
  } finally { await cleanupFixture(f); }
  const disallowed = await commandCheckFixture({ allowed: ['local_execution'] });
  try {
    const refused = await runCycleWithPorts({ configuration: disallowed.loaded, repository: disallowed.repository, runRoot: disallowed.runRoot, runId: 'run-local-check-disallowed' }, {});
    assert.equal(refused.ok, false, 'host_execution evidence the task cannot accept never runs'); if (!refused.ok) assert.equal(refused.error.code, 'CONFIG_SCHEMA');
    assert.equal(await lstat(disallowed.runRoot).then(() => false, () => true), true, 'refused before any run directory is created');
  } finally { await cleanupFixture(disallowed); }
});

test('inspect exports every verifier receipt generation with its output reference and record', async () => {
  const f = await commandCheckFixture({ script: 'scripts/pass.sh' }), runId = 'run-local-check-inspect';
  try {
    const execution: CycleExecution = assertOk(await runCycleWithPorts({ configuration: f.loaded, repository: f.repository, runRoot: f.runRoot, runId }), 'run');
    assert.equal(execution.kind, 'result'); if (execution.kind !== 'result') return;
    const inspected = await inspect(f, runId);
    assert.deepEqual(inspected.receipts.map(line => line.slot).sort(), ['check.' + COMMAND_CHECK_ID, 'controller.no-change', 'controller.scope']);
    assert.ok(inspected.receipts.every(line => line.receipt !== null && line.output !== null && line.operationId.length > 0));
    assert.equal((inspected.receipts[0]!.receipt as LocalCheckReceipt).scriptDirectoryDigest.algorithm, 'sha256');
    assert.equal('script' in (inspected.receipts[1]!.receipt as object), false, 'the implicit byte-verifier receipts keep their own shape');
  } finally { await cleanupFixture(f); }
});

test('cancelling or hitting the work deadline mid-command.v1 check kills the process group, settles the operation, and finalizes cancelled or expired instead of reconcile_required', async () => {
  // 1. Operator cancellation mid-script -> cancelled (never reconcile_required)
  const fCancel = await commandCheckFixture({ script: 'scripts/sleep.sh', parameters: { timeoutMs: 60_000 } }), runIdCancel = 'run-local-check-cancel';
  try {
    const abort = new AbortController();
    const executionPromise = runCycleWithPorts(
      { configuration: fCancel.loaded, repository: fCancel.repository, runRoot: fCancel.runRoot, runId: runIdCancel, signal: abort.signal },
      {},
    );
    const artifactsDir = join(fCancel.runRoot, runIdCancel, 'artifacts');
    let bindingPath = '';
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const files = await readdir(artifactsDir).catch(() => [] as string[]);
      const found = files.find(name => /^local-check-producer-[0-9a-f]{64}\.binding\.json$/.test(name));
      if (found) {
        bindingPath = join(artifactsDir, found);
        break;
      }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(bindingPath.length > 0, 'binding marker written');
    await waitForMarker(bindingPath, 5_000);
    abort.abort();
    const execution = assertOk(await executionPromise, 'cancelled run');
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind === 'result') {
      assert.equal(execution.result.spec.status, 'cancelled');
    }
    const descriptor = JSON.parse(await readFile(join(fCancel.runRoot, runIdCancel, 'run.json'), 'utf8')) as RunDescriptor;
    const store = stateValue(reopenLocalRun(descriptor.identity));
    try {
      assert.equal(stateValue(store.inspect()).counts.unresolvedOperations, 0);
    } finally {
      stateValue(store.close());
    }
    assert.deepEqual(await readdir(join(fCancel.runRoot, 'workspaces', runIdCancel)), []);
  } finally {
    await cleanupFixture(fCancel);
  }

  // 2. Work deadline firing mid-script -> expired (never cancelled or reconcile_required)
  const fExpire = await commandCheckFixture({ author: true, script: 'scripts/sleep.sh', parameters: { timeoutMs: 2_500 } }), runIdExpire = 'run-local-check-expire';
  try {
    setFixture(fExpire.config, ['spec', 'controls', 'drainReserveMs'], 120_000);
    setFixture(fExpire.config, ['spec', 'task', 'spec', 'budgets', 'wallTimeMs'], 122_600);
    await fExpire.save();
    const reloaded = assertOk(await fExpire.load(), 'load tight-deadline config');
    const basePort = createPiMockPort(() => AUTHOR());
    const execution = assertOk(
      await runCycleWithPorts(
        { configuration: reloaded, repository: fExpire.repository, runRoot: fExpire.runRoot, runId: runIdExpire },
        {
          openAdapter: async (host, input) => {
            await new Promise(resolve => setTimeout(resolve, 900));
            return basePort(host, input);
          },
        },
      ),
      'expired run',
    );
    assert.equal(execution.kind, 'result', JSON.stringify(execution));
    if (execution.kind === 'result') {
      assert.equal(execution.result.spec.status, 'expired');
    }
    const descriptor = JSON.parse(await readFile(join(fExpire.runRoot, runIdExpire, 'run.json'), 'utf8')) as RunDescriptor;
    const store = stateValue(reopenLocalRun(descriptor.identity));
    try {
      assert.equal(stateValue(store.inspect()).counts.unresolvedOperations, 0);
    } finally {
      stateValue(store.close());
    }
  } finally {
    await cleanupFixture(fExpire);
  }
});
