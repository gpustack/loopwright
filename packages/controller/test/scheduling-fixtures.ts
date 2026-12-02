import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { appendFileSync, fsyncSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { configurationFixture } from './config-fixtures.js';
import { setFixture } from './progress-fixtures.js';
import { localCheckFixture, type FixtureExtra, type LocalCheckFixture } from './local-check-fixtures.js';
import { installedHandlerDigests } from '../src/handlers.js';
import { canonical, hash } from '../src/schema.js';
import { stateValue } from '../src/storage.js';
import type { PiAdapterV2, PiErrorV2, PiHostV2, PiOpenInputV2, PiOutcomeV2 } from '@loopwright/agent-pi';
import type { Handler } from '../src/types.js';
export async function cycleFixture(valid: boolean, initialBytes?: Uint8Array) {
  const f = await configurationFixture(), repository = join(f.root, 'repository'), runRoot = join(f.root, 'runs'); await mkdir(repository, { mode: 0o700 });
  mkdirSync(resolve('.claude/s04-qualification'), { recursive: true, mode: 0o700 });
  const registry = resolve('.claude/s04-qualification/cycle-fixtures.ndjson');
  appendFileSync(registry, JSON.stringify({ version: 1, root: f.root, repository, runRoot, kind: 'real-git-s02-worker-core-check-only' }) + '\n', { mode: 0o600 }); const fd = openSync(registry, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  const git = (args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repository, env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0' }, timeout: 5000, encoding: 'utf8' });
  git(['init', '-q']); await writeFile(join(repository, 'result.json'), initialBytes ?? JSON.stringify({ ok: valid }), { mode: 0o600 }); git(['add', 'result.json']); git(['-c', 'user.name=Controller Fixture', '-c', 'user.email=fixture@localhost.invalid', 'commit', '-qm', 'freeze inert input']); const revision = git(['rev-parse', 'HEAD']).trim();
  setFixture(f.config, ['spec', 'task', 'spec', 'target', 'baseRevision'], revision); setFixture(f.config, ['spec', 'task', 'spec', 'target', 'sourceRevision'], revision);
  setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [{ id: 'verify', kind: 'check', uses: 'tests', roleId: null, dependsOn: [] }]);
  setFixture(f.config, ['spec', 'profiles', 'steps'], [{ stepId: 'verify', handlerRef: 'tests' }]); setFixture(f.config, ['spec', 'credentials'], []);
  await f.save(); const loaded = await f.load(); assert.equal(loaded.ok, true); if (!loaded.ok) throw new Error('fixture');
  return { ...f, repository, runRoot, loaded: loaded.value };
}

export const COMMAND_CHECK_ID = 'forge-evaluate';
export const COMMAND_HANDLER_ID = 'forge-evaluate';
/** A `command.v1` handler carrying the installed digest; `localCheckFixture` builds the repository and the `direct` attestation. */
export async function commandHandler(parameters: Record<string, unknown> = {}): Promise<Handler> {
  const installed = await installedHandlerDigests();
  return {
    id: COMMAND_HANDLER_ID, version: 1, kind: 'check', implementation: 'command.v1', digest: installed['command.v1'],
    // 20 s: a trivial script still has to outlive a saturated suite worker; below the 58 s lease threshold, so the store lease stays 60 s.
    parameters: { checkId: COMMAND_CHECK_ID, script: 'scripts/pass.sh', args: [], env: {}, toolchainPaths: [], timeoutMs: 20000, ...parameters },
    capabilities: ['host_execution'],
  };
}
export interface CommandCheckFixtureOptions {
  readonly script?: string; readonly parameters?: Record<string, unknown>; readonly protected?: readonly string[]; readonly extra?: readonly FixtureExtra[];
  /** `true` prepends an `implement` agent step (role `builder`, tools read/write/edit) that `verify` depends on. */
  readonly author?: boolean;
  /** `onRework.maxReworks` for the `verify` step; absent means no rework policy. */
  readonly onRework?: number;
  readonly allowed?: readonly string[];
}
/**
 * The T3 local-check fixture with the `command.v1` handler as the only explicit check: a check-only DAG (`verify`), or
 * `implement -> verify` with the fake adapter as author when `author` is set.
 */
export async function commandCheckFixture(options: CommandCheckFixtureOptions = {}): Promise<LocalCheckFixture & { readonly handler: Handler; readonly runRoot: string }> {
  const f = await localCheckFixture({ ...(options.protected !== undefined ? { protected: options.protected } : {}), ...(options.extra !== undefined ? { extra: options.extra } : {}) }), handler = await commandHandler({ ...(options.script !== undefined ? { script: options.script } : {}), ...options.parameters });
  const implicit = f.registry.spec.handlers.filter(item => item.id === 'scope' || item.id === 'no-change'), agent = { ...f.registry.spec.handlers.find(item => item.id === 'package.patch')!, id: 'author.h' };
  setFixture(f.registry, ['spec', 'handlers'], [...implicit, handler]);
  setFixture(f.config, ['spec', 'task', 'spec', 'acceptance'], { required: [COMMAND_CHECK_ID], checks: [{ id: COMMAND_CHECK_ID, allowedEvidenceLevels: options.allowed ?? ['host_execution'] }] });
  const verify = { id: 'verify', kind: 'check', uses: COMMAND_HANDLER_ID, roleId: null, dependsOn: options.author ? ['implement'] : [], ...(options.onRework !== undefined ? { onRework: { rejectTo: 'implement', maxReworks: options.onRework } } : {}) };
  if (options.author) {
    setFixture(f.registry, ['spec', 'handlers'], [agent, ...implicit, handler]);
    setFixture(f.registry, ['spec', 'roleProfiles', 0, 'tools'], ['read', 'write', 'edit']);
    setFixture(f.config, ['spec', 'task', 'spec', 'roles', 0, 'tools'], ['read', 'write', 'edit']);
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [{ id: 'implement', kind: 'agent', uses: 'author.h', roleId: 'builder', dependsOn: [] }, verify]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [{ stepId: 'implement', handlerRef: 'author.h' }, { stepId: 'verify', handlerRef: COMMAND_HANDLER_ID }]);
  } else {
    setFixture(f.config, ['spec', 'task', 'spec', 'steps'], [verify]);
    setFixture(f.config, ['spec', 'profiles', 'steps'], [{ stepId: 'verify', handlerRef: COMMAND_HANDLER_ID }]);
    setFixture(f.config, ['spec', 'credentials'], []);
  }
  await f.save(); const loaded = await f.load(); assert.equal(loaded.ok, true, JSON.stringify(loaded)); if (!loaded.ok) throw new Error('fixture');
  return { ...f, loaded: loaded.value, handler, runRoot: f.runRoot };
}

/** Deterministic fake Pi adapter port: the author writes the files the callback returns and answers with its submission; every store protocol step is real. */
export function createPiMockPort(
  planStep: (ctx: {
    readonly stepId: string;
    readonly roleId: string;
    readonly prompt: string;
    readonly resourceIds: readonly string[];
    readonly candidateFiles: ReadonlyMap<string, Uint8Array>;
  }) => {
    readonly files?: Readonly<Record<string, string>>;
    readonly responseJson: unknown;
  },
) {
  let reqSeq = 0;
  const cancelledErr: PiErrorV2 = {
    code: 'CANCELLED',
    phase: 'session',
    path: '',
    retryable: false,
    effect: 'none',
    requestId: null,
    operationId: null,
    stateErrorCode: null,
  };
  const cancelledOut: PiOutcomeV2 = {
    status: 'cancelled',
    requestIds: [],
    operationIds: [],
    providerTermination: 'none',
    usage: 'none',
    localCleanup: 'complete',
    error: cancelledErr,
    cleanupError: null,
  };

  return async (host: PiHostV2, input: PiOpenInputV2) => {
    let lastCommandText = '';
    let lastRequestId = '';
    let lastOpId = '';
    let currentFiles = new Map<string, Uint8Array>(
      await Promise.all(
        input.candidate.artifacts.map(async a => [
          a.name,
          'bytes' in a ? new Uint8Array(a.bytes) : new Uint8Array(await readFile(a.blobPath)),
        ] as const),
      ),
    );
    let responseText = '';

    const adapter: PiAdapterV2 = {
      capabilities: () => {
        throw new Error('unused');
      },
      events: () => ({
        async *[Symbol.asyncIterator]() {
          yield* [];
        },
      }),
      cancel: async () => ({ ok: true, value: cancelledOut }),
      close: async () => ({ ok: true, value: { closed: true } }),
      compact: async () => ({
        ok: true,
        value: {
          status: 'execution_settled',
          requestIds: [],
          operationIds: [],
          providerTermination: 'confirmed',
          usage: 'complete',
          localCleanup: 'complete',
          error: null,
          cleanupError: null,
        },
      }),
      execute: async cmd => {
        reqSeq++;
        lastCommandText = cmd.text;
        lastRequestId = `pi-req-${reqSeq}`;
        lastOpId = `pi-op-${reqSeq}`;
        const stepDecision = planStep({
          stepId: input.stepId,
          roleId: input.roleId,
          prompt: cmd.text,
          resourceIds: input.resources.map(r => r.id),
          candidateFiles: currentFiles,
        });
        if (stepDecision.files) {
          currentFiles = new Map(currentFiles);
          for (const [name, content] of Object.entries(stepDecision.files)) {
            currentFiles.set(name, new Uint8Array(Buffer.from(content, 'utf8')));
          }
        }
        responseText = JSON.stringify(stepDecision.responseJson);

        const mappedPurpose: 'task' | 'reviewer' | 'compaction' =
          cmd.purpose === 'reviewer' || cmd.purpose === 'compaction' ? cmd.purpose : 'task';
        stateValue(
          host.store.reserveRequest(host.authority, {
            requestId: lastRequestId,
            roleId: input.roleId,
            nodeId: input.stepId,
            attemptId: cmd.commandId,
            purpose: mappedPurpose,
            repair: cmd.repair,
            transportRetryOf: null,
            requestDigest: hash(`req-${reqSeq}`),
            inputUpperBound: 100,
            outputUpperBound: 50,
            totalUpperBound: 150,
            capability: {
              adapterId: 'pi',
              adapterVersion: '0.0.0',
              provider: input.policy.selection.provider,
              model: input.policy.selection.model,
              kind: 'soft_only',
              coversAllBillableTokens: false,
              enforcesOutputBound: false,
            },
            operationId: lastOpId,
            targetIdentity: 'fixture:pi-rework',
          }),
        );
        stateValue(host.store.authorizeRequestDispatch(host.authority, lastRequestId));
        const op = stateValue(host.store.getOperation(lastOpId));
        const view = stateValue(host.store.inspect());
        const usageBytes = Buffer.from(canonical({ seq: reqSeq }));
        const usageName = `usage-${hash(usageBytes).hex}.bin`;
        await writeFile(join(host.artifactsDirectory, usageName), usageBytes, { mode: 0o600 });
        const usageArtifact = { name: usageName, byteLength: usageBytes.byteLength, digest: hash(usageBytes) };
        stateValue(
          host.store.observeRequest(host.authority, lastRequestId, {
            receiptId: `rec-${reqSeq}`,
            termination: 'confirmed',
            outcome: 'succeeded',
            evidence: {
              evidenceId: `ev-${reqSeq}`,
              producerId: 'mock-pi',
              method: 'synthetic',
              artifact: usageArtifact,
              subject: {
                storeId: view.storeId,
                runId: view.runId,
                lockHash: view.lockHash,
                operationId: lastOpId,
                requestId: lastRequestId,
                intentDigest: op.intentDigest,
                dispatchGeneration: op.dispatch!.generation,
                dispatchId: op.dispatch!.dispatchId,
              },
            },
            usage: {
              requestId: lastRequestId,
              inputTokens: { provenance: 'reported', value: 20 },
              outputTokens: { provenance: 'reported', value: 10 },
              costMicrousd: { provenance: 'reported', value: 500 },
            },
          }),
        );
        return {
          ok: true,
          value: {
            status: 'execution_settled',
            requestIds: [lastRequestId],
            operationIds: [lastOpId],
            providerTermination: 'confirmed',
            usage: 'complete',
            localCleanup: 'complete',
            error: null,
            cleanupError: null,
          },
        };
      },
      capture: async ({ checkpointId }) => {
        const sortedEntries = [...currentFiles.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, bytes]) => ({
            name,
            bytes,
            ref: { name, byteLength: bytes.byteLength, digest: hash(bytes) },
          }));
        const manifest = {
          apiVersion: 'loopwright.dev/v1alpha1' as const,
          kind: 'ArtifactManifest' as const,
          metadata: { id: 'candidate' },
          spec: input.candidate.manifest.spec.baseTree
            ? {
                baseTree: input.candidate.manifest.spec.baseTree,
                entries: sortedEntries.map(e => e.ref),
                deleted: input.candidate.manifest.spec.deleted ?? [],
              }
            : { entries: sortedEntries.map(e => e.ref) },
        };
        const current = stateValue(host.store.inspect());
        const sourceDigest = hash('loopwright.dev/pi-policy/v2\0' + canonical(input.policy));
        const nativePolicy = {
          ...input.policy,
          version: 1,
          policyId: 'v2.' + BigInt('0x' + sourceDigest.hex).toString(36),
        };
        const candidateDigest = hash('loopwright.dev/artifact-manifest/v1alpha1\0' + canonical(manifest));
        const binding = {
          version: 1,
          checkpointId,
          storeId: current.storeId,
          runId: current.runId,
          lockHash: current.lockHash,
          sessionId: input.sessionId,
          roleId: input.roleId,
          stepId: input.stepId,
          runtime: input.policy.runtime,
          policyDigest: hash(canonical(nativePolicy)),
          resourcesDigest: hash(canonical(input.policy.resources)),
          candidateDigest,
          clockBasis: current.clock.basis,
          accountingDigest: hash(
            canonical({
              ledger: current.ledger,
              requests: current.counts.requests,
              operations: current.counts.operations,
            }),
          ),
          sequence: 1,
        };
        const line = (v: unknown) => JSON.stringify(v) + '\n';
        let wsBody = line({ type: 'workspace_snapshot', version: 1, binding, manifest });
        for (const item of sortedEntries) {
          wsBody += line({ type: 'file', ref: item.ref });
          if (item.bytes.byteLength > 0) {
            wsBody += line({ type: 'chunk', index: 0, data: Buffer.from(item.bytes).toString('base64') });
          }
          wsBody += line({ type: 'file_end', byteLength: item.bytes.byteLength, digest: item.ref.digest.hex });
        }
        wsBody += line({ type: 'end', files: sortedEntries.length });
        const wsBytes = Buffer.from(wsBody, 'utf8');
        const wsName = `ws-${hash(wsBytes).hex}.bin`;
        await writeFile(join(host.artifactsDirectory, wsName), wsBytes, { mode: 0o600 });
        const workspaceRef = { name: wsName, byteLength: wsBytes.byteLength, digest: hash(wsBytes) };

        const ts = '2026-11-19T00:00:00.000Z';
        const sessBody =
          line({ type: 'session_snapshot', version: 1, binding }) +
          line({ type: 'session', version: 3, id: 'sess_1', cwd: '/workspace/candidate', timestamp: ts }) +
          line({ type: 'message', id: 'u1', parentId: null, timestamp: ts, message: { role: 'user', content: lastCommandText } }) +
          line({
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: ts,
            message: {
              role: 'assistant',
              ...input.policy.selection,
              content: [{ type: 'text', text: responseText }],
              stopReason: 'stop',
            },
          });
        const sessBytes = Buffer.from(sessBody, 'utf8');
        const sessName = `sess-${hash(sessBytes).hex}.bin`;
        await writeFile(join(host.artifactsDirectory, sessName), sessBytes, { mode: 0o600 });
        const sessionRef = { name: sessName, byteLength: sessBytes.byteLength, digest: hash(sessBytes) };

        stateValue(
          host.store.writeCheckpoint(host.authority, {
            checkpointId,
            expectedRevision: stateValue(host.store.inspect()).revision,
            candidateManifest: manifest,
            workspace: workspaceRef,
            privateSession: sessionRef,
            additionalArtifacts: [],
          }),
        );
        return {
          ok: true,
          value: { checkpointId, candidate: manifest, workspace: workspaceRef, session: sessionRef },
        };
      },
    };
    return { ok: true as const, value: adapter };
  };
}
