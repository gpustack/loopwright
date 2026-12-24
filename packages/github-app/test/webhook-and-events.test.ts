import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertWebSandboxPosture,
  collectTaskpackDigestTargets,
  computeRepairChainId,
  computeTaskpackDigests,
  isWebEnabled,
  loadTaskpackSuite,
  makeTreeWritableForCleanup,
  parseYamlDocument,
  serializePrettyYaml,
  validateTaskpackV2Manifest,
  writeDigestLockfile,
  writeObservedUpstreamSnapshot,
  type SuiteHandoffPlan,
} from '@loopwright/taskpack';
import { createFastTurnkeyAdapter } from './fast-turnkey-adapter.js';
import {
  buildSuiteHandoffMatrix,
  dispatchSuiteHandoffs,
  fetchPullRequestChangedFiles,
  GitHubAppError,
  intakeWebhookDelivery,
  runActionCli,
  runGitHubActionEntrypoint,
  serializeActionResultSummary,
  startGitHubAppControlPlane,
  SecretScrubber,
  validatePullRequestMergedPayload,
  validateWorkflowRunCompletedPayload,
  WebhookDeliveryStore,
  type WorkflowDispatchHandoffReceipt,
} from '../src/index.js';

const WEBHOOK_SECRET = 'whsec_test_t8a_events_secret';
const REPO_FULL_NAME = 'octocat/pipeline-factory';

function signBody(body: Buffer, secret = WEBHOOK_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(err => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('failed to bind local HTTP server');
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    }),
  };
}

function initGitRepo(repoDir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Author'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function createEventSuiteFixture(options?: {
  readonly handoffMode?: 'matrix-output' | 'workflow-dispatch' | 'both';
  readonly includeSliceScript?: boolean;
  readonly omitHandoffRef?: boolean;
  readonly omitBaseBranchFilter?: boolean;
}): Promise<{
  readonly holder: string;
  readonly repoRoot: string;
  readonly runRoot: string;
  readonly headSha: string;
  readonly olderSha: string;
  readonly suitePath: string;
  readonly taskpackPath: string;
}> {
  const base = await realpath(tmpdir());
  const holder = await mkdtemp(join(base, 'lw-t8a-events-'));
  const repoRoot = join(holder, 'repo');
  const runRoot = join(holder, 'runs');
  await mkdir(join(repoRoot, '.loopwright', 'scripts'), { recursive: true });
  await mkdir(join(repoRoot, 'docker', 'vllm'), { recursive: true });
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await writeFile(join(repoRoot, 'docker', 'vllm', 'Dockerfile'), 'FROM scratch\n', 'utf8');

  const olderSha = initGitRepo(repoRoot);

  const taskpackPath = '.loopwright/taskpack.yaml';
  const suitePath = '.loopwright/suite.yaml';
  const sliceScriptPath = '.loopwright/scripts/slices.mjs';

  if (options?.includeSliceScript === true) {
    await writeFile(
      join(repoRoot, sliceScriptPath),
      `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const slices = [];
for (const file of input.changedFiles ?? []) {
  if (file.startsWith('docker/vllm/')) slices.push({ backend: 'vllm', arch: 'amd64' });
  if (file.startsWith('docker/sglang/')) slices.push({ backend: 'sglang', arch: 'arm64' });
}
process.stdout.write(JSON.stringify({ slices }));
`,
      { mode: 0o755 },
    );
  }

  const taskpackDoc = {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'Taskpack',
    metadata: { name: 'runner-sync' },
    spec: {
      goal: { candidate: 'Sync runner images.', noChange: 'Confirm no change.' },
      scope: {
        writable: ['docker/**'],
        protected: ['.loopwright/**'],
      },
      upstreams: [],
      outputs: {
        slices: options?.includeSliceScript === true
          ? { kind: 'script', script: sliceScriptPath, timeoutSeconds: 10 }
          : {
            kind: 'path-map',
            rules: [
              { match: ['docker/vllm/**'], slice: { backend: 'vllm', arch: 'amd64' } },
              { match: ['docker/sglang/**'], slice: { backend: 'sglang', arch: 'arm64' } },
            ],
          },
      },
      triggers: {
        schedule: false,
        workflowDispatch: true,
        releasePublished: false,
        commentCommands: ['status'],
        events: [
          {
            on: 'pull_request.merged',
            where: {
              ...(options?.omitBaseBranchFilter === true ? {} : { baseBranches: ['main'] }),
              headBranchPrefixes: ['auto-sync/'],
              paths: ['docker/**'],
            },
          },
          {
            on: 'tag.pushed',
            where: { tagPrefixes: ['v'] },
          },
          {
            on: 'workflow_run.completed',
            where: {
              workflowPaths: ['.github/workflows/pack.yml'],
              conclusions: ['failure'],
            },
          },
        ],
      },
      verification: {
        localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }],
        externalGates: [],
      },
      publication: {
        mode: 'pull_request',
        targetBranch: 'main',
        headBranchPrefix: 'auto-sync/',
        titleTemplate: 'chore: sync runner images',
      },
      models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
    },
  };

  await writeFile(join(repoRoot, taskpackPath), serializePrettyYaml(taskpackDoc), 'utf8');

  if (options?.includeSliceScript === true) {
    const manifest = validateTaskpackV2Manifest(taskpackDoc);
    const lockfile = await computeTaskpackDigests(repoRoot, manifest, '.loopwright');
    await writeDigestLockfile(repoRoot, '.loopwright/digests.lock.json', lockfile);
  }

  const mode = options?.handoffMode ?? 'matrix-output';
  const handoffs = [];
  if (mode === 'matrix-output' || mode === 'both') {
    handoffs.push({
      id: 'pack-matrix',
      on: 'pull_request.merged',
      domain: 'runner',
      mode: 'matrix-output',
      workflow: '.github/workflows/pack.yml',
      ref: 'main',
      staticInputs: { profile: 'release' },
    });
  }
  if (mode === 'workflow-dispatch' || mode === 'both') {
    handoffs.push({
      id: 'pack-dispatch',
      on: 'pull_request.merged',
      domain: 'runner',
      mode: 'workflow-dispatch',
      workflow: '.github/workflows/pack.yml',
      ...(options?.omitHandoffRef === true ? {} : { ref: 'main' }),
      staticInputs: { profile: 'release' },
    });
  }

  const suiteDoc = {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'TaskpackSuite',
    metadata: { name: 'runner-suite' },
    spec: {
      domains: [
        { id: 'runner', taskpack: taskpackPath },
      ],
      handoffs,
    },
  };
  await writeFile(join(repoRoot, suitePath), serializePrettyYaml(suiteDoc), 'utf8');

  execFileSync('git', ['add', '-A'], { cwd: repoRoot, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add suite and taskpack'], { cwd: repoRoot, stdio: 'ignore' });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();

  return { holder, repoRoot, runRoot, headSha, olderSha, suitePath, taskpackPath };
}

function makePullRequestPayload(overrides: {
  action?: string;
  merged?: boolean;
  mergeCommitSha?: string | null;
  headRepoFullName?: string;
  headRepoFork?: boolean;
  headRef?: string;
  baseRef?: string;
  changedFiles?: number;
  prNumber?: number;
  body?: string;
  title?: string;
} = {}): Record<string, unknown> {
  const headRepoFullName = overrides.headRepoFullName ?? REPO_FULL_NAME;
  return {
    action: overrides.action ?? 'closed',
    number: overrides.prNumber ?? 42,
    installation: { id: 1001 },
    repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
    pull_request: {
      number: overrides.prNumber ?? 42,
      merged: overrides.merged ?? true,
      merge_commit_sha: overrides.mergeCommitSha === undefined ? 'a'.repeat(40) : overrides.mergeCommitSha,
      title: overrides.title ?? '/loopwright revise do not route as comment',
      body: overrides.body ?? '/loopwright revise malicious command in PR body',
      changed_files: overrides.changedFiles ?? 2,
      head: {
        ref: overrides.headRef ?? 'auto-sync/vllm',
        sha: 'b'.repeat(40),
        repo: { id: headRepoFullName === REPO_FULL_NAME ? 2002 : 9999, full_name: headRepoFullName, fork: overrides.headRepoFork ?? false },
      },
      base: {
        ref: overrides.baseRef ?? 'main',
        sha: 'c'.repeat(40),
        repo: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
      },
    },
  };
}

function makeWorkflowRunPayload(overrides: {
  action?: string;
  workflowPath?: string | undefined;
  workflowRunPath?: string | undefined;
  workflowName?: string;
  headRepoFullName?: string;
  headRepoFork?: boolean;
  event?: string;
  conclusion?: string;
  headSha?: string;
  headBranch?: string;
} = {}): Record<string, unknown> {
  const headRepoFullName = overrides.headRepoFullName ?? REPO_FULL_NAME;
  const wfPath = 'workflowPath' in overrides ? overrides.workflowPath : '.github/workflows/pack.yml';
  const wrPath = 'workflowRunPath' in overrides ? overrides.workflowRunPath : wfPath;
  return {
    action: overrides.action ?? 'completed',
    installation: { id: 1001 },
    repository: { id: 2002, full_name: REPO_FULL_NAME, fork: false },
    workflow: {
      id: 77,
      name: overrides.workflowName ?? 'Pack',
      ...(wfPath !== undefined ? { path: wfPath } : {}),
    },
    workflow_run: {
      id: 555001,
      name: overrides.workflowName ?? 'Pack',
      ...(wrPath !== undefined ? { path: wrPath } : {}),
      event: overrides.event ?? 'workflow_dispatch',
      conclusion: overrides.conclusion ?? 'failure',
      head_branch: overrides.headBranch ?? 'main',
      head_sha: overrides.headSha ?? 'd'.repeat(40),
      head_repository: {
        id: headRepoFullName === REPO_FULL_NAME ? 2002 : 9999,
        full_name: headRepoFullName,
        fork: overrides.headRepoFork ?? false,
      },
    },
  };
}

describe('T8a: webhook event admission, base-revision rules, handoff-matrix, and allow-unisolated-web', () => {
  it('enforces fail-closed pull_request, push, and workflow_run admission in intakeWebhookDelivery', () => {
    const store = new WebhookDeliveryStore();
    let seq = 1;
    const deliver = (eventName: string, payload: Record<string, unknown>) => {
      const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
      const deliveryId = `deliv-t8a-${String(seq++).padStart(4, '0')}`;
      return intakeWebhookDelivery({
        rawBody,
        signatureHeader: signBody(rawBody),
        secret: WEBHOOK_SECRET,
        eventName,
        deliveryId,
        receivedAtMs: 1_700_000_000_000 + seq,
        taskpackId: 'runner-sync',
      }, store);
    };

    // pull_request: merged same-repo accepted as discover (NEVER routed to comment/revise!)
    const prMerged = deliver('pull_request', makePullRequestPayload());
    assert.equal(prMerged.kind, 'accepted');
    if (prMerged.kind === 'accepted') {
      assert.equal(prMerged.action, 'discover');
      assert.equal(prMerged.command, null);
    }

    // pull_request: closed-unmerged, opened, fork, missing merge_commit_sha, and > 3000 files ignored
    assert.equal(deliver('pull_request', makePullRequestPayload({ merged: false })).kind, 'ignored');
    assert.equal(deliver('pull_request', makePullRequestPayload({ action: 'opened', merged: false })).kind, 'ignored');
    assert.equal(
      deliver('pull_request', makePullRequestPayload({ headRepoFullName: 'attacker/pipeline-factory', headRepoFork: true })).kind,
      'ignored',
    );
    assert.equal(deliver('pull_request', makePullRequestPayload({ mergeCommitSha: null })).kind, 'ignored');
    assert.equal(deliver('pull_request', makePullRequestPayload({ changedFiles: 3001 })).kind, 'ignored');

    // push: refs/tags/* accepted; branch push & deleted tag ignored
    const tagAccepted = deliver('push', {
      ref: 'refs/tags/v1.4.0',
      deleted: false,
      after: 'e'.repeat(40),
      installation: { id: 1001 },
      repository: { id: 2002, full_name: REPO_FULL_NAME },
    });
    assert.equal(tagAccepted.kind, 'accepted');

    assert.equal(
      deliver('push', {
        ref: 'refs/heads/main',
        deleted: false,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: REPO_FULL_NAME },
      }).kind,
      'ignored',
    );
    assert.equal(
      deliver('push', {
        ref: 'refs/tags/v1.4.0',
        deleted: true,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: REPO_FULL_NAME },
      }).kind,
      'ignored',
    );

    // workflow_run: completed same-repo with exact path accepted; requested/in_progress/fork/missing-path ignored
    const wrAccepted = deliver('workflow_run', makeWorkflowRunPayload());
    assert.equal(wrAccepted.kind, 'accepted');
    assert.equal(deliver('workflow_run', makeWorkflowRunPayload({ action: 'requested' })).kind, 'ignored');
    assert.equal(deliver('workflow_run', makeWorkflowRunPayload({ action: 'in_progress' })).kind, 'ignored');
    assert.equal(
      deliver('workflow_run', makeWorkflowRunPayload({ headRepoFullName: 'attacker/pipeline-factory', headRepoFork: true })).kind,
      'ignored',
    );
    assert.equal(
      deliver('workflow_run', makeWorkflowRunPayload({ workflowPath: undefined, workflowRunPath: undefined })).kind,
      'ignored',
    );
    assert.equal(
      deliver('workflow_run', makeWorkflowRunPayload({
        workflowPath: '.github/workflows/pack.yml',
        workflowRunPath: '.github/workflows/evil.yml',
      })).kind,
      'ignored',
    );
  });

  it('paginates GET /pulls/{n}/files and fails closed above 3000 files or on cross-origin Link', async () => {
    let pageCalls = 0;
    const server = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/42/files`) {
        pageCalls += 1;
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          res.setHeader('link', `<${server.url}/repos/${REPO_FULL_NAME}/pulls/42/files?per_page=100&page=2>; rel="next"`);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify([{ filename: 'docker/vllm/Dockerfile' }]));
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'README.md' }]));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/99/files`) {
        // Cross-origin next link must fail closed
        res.setHeader('link', '<https://evil.example/steal?page=2>; rel="next"');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'docker/vllm/Dockerfile' }]));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/100/files`) {
        const page = Number(url.searchParams.get('page') ?? '1');
        const entries = Array.from({ length: 100 }, (_, i) => ({
          filename: `dir/file-${page}-${i}.txt`,
        }));
        res.setHeader('link', `<${server.url}/repos/${REPO_FULL_NAME}/pulls/100/files?per_page=100&page=${page + 1}>; rel="next"`);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(entries));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const okRes = await fetchPullRequestChangedFiles({
        repositoryFullName: REPO_FULL_NAME,
        prNumber: 42,
        apiBaseUrl: server.url,
        expectedChangedFilesCount: 2,
      });
      assert.equal(okRes.ok, true);
      if (okRes.ok) {
        assert.deepEqual(okRes.files, ['docker/vllm/Dockerfile', 'README.md']);
        assert.equal(okRes.totalCount, 2);
      }
      assert.equal(pageCalls, 2);

      // Immediate fail-closed on expectedChangedFilesCount > 3000 (0 extra HTTP calls)
      const beforeCount = pageCalls;
      const preExceeded = await fetchPullRequestChangedFiles({
        repositoryFullName: REPO_FULL_NAME,
        prNumber: 42,
        apiBaseUrl: server.url,
        expectedChangedFilesCount: 3001,
      });
      assert.equal(preExceeded.ok, false);
      if (!preExceeded.ok) assert.equal(preExceeded.kind, 'changed_files_exceeded');
      assert.equal(pageCalls, beforeCount);

      // Fail-closed on cross-origin pagination link
      const xOrigin = await fetchPullRequestChangedFiles({
        repositoryFullName: REPO_FULL_NAME,
        prNumber: 99,
        apiBaseUrl: server.url,
      });
      assert.equal(xOrigin.ok, false);
      if (!xOrigin.ok) assert.equal(xOrigin.reason, 'pull_request_files_invalid_link');

      // Fail-closed when paginated files exceed 3000 ceiling
      const paginatedExceeded = await fetchPullRequestChangedFiles({
        repositoryFullName: REPO_FULL_NAME,
        prNumber: 100,
        apiBaseUrl: server.url,
      });
      assert.equal(paginatedExceeded.ok, false);
      if (!paginatedExceeded.ok) assert.equal(paginatedExceeded.kind, 'changed_files_exceeded');
    } finally {
      await server.close();
    }
  });

  it('enforces pull_request, push, and workflow_run admission in GitHub App control plane service', async () => {
    const fixture = await createEventSuiteFixture({ handoffMode: 'matrix-output' });
    const mockGitHub = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/42/files`) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'docker/vllm/Dockerfile' }]));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/43/files`) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'README.md' }]));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/git/ref/heads/main`) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: { sha: fixture.headSha, type: 'commit' } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const suite = await loadTaskpackSuite({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        policyProfile: 'github',
      });
      const controlPlane = await startGitHubAppControlPlane({
        host: '127.0.0.1',
        port: 0,
        webhookSecret: WEBHOOK_SECRET,
        suite,
        repositoryRoot: fixture.repoRoot,
        apiBaseUrl: mockGitHub.url,
      });
      try {
        let seq = 1;
        const postWebhook = async (eventName: string, payload: Record<string, unknown>) => {
          const raw = Buffer.from(JSON.stringify(payload), 'utf8');
          const resp = await fetch(`${controlPlane.url}${controlPlane.webhookPath}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-github-event': eventName,
              'x-github-delivery': `svc-t8a-${String(seq++).padStart(4, '0')}`,
              'x-hub-signature-256': signBody(raw),
            },
            body: raw,
          });
          return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
        };

        // 1. Merged PR matching paths is admitted with merge_commit_sha as baseRevision (NOT target branch HEAD)
        const mergeSha = '1'.repeat(40);
        const prOk = await postWebhook('pull_request', makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: mergeSha,
          changedFiles: 1,
        }));
        assert.equal(prOk.status, 202);
        const admittedItems = prOk.body['domains'] as Array<Record<string, unknown>>;
        assert.equal(admittedItems.length, 1);
        const item = controlPlane.queue.getItem(
          { installationId: 1001, repositoryId: 2002, repositoryFullName: REPO_FULL_NAME, taskpackId: 'runner-sync' },
          admittedItems[0]!['queueItemId'] as string,
        );
        assert.equal(item?.baseRevision, mergeSha);
        assert.equal(item?.kind, 'discover');

        // 2. Merged PR with non-matching changed files (README.md) is ignored (zero domains matched)
        const prPathMiss = await postWebhook('pull_request', makePullRequestPayload({
          prNumber: 43,
          changedFiles: 1,
        }));
        assert.equal(prPathMiss.status, 200);
        assert.equal(prPathMiss.body['kind'], 'ignored');

        // 3. Closed-unmerged PR is ignored; fork PR is refused 400; > 3000 files fails closed 400
        const prUnmerged = await postWebhook('pull_request', makePullRequestPayload({ merged: false }));
        assert.equal(prUnmerged.status, 200);
        assert.equal(prUnmerged.body['kind'], 'ignored');

        const prFork = await postWebhook('pull_request', makePullRequestPayload({
          headRepoFullName: 'attacker/pipeline-factory',
          headRepoFork: true,
        }));
        assert.equal(prFork.status, 400);

        const prHuge = await postWebhook('pull_request', makePullRequestPayload({ changedFiles: 3001 }));
        assert.equal(prHuge.status, 400);

        // 4. Tag push v2.0.0 admitted; deleted tag and branch push ignored
        const tagOk = await postWebhook('push', {
          ref: 'refs/tags/v2.0.0',
          deleted: false,
          after: fixture.headSha,
          installation: { id: 1001 },
          repository: { id: 2002, full_name: REPO_FULL_NAME },
        });
        assert.equal(tagOk.status, 202);

        const tagDel = await postWebhook('push', {
          ref: 'refs/tags/v2.0.0',
          deleted: true,
          installation: { id: 1001 },
          repository: { id: 2002, full_name: REPO_FULL_NAME },
        });
        assert.equal(tagDel.status, 200);
        assert.equal(tagDel.body['kind'], 'ignored');

        const branchPush = await postWebhook('push', {
          ref: 'refs/heads/main',
          deleted: false,
          installation: { id: 1001 },
          repository: { id: 2002, full_name: REPO_FULL_NAME },
        });
        assert.equal(branchPush.status, 200);
        assert.equal(branchPush.body['kind'], 'ignored');

        // 5. workflow_run: exact path matched; same display name with different path ignored; in_progress ignored; fork refused; pull_request event rejected by default
        const wrOk = await postWebhook('workflow_run', makeWorkflowRunPayload({ headSha: fixture.olderSha }));
        assert.equal(wrOk.status, 202);

        const wrSpoofName = await postWebhook('workflow_run', makeWorkflowRunPayload({
          workflowName: 'Pack',
          workflowPath: '.github/workflows/other.yml',
        }));
        assert.equal(wrSpoofName.status, 200);
        assert.equal(wrSpoofName.body['kind'], 'ignored');

        const wrInProg = await postWebhook('workflow_run', makeWorkflowRunPayload({ action: 'in_progress' }));
        assert.equal(wrInProg.status, 200);
        assert.equal(wrInProg.body['kind'], 'ignored');

        const wrFork = await postWebhook('workflow_run', makeWorkflowRunPayload({
          headRepoFullName: 'attacker/pipeline-factory',
          headRepoFork: true,
        }));
        assert.equal(wrFork.status, 400);

        const wrPrEvent = await postWebhook('workflow_run', makeWorkflowRunPayload({ event: 'pull_request' }));
        assert.equal(wrPrEvent.status, 200);
        assert.equal(wrPrEvent.body['kind'], 'ignored');
      } finally {
        await controlPlane.close();
      }
    } finally {
      await mockGitHub.close();
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('emits dedicated handoff-matrix separate from matrix and invokes workflow-dispatch with least-privilege App broker', async () => {
    const fixture = await createEventSuiteFixture({ handoffMode: 'both', includeSliceScript: true });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

    const mintedTokenRequests: Array<Record<string, unknown>> = [];
    const dispatchBodies: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
    let dispatchReturnStatus = 204;

    const mockGitHub = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/42/files`) {
        const page = Number(url.searchParams.get('page') ?? '1');
        if (page === 1) {
          res.setHeader('link', `<${mockGitHub.url}/repos/${REPO_FULL_NAME}/pulls/42/files?per_page=100&page=2>; rel="next"`);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify([{ filename: 'docker/vllm/Dockerfile' }]));
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'docker/sglang/Dockerfile' }]));
        return;
      }
      if (url.pathname === '/app/installations/1001/access_tokens' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          mintedTokenRequests.push(parsed);
          res.statusCode = 201;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            token: 'ghs_dispatch_only_secret_token_999',
            expires_at: new Date(Date.now() + 1_800_000).toISOString(),
          }));
        });
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/actions/workflows/pack.yml/dispatches` && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          dispatchBodies.push({ url: url.pathname, body: parsed });
          res.statusCode = dispatchReturnStatus;
          res.end(dispatchReturnStatus === 204 ? '' : JSON.stringify({ message: 'upstream error' }));
        });
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/installation`) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 1001 }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const githubOutputPath = join(fixture.holder, 'github-output.txt');
      // Pass a different GITHUB_SHA (olderSha) while PR merge_commit_sha is headSha:
      // action.ts MUST use pull_request.merge_commit_sha (headSha), NOT GITHUB_SHA (olderSha)!
      const result = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.olderSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.headSha,
          changedFiles: 2,
        }),
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-1',
        githubOutputPath,
        githubApiBaseUrl: mockGitHub.url,
        githubAppId: 12345,
        githubAppPrivateKey: privateKeyPem,
        githubAppInstallationId: 1001,
        repositoryId: 2002,
      });

      assert.equal(result.kind, 'eligible', JSON.stringify(result));
      if (result.kind !== 'eligible') return;

      // Uses merge_commit_sha (headSha), NOT GITHUB_SHA (olderSha)
      assert.equal(result.suite.baseRevision, fixture.headSha);
      assert.equal(result.matrix.include.length, 1);
      assert.equal(result.matrix.include[0]?.baseRevision, fixture.headSha);

      // Dedicated handoffMatrix has 2 slice rows (vllm/amd64, sglang/arm64), separate from suite matrix
      assert.ok(result.handoffMatrix !== undefined);
      assert.equal(result.handoffMatrix.include.length, 2);
      assert.equal(result.handoffMatrix.include[0]?.['backend'], 'vllm');
      assert.equal(result.handoffMatrix.include[0]?.['arch'], 'amd64');
      assert.equal(result.handoffMatrix.include[0]?.['profile'], 'release');
      assert.equal(result.handoffMatrix.include[0]?.['handoffId'], 'pack-matrix');
      assert.equal(result.handoffMatrix.include[0]?.['mergeCommitSha'], fixture.headSha);
      assert.ok(typeof result.handoffMatrix.include[0]?.['loopwright_chain'] === 'string');
      assert.equal(result.handoffMatrix.include[1]?.['backend'], 'sglang');
      assert.equal(result.handoffMatrix.include[1]?.['arch'], 'arm64');

      // Verify GITHUB_OUTPUT contains BOTH `matrix<<LOOPWRIGHT_EOF` and `handoff-matrix<<LOOPWRIGHT_EOF` separately
      const rawOutput = await readFile(githubOutputPath, 'utf8');
      const matrixMatch = /matrix<<LOOPWRIGHT_EOF\n([^\n]+)\nLOOPWRIGHT_EOF/.exec(rawOutput);
      const handoffMatch = /handoff-matrix<<LOOPWRIGHT_EOF\n([^\n]+)\nLOOPWRIGHT_EOF/.exec(rawOutput);
      assert.ok(matrixMatch !== null, 'expected matrix output');
      assert.ok(handoffMatch !== null, 'expected handoff-matrix output');
      const parsedMatrix = JSON.parse(matrixMatch[1]!) as { include: Array<Record<string, unknown>> };
      const parsedHandoff = JSON.parse(handoffMatch[1]!) as { include: Array<Record<string, unknown>> };
      assert.equal(parsedMatrix.include.length, 1);
      assert.equal(parsedMatrix.include[0]?.['domainId'], 'runner');
      assert.equal(parsedMatrix.include[0]?.['handoffId'], undefined);
      assert.equal(parsedHandoff.include.length, 2);
      assert.equal(parsedHandoff.include[0]?.['handoffId'], 'pack-matrix');

      // Verify workflow-dispatch used least-privilege dispatch_workflow App token (actions: write, metadata: read, NO contents: write)
      const dispatchMintReq = mintedTokenRequests.find(req => {
        const perms = req['permissions'] as Record<string, unknown> | undefined;
        return perms?.['actions'] === 'write';
      });
      assert.ok(dispatchMintReq !== undefined, 'expected least-privilege dispatch_workflow token mint');
      assert.deepEqual(dispatchMintReq['permissions'], { actions: 'write', metadata: 'read' });
      assert.equal(dispatchBodies.length, 2);
      assert.equal(dispatchBodies[0]?.body['ref'], 'main');
      assert.equal((dispatchBodies[0]?.body['inputs'] as Record<string, string>)['backend'], 'vllm');
      assert.equal((dispatchBodies[1]?.body['inputs'] as Record<string, string>)['backend'], 'sglang');

      // Verify handoffReceipts recorded cleanly and serialized without leaking token
      assert.ok(result.handoffReceipts !== undefined);
      assert.equal(result.handoffReceipts.length, 1);
      const receipt: WorkflowDispatchHandoffReceipt = result.handoffReceipts[0]!;
      assert.equal(receipt.status, 'dispatched');
      assert.equal(receipt.dispatchedCount, 2);
      assert.equal(receipt.mergeCommitSha, fixture.headSha);

      const scrubber = new SecretScrubber();
      scrubber.register('ghs_dispatch_only_secret_token_999');
      const serialized = serializeActionResultSummary(result, scrubber);
      assert.equal(serialized.includes('ghs_dispatch_only_secret_token_999'), false);
      const parsedSummary = JSON.parse(serialized) as Record<string, unknown>;
      assert.ok(Array.isArray(parsedSummary['handoffReceipts']));
      assert.ok(parsedSummary['handoffMatrix'] !== undefined);

      // Verify 500 on workflow_dispatch returns status: 'unknown' with zero silent retries
      dispatchBodies.length = 0;
      dispatchReturnStatus = 500;
      const unknownRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.headSha,
          changedFiles: 2,
        }),
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-unknown',
        githubApiBaseUrl: mockGitHub.url,
        githubToken: 'ghp_explicit_dispatch_token_123',
      });
      assert.equal(unknownRes.kind, 'eligible');
      if (unknownRes.kind === 'eligible') {
        assert.equal(unknownRes.handoffReceipts?.length, 1);
        assert.equal(unknownRes.handoffReceipts?.[0]?.status, 'unknown');
        assert.equal(dispatchBodies.length, 1, 'must NOT retry on HTTP 500');
      }
    } finally {
      await mockGitHub.close();
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('enforces workflow_run base-revision consistency rule (GITHUB_SHA default branch + distinct workflow_run.head_sha)', async () => {
    const fixture = await createEventSuiteFixture({ handoffMode: 'matrix-output' });
    try {
      // Checked-out HEAD is fixture.headSha (default branch GITHUB_SHA), while failed workflow_run.head_sha is fixture.olderSha!
      // MUST NOT fail TARGET_MISMATCH!
      const suiteRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'workflow_run',
        eventPayload: makeWorkflowRunPayload({
          headSha: fixture.olderSha,
          workflowPath: '.github/workflows/pack.yml',
          event: 'workflow_dispatch',
          conclusion: 'failure',
        }),
        runRoot: fixture.runRoot,
        runId: 'wr-base-rev-1',
      });
      assert.equal(suiteRes.kind, 'eligible');
      if (suiteRes.kind === 'eligible') {
        assert.equal(suiteRes.suite.baseRevision, fixture.headSha);
        assert.equal(suiteRes.matrix.include.length, 1);
        assert.equal(suiteRes.matrix.include[0]?.baseRevision, fixture.headSha);
        assert.equal(suiteRes.matrix.include[0]?.headSha, fixture.olderSha);
      }

      // Single-taskpack mode ALSO succeeds with GITHUB_SHA baseRevision and distinct failed workflow_run.head_sha
      const singleRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        taskpackPath: fixture.taskpackPath,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'workflow_run',
        eventPayload: makeWorkflowRunPayload({
          headSha: fixture.olderSha,
          workflowPath: '.github/workflows/pack.yml',
          event: 'push',
          conclusion: 'failure',
        }),
        runRoot: fixture.runRoot,
        runId: 'wr-single-base-rev',
        dryRun: true,
        force: true,
        env: { OPENAI_API_KEY: 'sk-test-fake' },
      });
      assert.equal(singleRes.kind, 'compiled', JSON.stringify(singleRes));

      // Same display name with different workflow path is refused in single-taskpack mode & deferred in suite mode
      const spoofSingle = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        taskpackPath: fixture.taskpackPath,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'workflow_run',
        eventPayload: makeWorkflowRunPayload({
          workflowName: 'Pack',
          workflowPath: '.github/workflows/fake-pack.yml',
          headSha: fixture.olderSha,
        }),
        runRoot: fixture.runRoot,
        runId: 'wr-spoof-path',
        dryRun: true,
        env: { OPENAI_API_KEY: 'sk-test-fake' },
      });
      assert.equal(spoofSingle.kind, 'refused');
      if (spoofSingle.kind === 'refused') assert.equal(spoofSingle.code, 'TASKPACK_TRIGGER_UNSUPPORTED');

      // Fork workflow_run is blocked with TASKPACK_SCOPE_VIOLATION
      const forkSingle = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        taskpackPath: fixture.taskpackPath,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'workflow_run',
        eventPayload: makeWorkflowRunPayload({
          headRepoFullName: 'evil/pipeline-factory',
          headRepoFork: true,
          headSha: fixture.olderSha,
        }),
        runRoot: fixture.runRoot,
        runId: 'wr-fork-blocked',
        dryRun: true,
        env: { OPENAI_API_KEY: 'sk-test-fake' },
      });
      assert.equal(forkSingle.kind, 'blocked');
      if (forkSingle.kind === 'blocked') assert.equal(forkSingle.reason, 'TASKPACK_SCOPE_VIOLATION');

      // Unrelated baseRevision (neither HEAD nor workflow_run.head_sha) still fails with TARGET_MISMATCH
      const mismatchRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: 'f'.repeat(40),
        mode: 'candidate',
        eventName: 'workflow_run',
        eventPayload: makeWorkflowRunPayload({ headSha: fixture.olderSha }),
        runRoot: fixture.runRoot,
        runId: 'wr-mismatch',
      });
      assert.equal(mismatchRes.kind, 'blocked');
      if (mismatchRes.kind === 'blocked') assert.equal(mismatchRes.reason, 'TARGET_MISMATCH');
    } finally {
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('wires allow-unisolated-web dual-key unlock in action.yml and action.ts, plus re-exports and digest auto-collection', async () => {
    // 1. Verify action.yml declares allow-unisolated-web input, handoff-matrix output, and updated event-name
    const repoRootPath = fileURLToPath(new URL('../../../..', import.meta.url));
    const actionYmlRaw = await readFile(join(repoRootPath, 'action.yml'), 'utf8');
    const actionYml = parseYamlDocument(actionYmlRaw) as Record<string, unknown>;
    const inputs = actionYml['inputs'] as Record<string, Record<string, unknown>>;
    const outputs = actionYml['outputs'] as Record<string, Record<string, unknown>>;
    assert.equal(inputs['allow-unisolated-web']?.['default'], 'false');
    assert.ok(String(inputs['event-name']?.['description'] ?? '').includes('pull_request'));
    assert.ok(String(inputs['event-name']?.['description'] ?? '').includes('push'));
    assert.ok(String(inputs['event-name']?.['description'] ?? '').includes('workflow_run'));
    assert.ok(outputs['handoff-matrix'] !== undefined);
    assert.ok(actionYmlRaw.includes('INPUT_ALLOW-UNISOLATED-WEB: ${{ inputs.allow-unisolated-web }}'));

    // 2. Verify re-exports
    assert.equal(typeof assertWebSandboxPosture, 'function');
    assert.equal(typeof isWebEnabled, 'function');
    assert.equal(typeof dispatchSuiteHandoffs, 'function');
    assert.equal(typeof buildSuiteHandoffMatrix, 'function');

    // 3. Verify collectTaskpackDigestTargets auto-collects spec.outputs.slices script
    const sliceManifest = validateTaskpackV2Manifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'slice-digest-check' },
      spec: {
        goal: { candidate: 'Sync.', noChange: 'No change.' },
        scope: { writable: ['docker/**'], protected: ['.loopwright/**'] },
        outputs: { slices: { kind: 'script', script: '.loopwright/scripts/extract-slices.mjs' } },
        verification: { localChecks: [{ id: 's', implementation: 'scope.v1' }], externalGates: [] },
      },
    });
    const digestTargets = collectTaskpackDigestTargets(sliceManifest, '.loopwright');
    assert.ok(
      digestTargets.some(t => t.kind === 'file' && t.path === '.loopwright/scripts/extract-slices.mjs'),
      'expected collectTaskpackDigestTargets to include spec.outputs.slices.script',
    );

    // 4. Verify allow-unisolated-web dual-key enforcement through runGitHubActionEntrypoint & runActionCli
    const base = await realpath(tmpdir());
    const holder = await mkdtemp(join(base, 'lw-t8a-web-unlock-'));
    const repoDir = join(holder, 'repo');
    const runRoot = join(holder, 'runs');
    await mkdir(join(repoDir, '.loopwright'), { recursive: true });
    await mkdir(join(repoDir, 'src'), { recursive: true });
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(repoDir, 'src', 'a.txt'), 'v1\n', 'utf8');

    try {
      const writeWebManifest = async (allowUnisolatedWeb: boolean): Promise<string> => {
        const doc = {
          apiVersion: 'loopwright.dev/v1alpha1',
          kind: 'Taskpack',
          metadata: { name: 'web-unlock-test' },
          spec: {
            goal: { candidate: 'Update a.txt.', noChange: 'Confirm no change.' },
            ...(allowUnisolatedWeb
              ? { execution: { mode: 'privileged', capabilities: { allowUnisolatedWeb: true } } }
              : {}),
            scope: { writable: ['src/**'], protected: [] },
            triggers: { schedule: false, workflowDispatch: true, releasePublished: false, commentCommands: [] },
            web: { fetch: { enabled: true, allowedDomains: ['docs.example.com'] } },
            verification: { localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }], externalGates: [] },
            publication: { mode: 'disabled' },
            models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
          },
        };
        await writeFile(join(repoDir, '.loopwright', 'taskpack.yaml'), serializePrettyYaml(doc), 'utf8');
        if (!execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) {
          return initGitRepo(repoDir);
        }
        execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', `allowUnisolatedWeb=${String(allowUnisolatedWeb)}`], { cwd: repoDir, stdio: 'ignore' });
        return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
      };

      initGitRepo(repoDir);
      const shaWithoutFlag = await writeWebManifest(false);

      const githubHostedEnv: NodeJS.ProcessEnv = {
        GITHUB_ACTIONS: 'true',
        RUNNER_ENVIRONMENT: 'github-hosted',
        OPENAI_API_KEY: 'sk-test-fake',
      };

      // Case A: Manifest omits allowUnisolatedWeb -> blocked SANDBOX_CAPABILITY_INSUFFICIENT even with host unlock
      const noManifestKey = await runGitHubActionEntrypoint({
        repositoryRoot: repoDir,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: shaWithoutFlag,
        mode: 'candidate',
        eventName: 'workflow_dispatch',
        runRoot,
        runId: 'web-no-manifest-key',
        allowPrivilegedExecution: true,
        allowUnisolatedWeb: true,
        dryRun: true,
        env: githubHostedEnv,
      });
      assert.equal(noManifestKey.kind, 'blocked');
      if (noManifestKey.kind === 'blocked') {
        assert.equal(noManifestKey.reason, 'SANDBOX_CAPABILITY_INSUFFICIENT');
      }

      // Case B: Manifest declares allowUnisolatedWeb: true WITHOUT operator allow-unisolated-web -> refused TASKPACK_HOST_BINDING_INVALID
      const shaWithFlag = await writeWebManifest(true);
      const noHostKey = await runGitHubActionEntrypoint({
        repositoryRoot: repoDir,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: shaWithFlag,
        mode: 'candidate',
        eventName: 'workflow_dispatch',
        runRoot,
        runId: 'web-no-host-key',
        allowPrivilegedExecution: true,
        allowUnisolatedWeb: false,
        dryRun: true,
        env: githubHostedEnv,
      });
      assert.equal(noHostKey.kind, 'refused');
      if (noHostKey.kind === 'refused') {
        assert.equal(noHostKey.code, 'TASKPACK_HOST_BINDING_INVALID');
      }

      // Case C: Dual-key BOTH manifest + INPUT_ALLOW-UNISOLATED-WEB='true' via runActionCli succeeds!
      const exitCode = await runActionCli({
        ...githubHostedEnv,
        GITHUB_WORKSPACE: repoDir,
        GITHUB_REPOSITORY: REPO_FULL_NAME,
        GITHUB_SHA: shaWithFlag,
        INPUT_EVENT_NAME: 'workflow_dispatch',
        'INPUT_EVENT-NAME': 'workflow_dispatch',
        'INPUT_RUN-ROOT': runRoot,
        'INPUT_RUN-ID': 'web-dual-key-cli',
        'INPUT_DRY-RUN': 'true',
        'INPUT_ALLOW-PRIVILEGED-EXECUTION': 'true',
        'INPUT_ALLOW-UNISOLATED-WEB': 'true',
      });
      assert.equal(exitCode, 0);
    } finally {
      await rm(holder, { recursive: true, force: true });
    }
  });

  it('P4, S2, & P9-github-app: suppresses workflow-dispatch in domain legs, deduplicates existing chainId runs, discovers installationId via App JWT, and uses repository default_branch fallback', async () => {
    const fixture = await createEventSuiteFixture({
      handoffMode: 'workflow-dispatch',
      omitHandoffRef: true,
      omitBaseBranchFilter: true,
    });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const expectedChainId = computeRepairChainId(REPO_FULL_NAME, fixture.headSha, '.github/workflows/pack.yml');
    let existingWorkflowRuns: Array<Record<string, unknown>> = [];
    let installLookupCount = 0;
    let runsQueryCount = 0;
    const mintedTokenRequests: Array<Record<string, unknown>> = [];
    const dispatchBodies: Array<Record<string, unknown>> = [];

    const mockGitHub = await startLocalServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === `/repos/${REPO_FULL_NAME}/installation` && req.method === 'GET') {
        installLookupCount += 1;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 2026 }));
        return;
      }
      if (url.pathname === '/app/installations/2026/access_tokens' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          mintedTokenRequests.push(parsed);
          res.statusCode = 201;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({
            token: `ghs_scoped_${mintedTokenRequests.length}_secret`,
            expires_at: new Date(Date.now() + 1_800_000).toISOString(),
          }));
        });
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/pulls/42/files` && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ filename: 'docker/vllm/Dockerfile' }]));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/actions/workflows/pack.yml/runs` && req.method === 'GET') {
        runsQueryCount += 1;
        assert.equal(url.searchParams.get('event'), 'workflow_dispatch');
        assert.equal(url.searchParams.get('per_page'), '30');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ workflow_runs: existingWorkflowRuns }));
        return;
      }
      if (url.pathname === `/repos/${REPO_FULL_NAME}/actions/workflows/pack.yml/dispatches` && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          dispatchBodies.push(parsed);
          res.statusCode = 204;
          res.end();
        });
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      // 1) Domain-leg execution (domain: 'runner') MUST NOT dispatch suite workflow-dispatch handoffs!
      const domainLegRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        domain: 'runner',
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.headSha,
          changedFiles: 1,
        }),
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-domain-leg',
        githubApiBaseUrl: mockGitHub.url,
        githubToken: 'ghp_domain_leg_token',
      });
      assert.equal(domainLegRes.kind, 'eligible', JSON.stringify(domainLegRes));
      if (domainLegRes.kind === 'eligible') {
        assert.equal(domainLegRes.handoffReceipts, undefined, 'domain leg must not dispatch suite handoffs');
      }
      assert.equal(dispatchBodies.length, 0);
      assert.equal(runsQueryCount, 0);

      // 2) Suite root with App credentials (WITHOUT githubAppInstallationId OR payload.installation!) + existing workflow_dispatch run -> deduplicated!
      existingWorkflowRuns = [{
        id: 77701,
        status: 'in_progress',
        display_title: `Pack [loopwright_chain:${expectedChainId}]`,
      }];
      const prPayloadWithoutInstallation = {
        action: 'closed',
        number: 42,
        repository: { full_name: REPO_FULL_NAME, default_branch: 'main' },
        pull_request: {
          number: 42,
          merged: true,
          merge_commit_sha: fixture.headSha,
          changed_files: 1,
          head: { ref: 'auto-sync/vllm', sha: fixture.olderSha, repo: { full_name: REPO_FULL_NAME, fork: false } },
          base: { ref: 'main', repo: { full_name: REPO_FULL_NAME, fork: false } },
        },
      };
      const dedupRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: prPayloadWithoutInstallation,
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-dedup',
        githubApiBaseUrl: mockGitHub.url,
        githubAppId: 12345,
        githubAppPrivateKey: privateKeyPem,
        repositoryId: 2002,
      });
      assert.equal(dedupRes.kind, 'eligible', JSON.stringify(dedupRes));
      if (dedupRes.kind === 'eligible') {
        assert.equal(dedupRes.handoffReceipts?.length, 1);
        assert.equal(dedupRes.handoffReceipts?.[0]?.status, 'deduplicated');
        assert.equal(dedupRes.handoffReceipts?.[0]?.dispatchedCount, 0);
        assert.match(dedupRes.handoffReceipts?.[0]?.reason ?? '', /#77701/);
      }
      assert.ok(installLookupCount >= 1, 'must discover installationId via App JWT GET /repos/.../installation');
      assert.equal(runsQueryCount, 1);
      assert.equal(dispatchBodies.length, 0, 'deduplicated chainId must not dispatch');
      assert.ok(
        mintedTokenRequests.some(req => (req['permissions'] as Record<string, unknown> | undefined)?.['actions'] === 'read'),
        'must mint least-privilege read_actions broker token for dedup check',
      );

      // 3) No existing run + payload.repository.default_branch='develop' (pull_request.base.ref omitted) -> dispatches on 'develop'!
      existingWorkflowRuns = [];
      const prPayloadWithoutBaseRef = {
        action: 'closed',
        number: 42,
        repository: { full_name: REPO_FULL_NAME, default_branch: 'develop' },
        pull_request: {
          number: 42,
          merged: true,
          merge_commit_sha: fixture.headSha,
          changed_files: 1,
          head: { ref: 'auto-sync/vllm', sha: fixture.olderSha, repo: { full_name: REPO_FULL_NAME, fork: false } },
          base: { repo: { full_name: REPO_FULL_NAME, fork: false } },
        },
      };
      const defaultBranchRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: prPayloadWithoutBaseRef,
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-default-branch',
        githubApiBaseUrl: mockGitHub.url,
        githubAppId: 12345,
        githubAppPrivateKey: privateKeyPem,
        repositoryId: 2002,
      });
      assert.equal(defaultBranchRes.kind, 'eligible', JSON.stringify(defaultBranchRes));
      assert.equal(dispatchBodies.length, 1);
      assert.equal(dispatchBodies[0]?.['ref'], 'develop');
    } finally {
      await mockGitHub.close();
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('P1: commits host-owned <controlRoot>/observed/<id>.json in candidate PR while keeping host checkout clean, and computes metadata.diff on Run 2 after merge', async () => {
    const rawHolder = await mkdtemp(join(tmpdir(), 'lw-p1-observed-'));
    const holder = await realpath(rawHolder);
    const bareRemote = join(holder, 'remote.git');
    const repoDir = join(holder, 'repo');
    const runRoot = join(holder, 'runs');
    await mkdir(bareRemote, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    await chmod(runRoot, 0o700);

    execFileSync('git', ['init', '--bare', '--initial-branch=main'], { cwd: bareRemote, stdio: 'ignore' });
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test Author'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: repoDir, stdio: 'ignore' });

    const llmPrompts: string[] = [];
    let llmTurn = 0;
    let proposalSummaryToWrite = 'Sync versions Run 1.';
    const sseReply = (turn: number): string => {
      if (turn === 1) {
        const args = JSON.stringify({
          path: 'pack/proposal.json',
          content: JSON.stringify({ schema_version: 1, summary: proposalSummaryToWrite }) + '\n',
        });
        return [
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4.1-mini', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write', arguments: args } }] }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'gpt-4.1-mini', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
      }
      const finalJson = JSON.stringify({ version: 1, status: 'completed', checks: [], reason: null });
      return [
        `data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', model: 'gpt-4.1-mini', choices: [{ index: 0, delta: { role: 'assistant', content: finalJson }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', model: 'gpt-4.1-mini', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
    };

    const mockLlm = await startLocalServer(async (req, res) => {
      llmTurn += 1;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      llmPrompts.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseReply(llmTurn));
    });

    try {
      await mkdir(join(repoDir, '.loopwright'), { recursive: true });
      await mkdir(join(repoDir, 'pack'), { recursive: true });
      await writeFile(
        join(repoDir, 'pack', 'proposal.json'),
        JSON.stringify({ schema_version: 1, summary: 'Baseline.' }) + '\n',
        'utf8',
      );
      const manifestDoc = {
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'observed-e2e' },
        spec: {
          goal: {
            candidate: 'Update pack/proposal.json when upstream versions.txt changes.',
            noChange: 'No upstream changes.',
          },
          scope: {
            writable: ['pack/**'],
            protected: [],
          },
          proposal: {
            path: 'pack/proposal.json',
            requiredFields: ['schema_version', 'summary'],
            schemaVersion: 1,
          },
          execution: {
            mode: 'privileged',
            capabilities: { allowUnisolatedWeb: true },
          },
          upstreams: [
            {
              id: 'versions-file',
              kind: 'git-file',
              source: 'upstream/catalog',
              filePath: 'versions.txt',
              extract: { mode: 'raw' },
              watchedPaths: ['pack'],
            },
          ],
          models: [
            {
              provider: 'openai',
              id: 'gpt-4.1-mini',
              api: 'openai-completions',
              baseUrl: `${mockLlm.url}/v1`,
              apiKeyEnv: 'OPENAI_API_KEY',
            },
          ],
          verification: {
            localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }],
            externalGates: [],
          },
          publication: {
            mode: 'pull_request',
            targetBranch: 'main',
            headBranchPrefix: 'auto-sync/',
            titleTemplate: 'chore(sync): update versions',
          },
          memory: {
            directory: '.loopwright/memory/observed-e2e',
            apply: 'disabled',
            onNoModelBudget: 'deterministic-observations-only',
          },
          triggers: {
            schedule: false,
            workflowDispatch: true,
            releasePublished: false,
            commentCommands: ['status'],
          },
        },
      };
      await writeFile(join(repoDir, '.loopwright', 'taskpack.yaml'), serializePrettyYaml(manifestDoc), 'utf8');
      execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init observed e2e'], { cwd: repoDir, stdio: 'ignore' });
      const headSha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
      execFileSync('git', ['push', 'origin', 'main'], { cwd: repoDir, stdio: 'ignore' });

      let upstreamFileText = 'v1.0.0\nv2.0.0\n';
      let upstreamBlobSha = 'a'.repeat(40);
      let upstreamCommitSha = 'b'.repeat(40);
      const createdPrBranches: string[] = [];

      const mockApi = await startLocalServer(async (req, res) => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET' && parsed.pathname === `/repos/${REPO_FULL_NAME}`) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 42, full_name: REPO_FULL_NAME, default_branch: 'main' }));
          return;
        }
        if (req.method === 'GET' && parsed.pathname === '/user') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 41898282, login: 'github-actions[bot]' }));
          return;
        }
        if (req.method === 'GET' && parsed.pathname === '/repos/upstream/catalog/contents/versions.txt') {
          const buf = Buffer.from(upstreamFileText, 'utf8');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            type: 'file',
            size: buf.byteLength,
            sha: upstreamBlobSha,
            encoding: 'base64',
            content: buf.toString('base64'),
          }));
          return;
        }
        if (req.method === 'GET' && parsed.pathname === '/repos/upstream/catalog/commits') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([{ sha: upstreamCommitSha }]));
          return;
        }
        if (req.method === 'GET' && parsed.pathname === `/repos/${REPO_FULL_NAME}/pulls`) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([]));
          return;
        }
        if (req.method === 'POST' && parsed.pathname === `/repos/${REPO_FULL_NAME}/pulls`) {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          const head = String(body['head'] ?? '');
          createdPrBranches.push(head);
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            number: createdPrBranches.length,
            html_url: `https://github.com/${REPO_FULL_NAME}/pull/${createdPrBranches.length}`,
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        // Run 1: initial discovery + candidate PR commits host-authored .loopwright/observed/versions-file.json
        const run1Res = await runGitHubActionEntrypoint({
          repositoryRoot: repoDir,
          taskpackPath: '.loopwright/taskpack.yaml',
          repositoryFullName: REPO_FULL_NAME,
          baseRevision: headSha1,
          mode: 'candidate',
          turnkey: true,
          eventName: 'workflow_dispatch',
          runRoot,
          runId: 'p1-obs-run-1',
          allowManifestCustomBaseUrl: true,
          allowPrivilegedExecution: true,
          allowUnisolatedWeb: true,
          githubApiBaseUrl: mockApi.url,
          githubToken: 'ghs_p1_token',
          gitRemoteUrl: bareRemote,
          probeFetch: async (url, init) => await fetch(url, init),
          openHostSessionAdapter: createFastTurnkeyAdapter(),
          env: { ...process.env, OPENAI_API_KEY: 'sk-p1-test-key' },
        });
        assert.equal(run1Res.kind, 'compiled', JSON.stringify(run1Res));
        if (run1Res.kind !== 'compiled') return;
        assert.equal(run1Res.delegateOutcome?.ok, true, JSON.stringify(run1Res.delegateOutcome));
        assert.equal(createdPrBranches.length, 1);

        // Host checkout MUST remain completely clean (no dirty .loopwright/observed/* written in repoDir!)
        const dirtyAfterRun1 = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
        assert.equal(dirtyAfterRun1, '', 'host checkout must remain clean during discovery and publication');

        // Inspect Run 1 PR branch commit for host-authored .loopwright/observed/versions-file.json
        const run1Branch = createdPrBranches[0]!;
        execFileSync('git', ['fetch', 'origin', run1Branch], { cwd: repoDir, stdio: 'ignore' });
        const run1SnapRaw = execFileSync(
          'git',
          ['show', `FETCH_HEAD:.loopwright/observed/versions-file.json`],
          { cwd: repoDir, encoding: 'utf8' },
        );
        const run1Snap = JSON.parse(run1SnapRaw) as { version: number; upstreamId: string; kind: string; tokens: string[] };
        assert.equal(run1Snap.version, 1);
        assert.equal(run1Snap.upstreamId, 'versions-file');
        assert.equal(run1Snap.kind, 'git-file');
        assert.deepEqual(run1Snap.tokens, ['v1.0.0', 'v2.0.0']);

        // Merge Run 1 PR into main and delete the merged PR head branch on origin (matching GitHub PR merge behavior)
        execFileSync('git', ['merge', '--ff-only', 'FETCH_HEAD'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['push', 'origin', 'main'], { cwd: repoDir, stdio: 'ignore' });
        execFileSync('git', ['push', 'origin', '--delete', run1Branch], { cwd: repoDir, stdio: 'ignore' });
        const headSha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

        // Run 2: upstream file changes (v2.0.0 -> v3.0.0) -> discovery reads merged snapshot & computes metadata.diff!
        upstreamFileText = 'v1.0.0\nv3.0.0\n';
        upstreamBlobSha = 'c'.repeat(40);
        upstreamCommitSha = 'd'.repeat(40);
        llmTurn = 0;
        llmPrompts.length = 0;
        proposalSummaryToWrite = 'Sync versions Run 2.';
        const run2Res = await runGitHubActionEntrypoint({
          repositoryRoot: repoDir,
          taskpackPath: '.loopwright/taskpack.yaml',
          repositoryFullName: REPO_FULL_NAME,
          baseRevision: headSha2,
          mode: 'candidate',
          turnkey: true,
          eventName: 'workflow_dispatch',
          runRoot,
          runId: 'p1-obs-run-2',
          allowManifestCustomBaseUrl: true,
          allowPrivilegedExecution: true,
          allowUnisolatedWeb: true,
          githubApiBaseUrl: mockApi.url,
          githubToken: 'ghs_p1_token',
          gitRemoteUrl: bareRemote,
          probeFetch: async (url, init) => await fetch(url, init),
          openHostSessionAdapter: createFastTurnkeyAdapter(),
          env: { ...process.env, OPENAI_API_KEY: 'sk-p1-test-key' },
        });
        assert.equal(run2Res.kind, 'compiled', JSON.stringify(run2Res));
        if (run2Res.kind !== 'compiled') return;
        assert.equal(run2Res.delegateOutcome?.ok, true, JSON.stringify(run2Res.delegateOutcome));
        assert.equal(createdPrBranches.length, 2);

        // Verify metadata.diff was computed and staged into intake updates, compiled prompt, and LLM author prompt!
        assert.equal(run2Res.intake.kind, 'discover');
        const updatedRecord = run2Res.intake.kind === 'discover' && run2Res.intake.disposition === 'ready'
          ? run2Res.intake.updates.find(u => u.upstreamId === 'versions-file')
          : undefined;
        const rawMeta = updatedRecord !== undefined && 'metadata' in updatedRecord
          ? (updatedRecord as { readonly metadata?: Readonly<Record<string, unknown>> }).metadata
          : undefined;
        const capturedReportDiff = rawMeta?.['diff'];
        assert.ok(capturedReportDiff !== undefined && typeof capturedReportDiff === 'object');
        const diffObj = capturedReportDiff as { added: string[]; removed: string[] };
        assert.deepEqual(diffObj.added, ['v3.0.0']);
        assert.deepEqual(diffObj.removed, ['v2.0.0']);
        const registryPromptText = run2Res.taskpack.registryBytes.toString('utf8');
        assert.match(registryPromptText, /"diff":/);
        assert.match(registryPromptText, /"v2\.0\.0"/);
        assert.match(registryPromptText, /"v3\.0\.0"/);
        assert.ok(llmPrompts.length >= 1);
        assert.match(llmPrompts[0] ?? '', /v2\.0\.0/);
        assert.match(llmPrompts[0] ?? '', /v3\.0\.0/);

        // Verify Run 2 PR commit carries the updated host-authored snapshot & host checkout stayed clean
        const dirtyAfterRun2 = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
        assert.equal(dirtyAfterRun2, '');
        const run2Branch = createdPrBranches[1]!;
        execFileSync('git', ['fetch', 'origin', run2Branch], { cwd: repoDir, stdio: 'ignore' });
        const run2SnapRaw = execFileSync(
          'git',
          ['show', `FETCH_HEAD:.loopwright/observed/versions-file.json`],
          { cwd: repoDir, encoding: 'utf8' },
        );
        const run2Snap = JSON.parse(run2SnapRaw) as { tokens: string[] };
        assert.deepEqual(run2Snap.tokens, ['v1.0.0', 'v3.0.0']);
      } finally {
        await mockApi.close();
      }
    } finally {
      await mockLlm.close();
      await makeTreeWritableForCleanup(holder).catch(() => undefined);
      await rm(holder, { recursive: true, force: true });
    }
  });

  it('#13 + #14: buildSuiteHandoffMatrix enforces key-name, key-count, value-length, and reserved metadata key collision checks', () => {
    const basePlan = (overrides: Partial<SuiteHandoffPlan> = {}): SuiteHandoffPlan => ({
      handoffId: 'pack-matrix',
      on: 'pull_request.merged',
      domainId: 'runner',
      taskpackPath: '.loopwright/taskpack.yaml',
      mode: 'matrix-output',
      workflow: '.github/workflows/pack.yml',
      ref: 'main',
      mergeCommitSha: 'a'.repeat(40),
      chainId: '0123456789abcdef',
      chainInputName: 'loopwright_chain',
      slices: [{ backend: 'vllm' }],
      ...overrides,
    });

    // Valid null-prototype staticInputs and slice succeed
    const nullStatic = Object.assign(Object.create(null) as Record<string, string>, { profile: 'release' });
    const nullSlice = Object.assign(Object.create(null) as Record<string, string>, { backend: 'vllm' });
    const okMatrix = buildSuiteHandoffMatrix([basePlan({ staticInputs: nullStatic, slices: [nullSlice] })]);
    assert.equal(okMatrix.include.length, 1);
    assert.equal(okMatrix.include[0]?.['profile'], 'release');
    assert.equal(okMatrix.include[0]?.['backend'], 'vllm');
    assert.equal(okMatrix.include[0]?.['loopwright_chain'], '0123456789abcdef');

    // #14: chainInputName colliding with any reserved metadata key fails closed
    for (const reservedKey of ['handoffId', 'domainId', 'taskpackPath', 'workflow', 'ref', 'mergeCommitSha', 'chainId']) {
      assert.throws(
        () => buildSuiteHandoffMatrix([basePlan({ chainInputName: reservedKey })]),
        (err: unknown) => err instanceof GitHubAppError
          && err.code === 'ACTION_INPUT_INVALID'
          && /reserved matrix metadata key/.test(err.message),
      );
    }

    // #13: invalid key name in staticInputs or slice fails closed
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ staticInputs: { 'bad key!': 'v' } })]),
      (err: unknown) => err instanceof GitHubAppError && err.code === 'ACTION_INPUT_INVALID',
    );
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ slices: [{ '1invalid': 'v' }] })]),
      (err: unknown) => err instanceof GitHubAppError && err.code === 'ACTION_INPUT_INVALID',
    );

    // #13: value exceeding 256 characters or containing NUL fails closed
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ staticInputs: { note: 'x'.repeat(257) } })]),
      (err: unknown) => err instanceof GitHubAppError && err.code === 'ACTION_INPUT_INVALID',
    );
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ slices: [{ backend: 'vllm\0evil' }] })]),
      (err: unknown) => err instanceof GitHubAppError && err.code === 'ACTION_INPUT_INVALID',
    );

    // #13: slice or staticInputs overriding chainInputName fails closed
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ slices: [{ loopwright_chain: 'spoofed' }] })]),
      (err: unknown) => err instanceof GitHubAppError && err.code === 'ACTION_INPUT_INVALID',
    );

    // #13: total row keys exceeding 64 (MAX_WORKFLOW_DISPATCH_INPUT_KEYS) fails closed
    const tooManyInputs: Record<string, string> = {};
    for (let i = 0; i < 60; i += 1) {
      tooManyInputs[`k_${i}`] = 'v';
    }
    assert.throws(
      () => buildSuiteHandoffMatrix([basePlan({ staticInputs: tooManyInputs })]),
      (err: unknown) => err instanceof GitHubAppError
        && err.code === 'ACTION_INPUT_INVALID'
        && /exceeding maximum of 64/.test(err.message),
    );
  });

  it('#15 + #18: handoff dedup uses strict extractDisplayTitleChainId (rejecting SHA substring/ambiguous titles) and runActionCli exits 0 on deduplicated receipts', async () => {
    const fixture = await createEventSuiteFixture({ handoffMode: 'workflow-dispatch' });
    const expectedChainId = computeRepairChainId(REPO_FULL_NAME, fixture.headSha, '.github/workflows/pack.yml');
    let existingWorkflowRuns: Array<{ readonly id: number; readonly status: string; readonly display_title: string }> = [];
    const dispatchBodies: Array<Record<string, unknown>> = [];

    const mockGitHub = await startLocalServer(async (req, res) => {
      const urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && urlPath === `/repos/${REPO_FULL_NAME}/pulls/42/files`) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([
          { filename: 'docker/vllm/Dockerfile' },
          { filename: 'docker/sglang/Dockerfile' },
        ]));
        return;
      }
      if (req.method === 'GET' && urlPath === `/repos/${REPO_FULL_NAME}/actions/workflows/pack.yml/runs`) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ workflow_runs: existingWorkflowRuns }));
        return;
      }
      if (req.method === 'POST' && urlPath === `/repos/${REPO_FULL_NAME}/actions/workflows/pack.yml/dispatches`) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        dispatchBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      // #15a: 40-char commit SHA containing expectedChainId as a substring MUST NOT deduplicate!
      existingWorkflowRuns = [
        { id: 88001, status: 'completed', display_title: `Deploy commit ${'0'.repeat(10)}${expectedChainId}${'0'.repeat(14)}` },
        // #15b: ambiguous title carrying two distinct 16-hex IDs MUST NOT deduplicate!
        { id: 88002, status: 'in_progress', display_title: `Run ${expectedChainId} and ${'f'.repeat(16)}` },
      ];
      const noFalseDedup = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.headSha,
          changedFiles: 2,
        }),
        runRoot: fixture.runRoot,
        runId: 'pr-handoff-no-false-dedup',
        githubApiBaseUrl: mockGitHub.url,
        githubToken: 'ghp_dedup_strict_token',
      });
      assert.equal(noFalseDedup.kind, 'eligible', JSON.stringify(noFalseDedup));
      if (noFalseDedup.kind === 'eligible') {
        assert.equal(noFalseDedup.handoffReceipts?.[0]?.status, 'dispatched');
      }
      assert.equal(dispatchBodies.length, 2, 'substring/ambiguous display_title must not suppress dispatch');

      // #18: runActionCli MUST exit 0 when handoff receipt status is 'deduplicated'!
      dispatchBodies.length = 0;
      existingWorkflowRuns = [
        { id: 88003, status: 'in_progress', display_title: `Pack [loopwright_chain:${expectedChainId}]` },
      ];
      const eventPath = join(fixture.holder, 'pr-dedup-event.json');
      const outputPath = join(fixture.holder, 'pr-dedup-output.txt');
      await writeFile(
        eventPath,
        JSON.stringify(makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.headSha,
          changedFiles: 2,
        })),
        'utf8',
      );
      const exitCode = await runActionCli({
        GITHUB_WORKSPACE: fixture.repoRoot,
        GITHUB_REPOSITORY: REPO_FULL_NAME,
        GITHUB_SHA: fixture.headSha,
        GITHUB_OUTPUT: outputPath,
        GITHUB_API_URL: mockGitHub.url,
        'INPUT_SUITE-PATH': fixture.suitePath,
        'INPUT_RESOLVE-SUITE-ONLY': 'true',
        'INPUT_EVENT-NAME': 'pull_request',
        'INPUT_EVENT-PATH': eventPath,
        'INPUT_RUN-ROOT': fixture.runRoot,
        'INPUT_RUN-ID': 'cli-handoff-dedup-exit-0',
        'INPUT_GITHUB-TOKEN': 'ghp_dedup_strict_token',
      });
      assert.equal(exitCode, 0, 'deduplicated workflow_dispatch handoff must exit 0');
      assert.equal(dispatchBodies.length, 0);
    } finally {
      await mockGitHub.close();
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('#17 + Sum-9: fails closed with TARGET_MISMATCH when pull_request checkout HEAD !== merge_commit_sha, and clears handoff-matrix on non-PR blocked runs', async () => {
    const fixture = await createEventSuiteFixture({ handoffMode: 'matrix-output' });
    try {
      // #17: HEAD === rawInputBaseRevision (fixture.headSha) !== pull_request.merge_commit_sha (fixture.olderSha) -> TARGET_MISMATCH!
      const prOutPath = join(fixture.holder, 'pr-mismatch-output.txt');
      const mismatchRes = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.headSha,
        mode: 'candidate',
        eventName: 'pull_request',
        eventPayload: makePullRequestPayload({
          prNumber: 42,
          mergeCommitSha: fixture.olderSha,
          changedFiles: 1,
        }),
        runRoot: fixture.runRoot,
        runId: 'pr-head-mismatch',
        githubOutputPath: prOutPath,
      });
      assert.equal(mismatchRes.kind, 'blocked', JSON.stringify(mismatchRes));
      if (mismatchRes.kind === 'blocked') {
        assert.equal(mismatchRes.reason, 'TARGET_MISMATCH');
      }
      const prOutText = await readFile(prOutPath, 'utf8');
      assert.match(prOutText, /matrix<<LOOPWRIGHT_EOF\n\{"include":\[\]\}\nLOOPWRIGHT_EOF/);
      assert.match(prOutText, /handoff-matrix<<LOOPWRIGHT_EOF\n\{"include":\[\]\}\nLOOPWRIGHT_EOF/);

      // Sum-9: Non-pull_request blocked run (workflow_dispatch with stale baseRevision) MUST also emit empty handoff-matrix!
      const wdOutPath = join(fixture.holder, 'wd-blocked-output.txt');
      const wdBlocked = await runGitHubActionEntrypoint({
        repositoryRoot: fixture.repoRoot,
        suitePath: fixture.suitePath,
        resolveSuiteOnly: true,
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: fixture.olderSha,
        mode: 'candidate',
        eventName: 'workflow_dispatch',
        runRoot: fixture.runRoot,
        runId: 'wd-stale-blocked',
        githubOutputPath: wdOutPath,
      });
      assert.equal(wdBlocked.kind, 'blocked', JSON.stringify(wdBlocked));
      if (wdBlocked.kind === 'blocked') {
        assert.equal(wdBlocked.reason, 'TARGET_MISMATCH');
      }
      const wdOutText = await readFile(wdOutPath, 'utf8');
      assert.match(wdOutText, /matrix<<LOOPWRIGHT_EOF\n\{"include":\[\]\}\nLOOPWRIGHT_EOF/);
      assert.match(wdOutText, /handoff-matrix<<LOOPWRIGHT_EOF\n\{"include":\[\]\}\nLOOPWRIGHT_EOF/);
    } finally {
      await rm(fixture.holder, { recursive: true, force: true });
    }
  });

  it('#16: mixed observed and non-observed lockstep upstreamGroups preserves prior observed snapshot hash baseline when held back', async () => {
    const holder = await realpath(await mkdtemp(join(tmpdir(), 'lw-mixed-group-')));
    const repoDir = join(holder, 'repo');
    const runRoot = join(holder, 'runs');
    await mkdir(join(repoDir, '.loopwright'), { recursive: true });
    await mkdir(join(repoDir, '.auto-sync'), { recursive: true });
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    await chmod(runRoot, 0o700);

    const priorHash = `sha256:${'1'.repeat(64)}` as const;
    await writeObservedUpstreamSnapshot(repoDir, '.loopwright', {
      version: 1,
      upstreamId: 'obs-file',
      kind: 'git-file',
      canonicalSha256: priorHash,
      tokens: ['v1.0.0'],
    });
    await writeFile(
      join(repoDir, '.auto-sync', 'proposal.json'),
      `${JSON.stringify({ schema_version: 1, versions: { 'rel-pkg': 'v1.0.0' } }, null, 2)}\n`,
      'utf8',
    );

    const manifest = validateTaskpackV2Manifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'mixed-group-pack' },
      spec: {
        goal: {
          candidate: 'Sync mixed lockstep upstreams.',
          noChange: 'No upstream changes.',
        },
        scope: {
          writable: ['.auto-sync/**'],
          protected: [],
        },
        proposal: {
          path: '.auto-sync/proposal.json',
          requiredFields: ['schema_version', 'summary'],
          schemaVersion: 1,
        },
        triggers: {
          schedule: false,
          workflowDispatch: true,
          releasePublished: false,
          commentCommands: ['status'],
        },
        upstreams: [
          {
            id: 'rel-pkg',
            kind: 'github-release',
            source: 'acme/upstream',
            watchedPaths: ['.auto-sync'],
          },
          {
            id: 'obs-file',
            kind: 'git-file',
            source: 'acme/upstream',
            filePath: 'versions.txt',
            extract: { mode: 'raw' },
            watchedPaths: ['.auto-sync'],
          },
        ],
        upstreamGroups: [
          { id: 'sync-lockstep', policy: 'lockstep', members: ['rel-pkg', 'obs-file'] },
        ],
        verification: {
          localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }],
          externalGates: [],
        },
        publication: { mode: 'disabled' },
        models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
      },
    });
    await writeFile(join(repoDir, '.loopwright', 'taskpack.yaml'), serializePrettyYaml(manifest), 'utf8');

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const mockApi = await startLocalServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'GET' && path === `/repos/${REPO_FULL_NAME}`) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 42, full_name: REPO_FULL_NAME }));
        return;
      }
      if (req.method === 'GET' && path === '/repos/acme/upstream/releases/latest') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ tag_name: 'v2.0.0', draft: false, prerelease: false }));
        return;
      }
      if (req.method === 'GET' && path === '/repos/acme/upstream/releases') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ tag_name: 'v2.0.0', draft: false, prerelease: false }]));
        return;
      }
      if (req.method === 'GET' && path === '/repos/acme/upstream/commits') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([{ sha: 'd'.repeat(40) }]));
        return;
      }
      if (req.method === 'GET' && path === '/repos/acme/upstream/contents/versions.txt') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from('v2.0.0\n', 'utf8').toString('base64'),
          sha: 'b'.repeat(40),
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const res = await runGitHubActionEntrypoint({
        repositoryRoot: repoDir,
        taskpackPath: '.loopwright/taskpack.yaml',
        repositoryFullName: REPO_FULL_NAME,
        baseRevision: headSha,
        mode: 'candidate',
        turnkey: true,
        force: true,
        eventName: 'workflow_dispatch',
        runRoot,
        runId: 'mixed-group-baselines',
        githubApiBaseUrl: mockApi.url,
        githubToken: 'ghs_mixed_group_tok',
        probeFetch: async (url, init) => await fetch(url, init),
        delegate: async () => ({ ok: true, detail: 'inspected' }),
        env: { ...process.env, OPENAI_API_KEY: 'sk-mixed-group-test' },
      });
      // Lockstep group holds back because rel-pkg='v2.0.0' !== obs-file='<sha256:...>'
      assert.equal(res.kind, 'compiled', JSON.stringify(res));
      if (res.kind !== 'compiled') return;
      const registryText = res.taskpack.registryBytes.toString('utf8');
      assert.ok(registryText.includes('"upstreamId": "obs-file"'), 'expected obs-file in compiled registry');
      assert.ok(registryText.includes('"status": "held_back"'), 'expected lockstep group held_back status');
      assert.ok(registryText.includes(`"currentVersion": "${priorHash}"`), 'observed member must preserve prior snapshot hash baseline');
      assert.ok(registryText.includes(`"version": "${priorHash}"`), 'observed member must preserve prior snapshot hash version');
      assert.ok(registryText.includes('"currentVersion": "v1.0.0"'), 'non-observed member must preserve repository baseline');
    } finally {
      await mockApi.close();
      await makeTreeWritableForCleanup(holder).catch(() => undefined);
      await rm(holder, { recursive: true, force: true });
    }
  });

  it('#21: single-manifest control plane fails closed before payload validation when tenant attribution is absent or repository mismatches', async () => {
    const manifest = validateTaskpackV2Manifest({
      apiVersion: 'loopwright.dev/v1alpha1',
      kind: 'Taskpack',
      metadata: { name: 'single-webhook-pack' },
      spec: {
        goal: {
          candidate: 'Handle pull_request and workflow_run triggers.',
          noChange: 'No changes.',
        },
        scope: {
          writable: ['docker/**'],
          protected: [],
        },
        proposal: {
          path: 'docker/proposal.json',
          requiredFields: ['schema_version', 'summary'],
          schemaVersion: 1,
        },
        triggers: {
          schedule: false,
          workflowDispatch: true,
          releasePublished: false,
          commentCommands: ['status'],
          events: [
            {
              on: 'pull_request.merged',
              where: { baseBranches: ['main'], paths: ['docker/**'] },
            },
            {
              on: 'workflow_run.completed',
              where: { workflowPaths: ['.github/workflows/pack.yml'], conclusions: ['failure'] },
            },
          ],
        },
        verification: {
          localChecks: [{ id: 'scope-ok', implementation: 'scope.v1' }],
          externalGates: [],
        },
        publication: { mode: 'disabled' },
        models: [{ provider: 'openai', id: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }],
      },
    });
    let fetchCalls = 0;

    // Direct validator checks: authenticated expectedRepository rejects attacker-supplied repository.full_name
    const prAttackerPayload = {
      ...makePullRequestPayload({ headRepoFullName: 'attacker/evil' }),
      repository: { id: 999, full_name: 'attacker/evil' },
    };
    const prMismatch = validatePullRequestMergedPayload(prAttackerPayload, REPO_FULL_NAME);
    assert.equal(prMismatch.ok, false);
    if (!prMismatch.ok) assert.equal(prMismatch.kind, 'repository_mismatch');

    const wrAttackerPayload = {
      ...makeWorkflowRunPayload({ headRepoFullName: 'attacker/evil' }),
      repository: { id: 999, full_name: 'attacker/evil' },
    };
    const wrMismatch = validateWorkflowRunCompletedPayload(wrAttackerPayload, REPO_FULL_NAME);
    assert.equal(wrMismatch.ok, false);
    if (!wrMismatch.ok) assert.equal(wrMismatch.kind, 'repository_mismatch');

    const controlPlane = await startGitHubAppControlPlane({
      port: 0,
      webhookSecret: WEBHOOK_SECRET,
      manifest,
      apiBaseUrl: 'http://127.0.0.1:9',
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('[]', { status: 200 });
      },
    });

    try {
      let seq = 0;
      const postRaw = async (event: string, payload: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
        seq += 1;
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const response = await fetch(`${controlPlane.url}/webhooks/github`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': event,
            'x-github-delivery': `deliv-21-${seq}`,
            'x-hub-signature-256': signBody(raw),
          },
          body: raw,
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
      };

      // Missing installation attribution on pull_request and workflow_run -> never calls API or admits
      const prNoInstall = makePullRequestPayload();
      delete prNoInstall['installation'];
      const r1 = await postRaw('pull_request', prNoInstall);
      assert.equal(r1.status, 200);
      assert.equal(r1.body['kind'], 'ignored');

      const wrNoInstall = makeWorkflowRunPayload();
      delete wrNoInstall['installation'];
      const r2 = await postRaw('workflow_run', wrNoInstall);
      assert.equal(r2.status, 200);
      assert.equal(r2.body['kind'], 'ignored');

      // Missing repository attribution -> never calls API or admits
      const prNoRepo = makePullRequestPayload();
      delete prNoRepo['repository'];
      const r3 = await postRaw('pull_request', prNoRepo);
      assert.equal(r3.status, 200);
      assert.equal(r3.body['kind'], 'ignored');

      // Spoofed head repository -> refused before API lookup or queue admission
      const r4 = await postRaw('pull_request', makePullRequestPayload({ headRepoFullName: 'attacker/evil', headRepoFork: true }));
      assert.equal(r4.status, 200);
      assert.equal(r4.body['kind'], 'ignored');

      assert.equal(fetchCalls, 0, 'unattributed or mismatched webhooks must not trigger GitHub API fetches');
    } finally {
      await controlPlane.close();
    }
  });

  it('surfaces scrubbed TaskpackError code, path, and message when manifest validation fails', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'lw-manifest-diag-'));
    try {
      const repoDir = join(tmp, 'repo');
      const runRoot = join(tmp, 'runs');
      await mkdir(join(repoDir, '.loopwright'), { recursive: true });
      await writeFile(
        join(repoDir, '.loopwright/taskpack.yaml'),
        [
          'apiVersion: loopwright.dev/v1alpha1',
          'kind: Taskpack',
          'metadata:',
          '  name: bad-manifest',
          'spec:',
          '  goal:',
          '    candidate: update',
          '    noChange: none',
          '  scope:',
          '    writable: [README.md]',
          '    protected: []',
          '  upstreams:',
          '    - id: u1',
          '      kind: git-commit',
          '      source: octocat/repo',
          '      branch: main',
          '      watchedPaths: []',
          '  verification:',
          '    localChecks: []',
          '    externalGates: []',
          '  publication:',
          '    mode: disabled',
          '  memory:',
          '    directory: .loopwright/memory',
          '    apply: disabled',
          '    onNoModelBudget: skip',
          '  triggers:',
          '    schedule: false',
          '    workflowDispatch: true',
          '    releasePublished: false',
          '    commentCommands: []',
          '    commentPrefixes: []',
        ].join('\n'),
        'utf8',
      );
      const res = await runGitHubActionEntrypoint({
        repositoryRoot: repoDir,
        repositoryFullName: 'octocat/repo',
        taskpackPath: '.loopwright/taskpack.yaml',
        eventName: 'workflow_dispatch',
        mode: 'auto',
        baseRevision: '0'.repeat(40),
        dryRun: true,
        runRoot,
        runId: 'manifest-diag-1',
        env: {},
      });
      assert.equal(res.kind, 'blocked');
      assert.equal(res.reason, 'target repository manifest failed validation');
      assert.match(res.detail ?? '', /TASKPACK_MANIFEST_INVALID \(\/spec\/upstreams\/0\): unknown field "branch"/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
