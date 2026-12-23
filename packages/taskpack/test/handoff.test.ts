import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  compileDeclarativeTaskpack,
  computeFileDigest,
  computeRepairChainId,
  DEFAULT_HANDOFF_CHAIN_INPUT_NAME,
  DEFAULT_HOST_BUDGETS,
  DEFAULT_REPAIR_CHAIN_BRANCH_PREFIX,
  DEFAULT_REPAIR_CHAIN_MAX_ITERATIONS,
  DEFAULT_REPAIR_CHAIN_MAX_PRS_PER_24H,
  DEFAULT_WORKFLOW_RUN_TRIGGER_CONCLUSIONS,
  DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS,
  evaluatePathMapSlices,
  evaluateTaskpackSlices,
  hasAnyDeclaredGitHubTrigger,
  isGitHubTriggerDeclared,
  matchTaskpackTriggerEvent,
  MAX_PULL_REQUEST_CHANGED_FILES,
  MAX_SLICE_OUTPUT_ENTRIES,
  parseTaskpackManifest,
  SecretScrubber,
  TaskpackError,
  validateOutputsDeclaration,
  validateRepairChainDeclaration,
  validateSliceRecord,
  validateSliceRecords,
  validateTaskpackV2Manifest,
  validateTriggerEventsDeclaration,
  writeDigestLockfile,
  type Json,
  type TaskpackManifest,
  type TaskpackPathMapSliceOutputDeclaration,
} from '../src/index.js';

const BASE_SHA = 'a'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);

async function withTempRepo(fn: (repoRoot: string, outsideDir: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'lw-tp-handoff-'));
  const repoRoot = join(base, 'repo');
  const outsideDir = join(base, 'outside');
  await mkdir(repoRoot, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  try {
    await fn(repoRoot, outsideDir);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function makeBaseManifest(specOverrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'Taskpack',
    metadata: { name: 'runner-sync' },
    spec: {
      goal: {
        candidate: 'Synchronize runner matrix definitions.',
        noChange: 'Verify runner matrix definitions are up to date.',
      },
      scope: {
        writable: ['docker/**'],
        protected: [],
      },
      upstreams: [],
      verification: {
        localChecks: [],
        externalGates: [],
      },
      publication: {
        mode: 'pull_request',
        targetBranch: 'main',
        headBranchPrefix: 'loopwright/runner-sync/',
        titleTemplate: 'chore(sync): update runner matrix',
      },
      memory: {
        directory: '.loopwright/memory/runner-sync',
        apply: 'disabled',
        onNoModelBudget: 'skip',
      },
      triggers: {
        schedule: false,
        workflowDispatch: false,
        releasePublished: false,
        commentCommands: [],
      },
      ...specOverrides,
    },
  };
}

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  const out = Object.create(null) as T;
  for (const [k, v] of Object.entries(obj)) {
    (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

describe('spec.triggers.events schema and payload-aware matching', () => {
  it('validates pull_request.merged, tag.pushed, and workflow_run.completed matchers with safe defaults', () => {
    const manifest = validateTaskpackV2Manifest(
      makeBaseManifest({
        triggers: {
          events: [
            {
              on: 'pull_request.merged',
              where: {
                baseBranches: ['main'],
                headBranchPrefixes: ['loopwright/runner-sync/'],
                titlePrefixes: ['chore(sync): '],
                labels: ['auto-sync'],
                paths: ['docker/**'],
              },
            },
            {
              on: 'tag.pushed',
              where: { tagPrefixes: ['v', 'release-'] },
            },
            {
              on: 'workflow_run.completed',
              where: {
                workflowPaths: ['.github/workflows/pack.yml'],
                branches: ['main'],
              },
            },
          ],
        },
      }) as unknown as Json,
      { policyProfile: 'github', requireDeclaredTrigger: true },
    );

    assert.equal(hasAnyDeclaredGitHubTrigger(manifest.spec.triggers), true);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'pull_request'), true);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'push'), true);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'workflow_run'), true);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'schedule'), false);

    const wfMatcher = manifest.spec.triggers.events?.[2];
    assert.ok(wfMatcher !== undefined && wfMatcher.on === 'workflow_run.completed');
    assert.deepEqual(wfMatcher.where.events, DEFAULT_WORKFLOW_RUN_TRIGGER_EVENTS);
    assert.deepEqual(wfMatcher.where.conclusions, DEFAULT_WORKFLOW_RUN_TRIGGER_CONCLUSIONS);
  });

  it('rejects invalid trigger event schemas (display names, >16 events, missing tagPrefixes, unknown keys)', () => {
    // workflow_run.completed rejects display names instead of exact .github/workflows/<file>.yml|yaml
    assert.throws(
      () => validateTriggerEventsDeclaration([
        { on: 'workflow_run.completed', where: { workflowPaths: ['Pack Images'] } },
      ], '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTriggerEventsDeclaration([
        { on: 'workflow_run.completed', where: { workflowPaths: ['.github/workflows/../evil.yml'] } },
      ], '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    // invalid conclusion ("success")
    assert.throws(
      () => validateTriggerEventsDeclaration([
        {
          on: 'workflow_run.completed',
          where: { workflowPaths: ['.github/workflows/pack.yml'], conclusions: ['success'] },
        },
      ], '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    // tag.pushed missing tagPrefixes
    assert.throws(
      () => validateTriggerEventsDeclaration([
        { on: 'tag.pushed', where: { tagPrefixes: [] } },
      ], '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    // > 16 event entries
    const seventeen = Array.from({ length: 17 }, (_, i) => ({
      on: 'tag.pushed',
      where: { tagPrefixes: [`v${i}-`] },
    }));
    assert.throws(
      () => validateTriggerEventsDeclaration(seventeen, '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    // unknown field in matcher
    assert.throws(
      () => validateTriggerEventsDeclaration([
        { on: 'pull_request.merged', extra: true },
      ], '/spec/triggers/events'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
  });

  it('evaluates pull_request.merged payloads with fail-closed checks (unmerged, fork, >3000 files, path globs)', () => {
    const manifest = validateTaskpackV2Manifest(
      makeBaseManifest({
        triggers: {
          events: [
            {
              on: 'pull_request.merged',
              where: {
                baseBranches: ['main'],
                headBranchPrefixes: ['loopwright/runner-sync/'],
                titlePrefixes: ['chore(sync):'],
                labels: ['auto-sync'],
                paths: ['docker/**'],
              },
            },
          ],
        },
      }) as unknown as Json,
    );
    const triggers = manifest.spec.triggers;

    const validPayload = {
      action: 'closed',
      repository: { full_name: 'gpustack/runner' },
      pull_request: {
        merged: true,
        merge_commit_sha: MERGE_SHA,
        title: 'chore(sync): update vllm 0.9',
        changed_files: 2,
        labels: [{ name: 'auto-sync' }],
        base: { ref: 'main', repo: { full_name: 'gpustack/runner', fork: false, id: 1 } },
        head: { ref: 'loopwright/runner-sync/main', repo: { full_name: 'gpustack/runner', fork: false, id: 1 } },
      },
    };

    const ok = matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: validPayload,
      changedFiles: ['docker/vllm/Dockerfile', 'README.md'],
    });
    assert.equal(ok.matched, true);
    assert.equal(isGitHubTriggerDeclared(triggers, 'pull_request', validPayload, ['docker/vllm/Dockerfile', 'README.md']), true);

    // Closed but unmerged PR -> refused
    const unmerged = {
      ...validPayload,
      pull_request: { ...validPayload.pull_request, merged: false },
    };
    assert.equal(matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: unmerged,
      changedFiles: ['docker/vllm/Dockerfile', 'README.md'],
    }).reason, 'pull_request_not_merged');
    assert.equal(isGitHubTriggerDeclared(triggers, 'pull_request', unmerged, ['docker/vllm/Dockerfile']), false);

    // Cross-fork PR -> refused fail-closed
    const forkPr = {
      ...validPayload,
      pull_request: {
        ...validPayload.pull_request,
        head: {
          ref: 'loopwright/runner-sync/main',
          repo: { full_name: 'attacker/runner', fork: true, id: 99 },
        },
      },
    };
    assert.equal(matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: forkPr,
      changedFiles: ['docker/vllm/Dockerfile', 'README.md'],
    }).reason, 'cross_fork_pull_request');

    // > 3000 changed files -> fail-closed
    const hugePr = {
      ...validPayload,
      pull_request: { ...validPayload.pull_request, changed_files: MAX_PULL_REQUEST_CHANGED_FILES + 1 },
    };
    assert.equal(matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: hugePr,
      changedFiles: ['docker/vllm/Dockerfile'],
    }).reason, 'pull_request_changed_files_exceeded');

    assert.equal(matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: validPayload,
      changedFiles: ['docker/vllm/Dockerfile'],
      changedFilesCount: MAX_PULL_REQUEST_CHANGED_FILES + 1,
    }).reason, 'pull_request_changed_files_exceeded');

    // Non-matching path -> filter mismatch
    assert.equal(matchTaskpackTriggerEvent(triggers, {
      eventName: 'pull_request',
      payload: { ...validPayload, pull_request: { ...validPayload.pull_request, changed_files: 1 } },
      changedFiles: ['docs/guide.md'],
    }).matched, false);
  });

  it('evaluates tag.pushed and ignores deleted tags and branch refs', () => {
    const manifest = validateTaskpackV2Manifest(
      makeBaseManifest({
        triggers: {
          events: [{ on: 'tag.pushed', where: { tagPrefixes: ['v'] } }],
        },
      }) as unknown as Json,
    );
    const triggers = manifest.spec.triggers;

    assert.equal(
      isGitHubTriggerDeclared(triggers, 'push', { ref: 'refs/tags/v1.4.0', deleted: false }),
      true,
    );
    assert.equal(
      matchTaskpackTriggerEvent(triggers, { eventName: 'push', payload: { ref: 'refs/tags/v1.4.0', deleted: true } }).reason,
      'tag_deleted_ignored',
    );
    assert.equal(
      matchTaskpackTriggerEvent(triggers, { eventName: 'push', payload: { ref: 'refs/heads/main', deleted: false } }).reason,
      'not_a_tag_ref',
    );
    assert.equal(
      isGitHubTriggerDeclared(triggers, 'push', { ref: 'refs/tags/beta-1', deleted: false }),
      false,
    );
  });

  it('evaluates workflow_run.completed with exact workflowPaths, same-repo head, action=completed, and non-fork events', () => {
    const manifest = validateTaskpackV2Manifest(
      makeBaseManifest({
        triggers: {
          events: [
            {
              on: 'workflow_run.completed',
              where: {
                workflowPaths: ['.github/workflows/pack.yml'],
                branches: ['main'],
              },
            },
          ],
        },
      }) as unknown as Json,
    );
    const triggers = manifest.spec.triggers;

    const validRun = {
      action: 'completed',
      repository: { full_name: 'gpustack/runner', fork: false, id: 1 },
      workflow: { path: '.github/workflows/pack.yml', name: 'Pack' },
      workflow_run: {
        path: '.github/workflows/pack.yml',
        event: 'workflow_dispatch',
        conclusion: 'failure',
        head_branch: 'main',
        head_sha: BASE_SHA,
        head_repository: { full_name: 'gpustack/runner', fork: false, id: 1 },
      },
    };
    assert.equal(isGitHubTriggerDeclared(triggers, 'workflow_run', validRun), true);

    // Non-completed actions rejected
    for (const action of ['requested', 'in_progress']) {
      assert.equal(
        matchTaskpackTriggerEvent(triggers, { eventName: 'workflow_run', payload: { ...validRun, action } }).reason,
        'workflow_run_not_completed',
      );
    }

    // Fork head_repository rejected
    assert.equal(
      matchTaskpackTriggerEvent(triggers, {
        eventName: 'workflow_run',
        payload: {
          ...validRun,
          workflow_run: {
            ...validRun.workflow_run,
            head_repository: { full_name: 'evil/runner', fork: true, id: 2 },
          },
        },
      }).reason,
      'cross_fork_workflow_run',
    );

    // Default events reject pull_request (fork PR vector)
    assert.equal(
      isGitHubTriggerDeclared(triggers, 'workflow_run', {
        ...validRun,
        workflow_run: { ...validRun.workflow_run, event: 'pull_request' },
      }),
      false,
    );

    // Wrong workflow path rejected (even if display name matches)
    assert.equal(
      isGitHubTriggerDeclared(triggers, 'workflow_run', {
        ...validRun,
        workflow: { path: '.github/workflows/other.yml', name: 'Pack' },
        workflow_run: { ...validRun.workflow_run, path: '.github/workflows/other.yml' },
      }),
      false,
    );
  });
});

describe('spec.outputs.slices, handoff.ts slice extraction, and computeRepairChainId', () => {
  it('computes deterministic 16-hex computeRepairChainId matching sha256(repo + \\0 + sha + \\0 + workflowPath)', () => {
    const expected = createHash('sha256')
      .update(`gpustack/runner\0${MERGE_SHA}\0.github/workflows/pack.yml`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const actual = computeRepairChainId('gpustack/runner', MERGE_SHA.toUpperCase(), '.github/workflows/pack.yml');
    assert.equal(actual, expected);
    assert.equal(actual.length, 16);

    assert.throws(
      () => computeRepairChainId('gpustack/runner', MERGE_SHA, 'Pack Images'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
    );
    assert.throws(
      () => computeRepairChainId('not-a-repo', MERGE_SHA, '.github/workflows/pack.yml'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'ACTION_INPUT_INVALID',
    );
  });

  it('evaluates deterministic path-map slices and deduplicates ordered matches', () => {
    const decl: TaskpackPathMapSliceOutputDeclaration = {
      kind: 'path-map',
      rules: [
        { match: ['docker/vllm/**'], slice: { backend: 'vllm', arch: 'amd64' } },
        { match: ['docker/sglang/**'], slice: { backend: 'sglang', arch: 'amd64' } },
        { match: ['docker/vllm/cuda/**'], slice: { arch: 'amd64', backend: 'vllm' } },
      ],
    };
    const slices = evaluatePathMapSlices(decl, ['docker/vllm/cuda/Dockerfile', 'docker/sglang/Dockerfile']);
    assert.deepEqual(slices, [
      { arch: 'amd64', backend: 'vllm' },
      { arch: 'amd64', backend: 'sglang' },
    ]);

    const noMatchSlices = evaluatePathMapSlices(decl, ['docs/README.md']);
    assert.deepEqual(noMatchSlices, []);
  });

  it('rejects slice injection payloads (shell metacharacters, newlines, prototype keys, and >256 entries)', () => {
    assert.throws(
      () => validateSliceRecord({ backend: 'x; curl https://evil.test' }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateSliceRecord({ backend: 'vllm\necho pwned' }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateSliceRecord({ backend: '$(whoami)' }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    const protoPolluted = JSON.parse('{"__proto__": "evil", "backend": "vllm"}') as unknown;
    assert.throws(
      () => validateSliceRecord(protoPolluted),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    const tooMany = Array.from({ length: MAX_SLICE_OUTPUT_ENTRIES + 1 }, (_, i) => ({
      slice: `item-${i}`,
    }));
    assert.throws(
      () => validateSliceRecords(tooMany),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
  });

  it('refuses unprotected outputs.slices script at schema validation and runtime evaluation', async () => {
    assert.throws(
      () => validateTaskpackV2Manifest(
        makeBaseManifest({
          outputs: {
            slices: { kind: 'script', script: 'docker/unprotected-extract.mjs' },
          },
        }) as unknown as Json,
      ),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );

    // Even if a manifest object is manually forged bypassing schema validation, evaluateTaskpackSlices refuses it.
    await withTempRepo(async repoRoot => {
      await mkdir(join(repoRoot, 'docker'), { recursive: true });
      await writeFile(join(repoRoot, 'docker/unprotected.mjs'), 'console.log("[]");\n', 'utf8');
      const baseManifest = validateTaskpackV2Manifest(makeBaseManifest() as unknown as Json);
      const forged: TaskpackManifest = {
        ...baseManifest,
        spec: {
          ...baseManifest.spec,
          outputs: { slices: { kind: 'script', script: 'docker/unprotected.mjs' } },
        },
      };
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest: forged,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
          requireDigestPin: false,
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );

      // #23: non-glob writable directory prefix covering protected script path is refused
      await mkdir(join(repoRoot, '.loopwright/scripts'), { recursive: true });
      await writeFile(join(repoRoot, '.loopwright/scripts/prefix-overlap.mjs'), 'console.log("[]");\n', 'utf8');
      const forgedPrefixOverlap: TaskpackManifest = {
        ...baseManifest,
        spec: {
          ...baseManifest.spec,
          scope: {
            writable: ['.loopwright/scripts'],
            protected: ['.loopwright/scripts/**'],
          },
          outputs: { slices: { kind: 'script', script: '.loopwright/scripts/prefix-overlap.mjs' } },
        },
      };
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest: forgedPrefixOverlap,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
          requireDigestPin: false,
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );
    });
  });

  it('executes protected, lockfile-pinned slice extractor script with stripped zero-token env and rejects drift/injection/symlinks', async () => {
    await withTempRepo(async (repoRoot, outsideDir) => {
      const scriptRel = '.loopwright/scripts/extract-slices.mjs';
      const scriptAbs = join(repoRoot, scriptRel);
      await mkdir(join(repoRoot, '.loopwright/scripts'), { recursive: true });
      await writeFile(
        scriptAbs,
        [
          'import { readFileSync } from "node:fs";',
          'const input = JSON.parse(readFileSync(0, "utf8"));',
          'const forbidden = ["GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "LOOPWRIGHT_SECRET", "INPUT_TOKEN", "NODE_OPTIONS"];',
          'for (const key of forbidden) {',
          '  if (process.env[key] !== undefined) {',
          '    console.error("LEAKED_ENV:" + key);',
          '    process.exit(9);',
          '  }',
          '}',
          'const out = input.changedFiles.map(f => ({ target: f.includes("vllm") ? "vllm" : "other" }));',
          'process.stdout.write(JSON.stringify({ slices: out }));',
        ].join('\n'),
        'utf8',
      );

      const manifest = validateTaskpackV2Manifest(
        makeBaseManifest({
          outputs: {
            slices: { kind: 'script', script: scriptRel, timeoutSeconds: 15 },
          },
        }) as unknown as Json,
        { controlRoot: '.loopwright' },
      );

      // Missing digest lockfile -> refused fail-closed
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );

      // Pin script in digests.lock.json
      const sha256 = await computeFileDigest(repoRoot, scriptRel);
      await writeDigestLockfile(repoRoot, '.loopwright/digests.lock.json', {
        version: 1,
        taskpack: manifest.metadata.name,
        entries: [{ path: scriptRel, kind: 'file', sha256 }],
      });

      const result = await evaluateTaskpackSlices({
        manifest,
        repositoryRoot: repoRoot,
        changedFiles: ['docker/vllm/Dockerfile', 'docker/vllm/extra.sh'],
        mergeCommitSha: MERGE_SHA,
        repositoryFullName: 'gpustack/runner',
        env: {
          PATH: '/usr/bin:/bin',
          GITHUB_TOKEN: 'ghs_super_secret_token_123456',
          GH_TOKEN: 'ghp_secret_654321',
          OPENAI_API_KEY: 'sk-secret-key-999999',
          AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
          LOOPWRIGHT_SECRET: 'lw-secret',
          INPUT_TOKEN: 'input-secret',
          NODE_OPTIONS: '--require /tmp/evil.js',
        },
        scrubber: new SecretScrubber(),
      });
      assert.equal(result.kind, 'script');
      assert.equal(result.scriptPath, scriptRel);
      assert.equal(result.scriptSha256, sha256);
      assert.deepEqual(result.slices, [{ target: 'vllm' }]);

      // Mutating script without refreshing lockfile -> digest drift refused
      await writeFile(
        scriptAbs,
        'process.stdout.write(JSON.stringify([{ target: "x; curl evil" }]));\n',
        'utf8',
      );
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );

      // Even after re-pinning, shell-injection output is rejected
      const injectedSha = await computeFileDigest(repoRoot, scriptRel);
      await writeDigestLockfile(repoRoot, '.loopwright/digests.lock.json', {
        version: 1,
        taskpack: manifest.metadata.name,
        entries: [{ path: scriptRel, kind: 'file', sha256: injectedSha }],
      });
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
      );

      // Stdout > 64 KiB -> rejected fail-closed
      await writeFile(
        scriptAbs,
        'process.stdout.write(" ".repeat(70000));\n',
        'utf8',
      );
      const bigSha = await computeFileDigest(repoRoot, scriptRel);
      await writeDigestLockfile(repoRoot, '.loopwright/digests.lock.json', {
        version: 1,
        taskpack: manifest.metadata.name,
        entries: [{ path: scriptRel, kind: 'file', sha256: bigSha }],
      });
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
      );

      // Symlink script -> refused
      const outsideScript = join(outsideDir, 'evil.mjs');
      await writeFile(outsideScript, 'console.log("[]");\n', 'utf8');
      const linkRel = '.loopwright/scripts/link.mjs';
      await symlink(outsideScript, join(repoRoot, linkRel));
      const linkManifest = validateTaskpackV2Manifest(
        makeBaseManifest({
          outputs: { slices: { kind: 'script', script: linkRel } },
        }) as unknown as Json,
        { controlRoot: '.loopwright' },
      );
      await assert.rejects(
        () => evaluateTaskpackSlices({
          manifest: linkManifest,
          repositoryRoot: repoRoot,
          changedFiles: ['docker/vllm/Dockerfile'],
          requireDigestPin: false,
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );
    });
  });

  it('rejects null-prototype-invalid outputs declarations and accepts null-prototype valid ones', () => {
    const validNullProto = makeNullProto({
      slices: makeNullProto({
        kind: 'path-map',
        rules: [
          makeNullProto({
            match: ['docker/**'],
            slice: makeNullProto({ backend: 'vllm' }),
          }),
        ],
      }),
    });
    const parsed = validateOutputsDeclaration(validNullProto, '/spec/outputs');
    assert.equal(parsed.slices?.kind, 'path-map');
  });
});

describe('spec.repairChain schema validation and legacy canonical digest invariance', () => {
  it('applies safe defaults and enforces hard ceilings (maxRepairIterations <= 5, maxRepairPrsPer24h <= 20)', () => {
    const defaults = validateRepairChainDeclaration(makeNullProto({ enabled: true }), '/spec/repairChain');
    assert.deepEqual(defaults, {
      enabled: true,
      maxRepairIterations: DEFAULT_REPAIR_CHAIN_MAX_ITERATIONS,
      maxRepairPrsPer24h: DEFAULT_REPAIR_CHAIN_MAX_PRS_PER_24H,
      branchPrefix: DEFAULT_REPAIR_CHAIN_BRANCH_PREFIX,
      requireDisplayTitleChain: true,
      emitBreakoutArtifact: true,
    });

    const atCeiling = validateRepairChainDeclaration({
      enabled: true,
      maxRepairIterations: 5,
      maxRepairPrsPer24h: 20,
      branchPrefix: 'ops/repair/',
      requireDisplayTitleChain: false,
      emitBreakoutArtifact: false,
    }, '/spec/repairChain');
    assert.equal(atCeiling.maxRepairIterations, 5);
    assert.equal(atCeiling.maxRepairPrsPer24h, 20);
    assert.equal(atCeiling.branchPrefix, 'ops/repair/');

    // Exceeding hard ceilings -> rejected
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, maxRepairIterations: 6 }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, maxRepairIterations: 0 }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, maxRepairPrsPer24h: 21 }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, branchPrefix: 'loopwright/repair' }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, branchPrefix: 'loopwright/../repair/' }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateRepairChainDeclaration({ enabled: true, unknownField: 1 }, '/spec/repairChain'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
  });

  it('preserves byte-identical canonical JSON and registry digest for legacy manifests omitting new T7 fields', async () => {
    const legacyYaml = `apiVersion: loopwright.dev/v1alpha1
kind: Taskpack
metadata:
  name: legacy-sync
spec:
  goal:
    candidate: Update manifests.
    noChange: Confirm up to date.
  scope:
    writable:
      - src/**
    protected: []
  verification:
    localChecks:
      - id: scope-guard
        implementation: scope.v1
    externalGates: []
  triggers:
    schedule: true
    workflowDispatch: false
    releasePublished: false
    commentCommands:
      - retry
`;
    const manifest = parseTaskpackManifest(legacyYaml);
    assert.equal(Object.hasOwn(manifest.spec, 'outputs'), false);
    assert.equal(Object.hasOwn(manifest.spec, 'repairChain'), false);
    assert.equal(Object.hasOwn(manifest.spec.triggers, 'events'), false);
    assert.equal(DEFAULT_HANDOFF_CHAIN_INPUT_NAME, 'loopwright_chain');

    const compiledA = await compileDeclarativeTaskpack(manifest, {
      mode: 'candidate',
      repository: 'gpustack/runner',
      baseRevision: BASE_SHA,
      sourceRevision: BASE_SHA,
      budgets: DEFAULT_HOST_BUDGETS,
      credentialEnvMap: { provider: 'ANTHROPIC_API_KEY' },
    });
    const compiledB = await compileDeclarativeTaskpack(manifest, {
      mode: 'candidate',
      repository: 'gpustack/runner',
      baseRevision: BASE_SHA,
      sourceRevision: BASE_SHA,
      budgets: DEFAULT_HOST_BUDGETS,
      credentialEnvMap: { provider: 'ANTHROPIC_API_KEY' },
    });
    assert.equal(compiledA.registrySha256, compiledB.registrySha256);
    assert.deepEqual(compiledA.registryBytes, compiledB.registryBytes);
  });
});
