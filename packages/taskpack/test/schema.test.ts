import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OVERLAY_LIMITS } from '@loopwright/core';
import {
  GITHUB_PROTECTED_AUTOMATION_PATHS,
  LOCAL_PROTECTED_AUTOMATION_PATHS,
  MULTI_TENANT_HOST_POLICY,
  PROTECTED_AUTOMATION_PATHS,
  TASKPACK_MANIFEST_BYTES,
  TaskpackError,
} from '../src/types.js';
import {
  assertManifestScopeInvariants,
  assertMultiTenantManifestAuthority,
  canCarveOutControlRootProposal,
  collectWebReferencedEnvNames,
  effectiveProtectedPaths,
  hasAnyDeclaredGitHubTrigger,
  isControlRootProposalWritableAllowed,
  isGitHubTriggerDeclared,
  parseTaskpackDocument,
  parseTaskpackManifest,
  resolveEffectiveProtectedPaths,
  validateExecutionAuthority,
  validateExtractSpec,
  validateManifestExecutionAuthority,
  validateTaskpackLimitsDeclaration,
  validateTaskpackManifestObject,
  validateTaskpackV2Manifest,
  type Json,
} from '../src/schema.js';
import { collectManifestSecretEnvNames } from '../src/preflight.js';
import { serializePrettyYaml } from '../src/yaml.js';

const MINIMAL_LOCAL_YAML = `apiVersion: loopwright.dev/v1alpha1
kind: Taskpack
metadata:
  name: local-sync
spec:
  goal:
    candidate: Update generated docs.
    noChange: Confirm no updates needed.
  scope:
    writable:
      - docs/**
      - .claude/**
      - .github/workflows/**
    protected: []
  verification:
    localChecks: []
    externalGates: []
`;

describe('schema.ts: local vs github policy profiles and optional sections', () => {
  it('parses minimal local V2 manifests omitting triggers, publication, and memory with custom controlRoot', () => {
    const manifest = parseTaskpackManifest(MINIMAL_LOCAL_YAML, { controlRoot: '.ops' });
    assert.equal(manifest.metadata.name, 'local-sync');
    assert.equal(manifest.controlRoot, '.ops');
    assert.deepEqual(manifest.spec.triggers, {
      schedule: false,
      workflowDispatch: false,
      releasePublished: false,
      commentCommands: [],
      commentPrefixes: [],
    });
    assert.deepEqual(manifest.spec.publication, { mode: 'disabled' });
    assert.equal(manifest.spec.memory.directory, '.ops/memory/default');
    assert.equal(manifest.spec.memory.apply, 'disabled');
    assert.equal(manifest.spec.memory.onNoModelBudget, 'skip');
    assert.equal(hasAnyDeclaredGitHubTrigger(manifest.spec.triggers), false);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'schedule'), false);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, 'workflow_dispatch'), false);
    assert.equal(isGitHubTriggerDeclared(manifest.spec.triggers, { eventName: 'issue_comment', commentCommand: 'retry' }), false);

    // Local built-in protection contains only .git (no hardcoded .claude/.codex/CLAUDE.md/AGENTS.md or .github)
    assert.deepEqual(PROTECTED_AUTOMATION_PATHS, ['.git']);
    assert.deepEqual(LOCAL_PROTECTED_AUTOMATION_PATHS, ['.git']);
    assert.deepEqual(GITHUB_PROTECTED_AUTOMATION_PATHS, ['.github', '.git']);

    const effective = resolveEffectiveProtectedPaths(manifest);
    assert.ok(effective.includes('.git'));
    assert.ok(effective.includes('.ops'));
    for (const forbidden of ['.github', '.claude', '.codex', 'CLAUDE.md', 'AGENTS.md']) {
      assert.equal(effective.includes(forbidden), false, `local mode must not hardcode ${forbidden}`);
    }
  });

  it('refuses .github/workflows/** and undeclared triggers under policyProfile: github unless explicitly authorized', () => {
    // Under github profile without allowWorkflowWrites, writable .github/workflows/** is refused
    assert.throws(
      () => parseTaskpackManifest(MINIMAL_LOCAL_YAML, { policyProfile: 'github' }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );

    // Under github profile with requireDeclaredTrigger, omitted triggers fail with TASKPACK_TRIGGER_UNSUPPORTED
    const noGithubWriteYaml = `apiVersion: loopwright.dev/v1alpha1
kind: Taskpack
metadata:
  name: gh-no-triggers
spec:
  goal:
    candidate: Update docs.
    noChange: Verify docs.
  scope:
    writable:
      - docs/**
    protected: []
  verification:
    localChecks: []
    externalGates: []
`;
    assert.throws(
      () => parseTaskpackManifest(noGithubWriteYaml, { policyProfile: 'github', requireDeclaredTrigger: true }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_TRIGGER_UNSUPPORTED',
    );

    // Dual-key workflow unlock under github profile allows .github/workflows/** while keeping non-workflow .github/** protected
    const dualKeyYaml = `apiVersion: loopwright.dev/v1alpha1
kind: Taskpack
metadata:
  name: gh-workflows
spec:
  execution:
    mode: strict
    capabilities:
      allowWorkflowWrites: true
  goal:
    candidate: Update workflows.
    noChange: Verify workflows.
  scope:
    writable:
      - .github/workflows/**
    protected: []
  verification:
    localChecks: []
    externalGates: []
  triggers:
    schedule: true
    workflowDispatch: false
    releasePublished: false
    commentCommands:
      - retry
`;
    // Missing operator hostPolicy.allowWorkflowWrites -> refused
    assert.throws(
      () => parseTaskpackManifest(dualKeyYaml, { policyProfile: 'github', hostPolicy: { policyProfile: 'github', allowWorkflowWrites: false } }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );
    // Both keys present -> accepted and triggers declared properly
    const accepted = parseTaskpackManifest(dualKeyYaml, {
      policyProfile: 'github',
      requireDeclaredTrigger: true,
      hostPolicy: { policyProfile: 'github', allowWorkflowWrites: true },
      githubSiblings: ['.github/CODEOWNERS'],
    });
    assert.equal(isGitHubTriggerDeclared(accepted.spec.triggers, 'schedule'), true);
    assert.equal(isGitHubTriggerDeclared(accepted.spec.triggers, 'workflow_dispatch'), false);
    assert.equal(isGitHubTriggerDeclared(accepted.spec.triggers, { eventName: 'issue_comment', commentCommand: 'retry' }), true);
    assert.equal(isGitHubTriggerDeclared(accepted.spec.triggers, { eventName: 'issue_comment', commentCommand: 'revise' }), false);

    // Non-workflow .github sibling remains blocked even with allowWorkflowWrites: true
    const nonWorkflowSibling = dualKeyYaml.replace('.github/workflows/**', '.github/CODEOWNERS');
    assert.throws(
      () => parseTaskpackManifest(nonWorkflowSibling, {
        policyProfile: 'github',
        hostPolicy: { policyProfile: 'github', allowWorkflowWrites: true },
        githubSiblings: ['.github/CODEOWNERS'],
      }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );
  });

  it('requires branch/title fields only when publication.mode is pull_request and makes them optional when disabled', () => {
    const disabledMinimal = validateTaskpackManifestObject({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'pub-disabled' },
      spec: {
        goal: { candidate: 'Work', noChange: 'Verify' },
        scope: { writable: ['docs/**'], protected: [] },
        verification: { localChecks: [], externalGates: [] },
        publication: { mode: 'disabled' },
      },
    } as Json);
    assert.deepEqual(disabledMinimal.spec.publication, { mode: 'disabled' });

    assert.throws(
      () => validateTaskpackManifestObject({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'pub-pr-missing' },
        spec: {
          goal: { candidate: 'Work', noChange: 'Verify' },
          scope: { writable: ['docs/**'], protected: [] },
          verification: { localChecks: [], externalGates: [] },
          publication: { mode: 'pull_request' },
        },
      } as Json),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID' && err.path === '/spec/publication/targetBranch',
    );
  });

  it('preserves exact-file controlRoot proposal.path carve-out and sibling protection in both local and github profiles', () => {
    const rawDoc = {
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'auto-sync-demo' },
      spec: {
        goal: { candidate: 'Sync', noChange: 'Verify' },
        scope: {
          writable: ['.auto-sync/proposal.json', 'packages/**'],
          protected: ['.claude/**', 'CLAUDE.md', 'AGENTS.md'],
        },
        instructions: ['.auto-sync/instructions.md'],
        proposal: {
          path: '.auto-sync/proposal.json',
          requiredFields: ['schema_version'],
          schemaVersion: 1,
        },
        verification: {
          localChecks: [
            {
              id: 'verify',
              implementation: 'command.v1',
              parameters: { script: '.auto-sync/checks/verify.sh' },
            },
          ],
          externalGates: [],
        },
      },
    } as Json;

    for (const policyProfile of ['local', 'github'] as const) {
      const manifest = validateTaskpackV2Manifest(rawDoc, { controlRoot: '.auto-sync', policyProfile });
      const protectedSet = assertManifestScopeInvariants(manifest, {
        controlRoot: '.auto-sync',
        policyProfile,
        controlRootSiblings: ['.auto-sync/notes.md'],
      });
      assert.equal(protectedSet.includes('.auto-sync'), false, 'bare controlRoot omitted when proposal carved out');
      assert.ok(protectedSet.includes('.auto-sync/taskpack.yaml'));
      assert.ok(protectedSet.includes('.auto-sync/checks'));
      assert.ok(protectedSet.includes('.auto-sync/scripts'));
      assert.ok(protectedSet.includes('.auto-sync/instructions.md'));
      assert.ok(protectedSet.includes('.auto-sync/digests.lock.json'));
      assert.ok(protectedSet.includes('.auto-sync/notes.md'));
      assert.equal(canCarveOutControlRootProposal('.auto-sync/proposal.json', '.auto-sync', protectedSet), true);
      assert.equal(isControlRootProposalWritableAllowed('.auto-sync/proposal.json', ['.auto-sync/proposal.json', 'packages/**'], '.auto-sync', protectedSet), true);

      // Wildcard inside controlRoot MUST be refused even with proposal.path carve-out
      const wildcardDoc = structuredClone(rawDoc) as Record<string, Record<string, Record<string, unknown>>>;
      wildcardDoc['spec']!['scope']!['writable'] = ['.auto-sync/**'];
      assert.throws(
        () => validateTaskpackV2Manifest(wildcardDoc as unknown as Json, { controlRoot: '.auto-sync', policyProfile }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
      );
    }
  });

  it('allows spec.limits.fileBytes up to OVERLAY_LIMITS.maxMaxBytes (16 GiB) while preserving strict control caps', () => {
    const limits = validateTaskpackLimitsDeclaration({
      fileBytes: OVERLAY_LIMITS.maxMaxBytes,
      overlay: { maxFiles: 128, maxBytes: OVERLAY_LIMITS.maxMaxBytes },
      promptBytes: 1_048_576,
      toolArgsBytes: 4_194_304,
      toolResultBytes: 4_194_304,
      sessionBytes: 67_108_864,
    }, '/spec/limits');
    assert.equal(limits.fileBytes, 17_179_869_184);
    assert.equal(limits.overlay?.maxBytes, 17_179_869_184);

    assert.throws(
      () => validateTaskpackLimitsDeclaration({ fileBytes: OVERLAY_LIMITS.maxMaxBytes + 1 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ promptBytes: 1_048_576 + 1 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ toolArgsBytes: 4_194_304 + 1 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ toolResultBytes: 4_194_304 + 1 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ sessionBytes: 67_108_864 + 1 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // candidateEntries and limits.overlay.maxFiles scale to OVERLAY_LIMITS.maxMaxFiles (16_384) and reject 16_385
    assert.equal(OVERLAY_LIMITS.maxMaxFiles, 16_384);
    const wideLimits = validateTaskpackLimitsDeclaration({
      candidateEntries: 16_384,
      maxTurns: 120,
      maxRepairTurns: 40,
      overlay: { maxFiles: 16_384, maxBytes: OVERLAY_LIMITS.maxMaxBytes },
    }, '/spec/limits');
    assert.equal(wideLimits.candidateEntries, 16_384);
    assert.equal(wideLimits.maxTurns, 120);
    assert.equal(wideLimits.maxRepairTurns, 40);
    assert.deepEqual(wideLimits.overlay, { maxFiles: 16_384, maxBytes: OVERLAY_LIMITS.maxMaxBytes });
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ maxTurns: 0 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID' && err.path === '/spec/limits/maxTurns',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ maxRepairTurns: 1_025 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID' && err.path === '/spec/limits/maxRepairTurns',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ candidateEntries: 16_385 }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
    assert.throws(
      () => validateTaskpackLimitsDeclaration({ overlay: { maxFiles: 16_385, maxBytes: 16_777_216 } }, '/spec/limits'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // Oversized taskpack.yaml refused at TASKPACK_MANIFEST_BYTES + 1
    assert.throws(
      () => parseTaskpackDocument(new Uint8Array(TASKPACK_MANIFEST_BYTES + 1), 'yaml'),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );
  });

  it('enforces MULTI_TENANT_HOST_POLICY and refuses conflicting policyProfile declarations', () => {
    const privManifest = parseTaskpackManifest(`apiVersion: loopwright.dev/v1alpha1
kind: Taskpack
metadata:
  name: priv-demo
spec:
  execution:
    mode: privileged
  goal:
    candidate: Run privileged.
    noChange: Verify.
  scope:
    writable:
      - docs/**
    protected: []
  verification:
    localChecks: []
    externalGates: []
`, { enforceHostAuthority: false });

    assert.equal(MULTI_TENANT_HOST_POLICY.policyProfile, 'github');
    assert.equal(MULTI_TENANT_HOST_POLICY.allowPrivileged, false);
    assert.equal(MULTI_TENANT_HOST_POLICY.allowWorkflowWrites, false);
    assert.throws(
      () => assertMultiTenantManifestAuthority(privManifest),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_HOST_BINDING_INVALID',
    );
    assert.throws(
      () => validateManifestExecutionAuthority(privManifest, MULTI_TENANT_HOST_POLICY),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_HOST_BINDING_INVALID',
    );
    assert.doesNotThrow(() => validateExecutionAuthority(privManifest.spec.execution, { allowPrivileged: true }));

    // Conflicting options.policyProfile vs hostPolicy.policyProfile fails closed
    assert.throws(
      () => parseTaskpackManifest(MINIMAL_LOCAL_YAML, {
        policyProfile: 'local',
        hostPolicy: { policyProfile: 'github' },
      }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_HOST_BINDING_INVALID',
    );

    // Pretty YAML round-trip stays deterministic
    const serialized = serializePrettyYaml({ apiVersion: 'loopwright.dev/v1alpha1', kind: 'Taskpack' });
    assert.equal(serialized, 'apiVersion: loopwright.dev/v1alpha1\nkind: Taskpack\n');

    // effectiveProtectedPaths respects policyProfile explicitly
    const localPaths = effectiveProtectedPaths([], { controlRoot: '.ops', policyProfile: 'local' });
    assert.equal(localPaths.includes('.github'), false);
    const githubPaths = effectiveProtectedPaths([], { controlRoot: '.ops', policyProfile: 'github' });
    assert.equal(githubPaths.includes('.github'), true);

    // command.v1 parameters.networkMode accepts "none" and authorized "loopback-only", and fails closed otherwise
    const loopbackAllowed = validateTaskpackV2Manifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'netmode-check' },
      spec: {
        execution: { mode: 'strict', capabilities: { allowCheckNetwork: true } },
        goal: { candidate: 'Check netmode.', noChange: 'Verify.' },
        scope: { writable: ['docs/**'], protected: [] },
        verification: {
          localChecks: [
            { id: 'verify', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', networkMode: 'loopback-only' } },
          ],
          externalGates: [],
        },
      },
    }, { hostPolicy: { allowPrivileged: true } });
    assert.equal(loopbackAllowed.spec.verification.localChecks[0]?.parameters?.['networkMode'], 'loopback-only');

    assert.throws(
      () => validateTaskpackV2Manifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'netmode-unauth' },
        spec: {
          goal: { candidate: 'Check netmode.', noChange: 'Verify.' },
          scope: { writable: ['docs/**'], protected: [] },
          verification: {
            localChecks: [
              { id: 'verify', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', networkMode: 'loopback-only' } },
            ],
            externalGates: [],
          },
        },
      }, { hostPolicy: { allowPrivileged: true } }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );
    assert.throws(
      () => validateTaskpackV2Manifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'netmode-bad-enum' },
        spec: {
          execution: { mode: 'strict', capabilities: { allowCheckNetwork: true } },
          goal: { candidate: 'Check netmode.', noChange: 'Verify.' },
          scope: { writable: ['docs/**'], protected: [] },
          verification: {
            localChecks: [
              { id: 'verify', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', networkMode: 'allow-outbound' } },
            ],
            externalGates: [],
          },
        },
      }, { hostPolicy: { allowPrivileged: true } }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // R3-7: .auto-sync/taskpack.yaml declares RUNNER_ENVIRONMENT cleanly while other RUNNER_* names remain reserved
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const selfUpgradeYaml = readFileSync(resolve(repoRoot, '.auto-sync/taskpack.yaml'), 'utf8');
    const selfUpgradeManifest = parseTaskpackManifest(selfUpgradeYaml, {
      controlRoot: '.auto-sync',
      hostPolicy: { allowPrivileged: true },
    });
    const verifyCheck = selfUpgradeManifest.spec.verification.localChecks.find(c => c.id === 'auto-sync-verify');
    assert.ok(verifyCheck !== undefined);
    const verifyEnvList = verifyCheck.parameters?.['env'];
    assert.ok(Array.isArray(verifyEnvList) && verifyEnvList.includes('RUNNER_ENVIRONMENT'));

    assert.throws(
      () => validateTaskpackV2Manifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'runner-temp-blocked' },
        spec: {
          goal: { candidate: 'Check env.', noChange: 'Verify.' },
          scope: { writable: ['docs/**'], protected: [] },
          verification: {
            localChecks: [
              { id: 'verify', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', env: ['RUNNER_TEMP'] } },
            ],
            externalGates: [],
          },
        },
      }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // R4-5: literal env map (envMap) and spec.vars MUST reject RUNNER_ENVIRONMENT and GITHUB_ACTIONS
    for (const forgedEnv of [
      { RUNNER_ENVIRONMENT: 'github-hosted' },
      { GITHUB_ACTIONS: 'true' },
    ]) {
      assert.throws(
        () => validateTaskpackV2Manifest({
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'forged-runner-env' },
          spec: {
            goal: { candidate: 'Check env.', noChange: 'Verify.' },
            scope: { writable: ['docs/**'], protected: [] },
            verification: {
              localChecks: [
                { id: 'verify', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', env: forgedEnv } },
              ],
              externalGates: [],
            },
          },
        }),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
      );
    }
    assert.throws(
      () => validateTaskpackV2Manifest({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'forged-vars-runner-env' },
        spec: {
          vars: { RUNNER_ENVIRONMENT: 'github-hosted' },
          goal: { candidate: 'Check env.', noChange: 'Verify.' },
          scope: { writable: ['docs/**'], protected: [] },
          verification: { localChecks: [], externalGates: [] },
        },
      }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    const verifyShPath = resolve(repoRoot, '.auto-sync/checks/verify.sh');
    const bashCheck = spawnSync('bash', ['-n', verifyShPath], { encoding: 'utf8' });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);
  });
});

describe('schema.ts: T5 git-file/http-page upstreams, extract, spec.web, and secret hygiene', () => {
  const baseManifest = (extraSpec: Readonly<Record<string, Json>>): Json => ({
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'Taskpack',
    metadata: { name: 'web-sync' },
    spec: {
      goal: { candidate: 'Sync upstream tables.', noChange: 'Confirm up to date.' },
      scope: { writable: ['docs/**'], protected: [] },
      verification: { localChecks: [], externalGates: [] },
      ...extraSpec,
    },
  });

  it('validates DTK git-file and PPU http-page discriminated upstreams and all extract modes', () => {
    const manifest = validateTaskpackV2Manifest(baseManifest({
      upstreams: [
        {
          id: 'hygon-dtk-images',
          kind: 'git-file',
          source: 'HYGON-AI/inference-cookbook-das',
          ref: 'main',
          filePath: 'docs/model-deployment/docker_images.md',
          extract: {
            mode: 'markdown-table',
            headerContains: ['框架', '版本号', '推荐镜像'],
            columns: ['框架', '版本号', '推荐镜像'],
            maxTokens: 32,
            maxTokenBytes: 200,
          },
          watchedPaths: ['docs'],
        },
        {
          id: 'alibaba-ppu-sglang-images',
          kind: 'http-page',
          source: 'https://help.aliyun.com/en/document_detail/3172891.html',
          extract: {
            mode: 'html-table',
            afterHeading: 'Images',
            headerContains: ['Image type', 'Image address', 'SGLang version'],
            columns: ['Image type', 'Image address', 'SGLang version'],
          },
          watchedPaths: ['docs'],
        },
      ],
    }));

    assert.equal(manifest.spec.upstreams.length, 2);
    assert.equal(manifest.spec.upstreams[0]!.kind, 'git-file');
    assert.equal(manifest.spec.upstreams[1]!.kind, 'http-page');

    for (const spec of [
      { mode: 'raw' },
      { mode: 'html-text' },
      { mode: 'rss-atom' },
      { mode: 'section', heading: 'Release Notes', includeSubheadings: false },
      { mode: 'markdown-table', columns: [0, 'Version'] },
      { mode: 'html-table', afterHeading: 'Images', columns: [0, 1] },
      { mode: 'regex-all', pattern: 'v\\d+\\.\\d+\\.\\d+(?:-[a-z0-9.]+)?', flags: 'gi', group: 0, timeoutMs: 250 },
    ]) {
      const parsed = validateExtractSpec(spec, '/extract');
      assert.equal(parsed.mode, spec.mode);
    }
  });

  it('rejects invalid git-file, http-page, legacy cross-fields, selector, and unsafe regex-all specs', () => {
    const invalidUpstreams: readonly { readonly label: string; readonly upstream: Json }[] = [
      {
        label: 'git-file traversal',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', filePath: '../secret.md', watchedPaths: [] },
      },
      {
        label: 'git-file absolute path',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', filePath: '/etc/passwd', watchedPaths: [] },
      },
      {
        label: 'git-file backslash',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', filePath: 'docs\\a.md', watchedPaths: [] },
      },
      {
        label: 'git-file bad source',
        upstream: { id: 'u1', kind: 'git-file', source: 'https://github.com/org/repo', filePath: 'README.md', watchedPaths: [] },
      },
      {
        label: 'git-file bad ref',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', ref: 'main..evil', filePath: 'README.md', watchedPaths: [] },
      },
      {
        label: 'git-file missing filePath',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', watchedPaths: [] },
      },
      {
        label: 'git-file monotonicSemver',
        upstream: { id: 'u1', kind: 'git-file', source: 'org/repo', filePath: 'a.md', monotonicSemver: true, watchedPaths: [] },
      },
      {
        label: 'http-page plain http loopback',
        upstream: { id: 'u1', kind: 'http-page', source: 'http://127.0.0.1/page.html', extract: { mode: 'html-text' }, watchedPaths: [] },
      },
      {
        label: 'http-page missing extract',
        upstream: { id: 'u1', kind: 'http-page', source: 'https://example.com/page.html', watchedPaths: [] },
      },
      {
        label: 'http-page monotonicSemver true',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/page.html',
          extract: { mode: 'html-text' }, monotonicSemver: true, watchedPaths: [],
        },
      },
      {
        label: 'http-page ref forbidden',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/page.html',
          ref: 'main', extract: { mode: 'html-text' }, watchedPaths: [],
        },
      },
      {
        label: 'legacy http-json extract forbidden',
        upstream: {
          id: 'u1', kind: 'http-json', source: 'https://example.com/a.json',
          extract: { mode: 'raw' }, watchedPaths: [],
        },
      },
      {
        label: 'extract.selector unsupported',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/a.html',
          extract: { mode: 'html-table', selector: 'table.versions' }, watchedPaths: [],
        },
      },
      {
        label: 'unsafe ReDoS regex-all',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/a.html',
          extract: { mode: 'regex-all', pattern: '(a+)+$' }, watchedPaths: [],
        },
      },
      {
        label: 'backref regex-all',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/a.html',
          extract: { mode: 'regex-all', pattern: '(a)\\1' }, watchedPaths: [],
        },
      },
      {
        label: 'lookahead regex-all',
        upstream: {
          id: 'u1', kind: 'http-page', source: 'https://example.com/a.html',
          extract: { mode: 'regex-all', pattern: '(?=a+)' }, watchedPaths: [],
        },
      },
    ];

    for (const tc of invalidUpstreams) {
      assert.throws(
        () => validateTaskpackV2Manifest(baseManifest({ upstreams: [tc.upstream] })),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
        tc.label,
      );
    }
  });

  it('always protects <controlRoot>/observed even when proposalPath is carved out', () => {
    const protectedPaths = effectiveProtectedPaths([], {
      controlRoot: '.ops',
      proposalPath: '.ops/proposal.json',
    });
    assert.ok(protectedPaths.includes('.ops/observed'));

    assert.throws(
      () => validateTaskpackV2Manifest(baseManifest({
        proposal: { path: '.ops/proposal.json', requiredFields: ['version'], schemaVersion: 1 },
        scope: { writable: ['.ops/proposal.json', '.ops/observed/u1.json'], protected: [] },
      }), { controlRoot: '.ops' }),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_SCOPE_VIOLATION',
    );
  });

  it('validates spec.web, rejects bad domains/reserved web server id/confused-deputy apiKeyEnv, and enforces secret hygiene', () => {
    const validManifest = validateTaskpackV2Manifest(baseManifest({
      web: {
        fetch: {
          enabled: true,
          allowedDomains: ['DOCS.Example.COM.', '*.aliyun.com'],
          maxBytes: 262_144,
          maxCallsPerRun: 16,
          timeoutSeconds: 15,
        },
        search: {
          enabled: true,
          provider: 'custom-http',
          endpointUrl: 'https://search.example.com/v1/query',
          method: 'POST',
          bodyTemplate: { q: '{{query}}', limit: '{{maxResults}}' },
          resultPointer: '/results',
          apiKeyEnv: 'CUSTOM_WEB_SEARCH_KEY',
          authHeader: 'X-Search-Key',
          allowedDomains: ['*.example.com'],
          maxResults: 5,
          maxCallsPerRun: 8,
          timeoutSeconds: 10,
        },
      },
      roles: [
        { id: 'worker', purpose: 'task', provider: 'openai', model: 'gpt-5', mcpServers: ['web'] },
        { id: 'verifier-default', purpose: 'review', provider: 'openai', model: 'gpt-5' },
        { id: 'verifier-web', purpose: 'review', provider: 'openai', model: 'gpt-5', mcpServers: ['web'] },
      ],
    }));

    assert.deepEqual(validManifest.spec.web?.fetch?.allowedDomains, ['docs.example.com', '*.aliyun.com']);
    assert.deepEqual(validManifest.spec.roles?.[1]?.mcpServers, []);
    assert.deepEqual(validManifest.spec.roles?.[2]?.mcpServers, ['web']);
    assert.ok(collectWebReferencedEnvNames(validManifest.spec.web).has('CUSTOM_WEB_SEARCH_KEY'));
    assert.ok(collectManifestSecretEnvNames(validManifest).has('CUSTOM_WEB_SEARCH_KEY'));

    // command.v1 must not reference spec.web.search.apiKeyEnv
    assert.throws(
      () => validateTaskpackV2Manifest(baseManifest({
        web: {
          search: {
            enabled: true,
            provider: 'custom-http',
            endpointUrl: 'https://search.example.com/q',
            resultPointer: '/items',
            apiKeyEnv: 'CUSTOM_WEB_SEARCH_KEY',
          },
        },
        verification: {
          localChecks: [
            { id: 'chk', implementation: 'command.v1', parameters: { script: '.loopwright/checks/v.sh', env: ['CUSTOM_WEB_SEARCH_KEY'] } },
          ],
          externalGates: [],
        },
      })),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // Reserved mcp.servers[].id === 'web'
    assert.throws(
      () => validateTaskpackV2Manifest(baseManifest({
        mcp: {
          servers: [
            { id: 'web', transport: 'http', url: 'https://mcp.example.com/mcp' },
          ],
        },
      })),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // Role referencing 'web' when spec.web is absent fails closed
    assert.throws(
      () => validateTaskpackV2Manifest(baseManifest({
        roles: [
          { id: 'worker', purpose: 'task', provider: 'openai', model: 'gpt-5', mcpServers: ['web'] },
        ],
      })),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // Empty allowedDomains when fetch.enabled === true
    assert.throws(
      () => validateTaskpackV2Manifest(baseManifest({
        web: { fetch: { enabled: true, allowedDomains: [] } },
      })),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
    );

    // Invalid allowedDomains patterns
    for (const badDomain of ['*', '*.com', '*.*.example.com', '93.184.216.34', '[2606:4700::1]', 'help.\u0430liyun.com', 'evil.com/path']) {
      assert.throws(
        () => validateTaskpackV2Manifest(baseManifest({
          web: { fetch: { enabled: true, allowedDomains: [badDomain] } },
        })),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
        `bad domain: ${badDomain}`,
      );
    }

    // Invalid search endpointUrl, resultPointer, authHeader, provider
    for (const badSearch of [
      { enabled: true, provider: 'other', endpointUrl: 'https://search.example.com/q', resultPointer: '/items' },
      { enabled: true, provider: 'custom-http', endpointUrl: 'http://search.example.com/q', resultPointer: '/items' },
      { enabled: true, provider: 'custom-http', endpointUrl: 'https://93.184.216.34/q', resultPointer: '/items' },
      { enabled: true, provider: 'custom-http', endpointUrl: 'https://search.example.com/q', resultPointer: 'items' },
      { enabled: true, provider: 'custom-http', endpointUrl: 'https://search.example.com/q', resultPointer: '/__proto__/x' },
      { enabled: true, provider: 'custom-http', endpointUrl: 'https://search.example.com/q', resultPointer: '/items', authHeader: 'Host' },
    ]) {
      assert.throws(
        () => validateTaskpackV2Manifest(baseManifest({ web: { search: badSearch } })),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
        `bad search: ${JSON.stringify(badSearch)}`,
      );
    }

    // Sum-18: spec.web.search: { enabled: false } allowed without endpointUrl/resultPointer/provider,
    // while invalid fields provided while disabled still fail closed
    const disabledSearch = validateTaskpackV2Manifest(baseManifest({
      web: { search: { enabled: false } },
    }));
    assert.equal(disabledSearch.spec.web?.search?.enabled, false);
    for (const badDisabledSearch of [
      { enabled: false, provider: 'other' },
      { enabled: false, endpointUrl: 'http://search.example.com/q' },
      { enabled: false, resultPointer: 'not-a-pointer' },
    ]) {
      assert.throws(
        () => validateTaskpackV2Manifest(baseManifest({ web: { search: badDisabledSearch } })),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
        `bad disabled search: ${JSON.stringify(badDisabledSearch)}`,
      );
    }

    // Confused-deputy apiKeyEnv blocklist (carbon trap #7)
    for (const forbiddenEnv of [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'OPENAI_API_KEY',
      'OPENAI_API_KEY_1',
      'TYPESAFE_API_KEY',
      'LOOPWRIGHT_GATE_SIGNING_SECRET',
      'INPUT_GITHUB_TOKEN',
      'GITHUB_APP_PRIVATE_KEY',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
      'RUNNER_TEMP',
      'AWS_CUSTOM_KEY',
      'NPM_TOKEN',
      'NODE_AUTH_TOKEN',
      'LLM_TOKEN',
      'MY_MODEL_KEY',
      'MY_MODEL_KEY_2',
      'MY_GATE_SIGN_KEY',
      'MY_GATE_SIGN_KEY_1',
    ]) {
      assert.throws(
        () => validateTaskpackV2Manifest(baseManifest({
          models: [{ provider: 'custom', id: 'm1', apiKeyEnv: 'MY_MODEL_KEY' }],
          verification: {
            localChecks: [],
            externalGates: [{ id: 'ext', gateId: 'g1', endpointId: 'e1', required: true, signingCredentialRef: 'MY_GATE_SIGN_KEY' }],
          },
          web: {
            search: {
              enabled: true,
              provider: 'custom-http',
              endpointUrl: 'https://search.example.com/q',
              resultPointer: '/items',
              apiKeyEnv: forbiddenEnv,
            },
          },
        })),
        (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_MANIFEST_INVALID',
        `forbidden apiKeyEnv: ${forbiddenEnv}`,
      );
    }

    // allowUnisolatedWeb dual-key handshake
    const privNoWeb = validateTaskpackV2Manifest(
      baseManifest({ execution: { mode: 'privileged' } }),
      { hostPolicy: { allowPrivileged: true } },
    );
    assert.notEqual(privNoWeb.spec.execution?.capabilities.allowUnisolatedWeb, true);

    assert.throws(
      () => validateTaskpackV2Manifest(
        baseManifest({ execution: { mode: 'privileged', capabilities: { allowUnisolatedWeb: true } } }),
        { hostPolicy: { allowPrivileged: true } },
      ),
      (err: unknown) => err instanceof TaskpackError && err.code === 'TASKPACK_HOST_BINDING_INVALID',
    );

    const dualKeyWeb = validateTaskpackV2Manifest(
      baseManifest({ execution: { mode: 'privileged', capabilities: { allowUnisolatedWeb: true } } }),
      { hostPolicy: { allowPrivileged: true, allowUnisolatedWeb: true } },
    );
    assert.equal(dualKeyWeb.spec.execution?.capabilities.allowUnisolatedWeb, true);
  });
});
