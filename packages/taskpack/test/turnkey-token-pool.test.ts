import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildCandidateTokenPool,
  compileDeclarativeTaskpack,
  DEFAULT_HOST_BUDGETS,
  DEFAULT_LOCAL_COMMAND_GATE_ENV,
  executeTurnkeyCycle,
  LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV,
  parsePiModelsJson,
  resolveTaskpackModelCandidates,
  runTurnkeyTaskpack,
  SecretScrubber,
  selectHealthyModelCandidate,
  serializePrettyYaml,
  stageCompiledInstructionResources,
  startLocalCommandGateServer,
  validateTaskpackV2Manifest,
  type WrittenCompiledTaskpack,
} from '../src/index.js';

function initGitRepo(repoRoot: string): string {
  spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Loopwright Test'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@loopwright.invalid'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoRoot, stdio: 'ignore' });
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
}

function sseToolCall(model: string, id: string, name: string, args: Record<string, unknown>): string {
  return [
    `data: ${JSON.stringify({
      id: `chatcmpl-${id}`,
      model,
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      }],
    })}`,
    '',
    `data: ${JSON.stringify({
      id: `chatcmpl-${id}`,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    })}`,
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
}

function sseStop(model: string, text: string): string {
  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl-final',
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    })}`,
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
}

describe('turnkey unified startup probe + mid-run hot token failover', () => {
  it('seeds startup probe failures onto cooldown and hot-rotates mid-session on HTTP 402 without aborting the turn', async () => {
    const base = await realpath(tmpdir());
    const holder = await mkdtemp(join(base, 'lw-tp-token-pool-'));
    const tok0 = 'sk-startup-exhausted-000000000000';
    const tok1 = 'sk-midrun-exhausted-111111111111';
    const tok2 = 'sk-healthy-backup---222222222222';
    const observedStreamAuth: string[] = [];
    let tok1StreamCalls = 0;
    let tok2StreamCalls = 0;

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const auth = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : '';
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(bodyText) as { stream?: boolean };

        if (parsed.stream === false) {
          if (auth === `Bearer ${tok0}`) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: '1113', message: 'Insufficient balance or no resource package' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
          return;
        }

        observedStreamAuth.push(auth);
        if (auth === `Bearer ${tok1}`) {
          tok1StreamCalls += 1;
          if (tok1StreamCalls === 1) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(sseToolCall('mock-model', 'call-0', 'write', {
              path: 'src/app.txt',
              content: 'updated-after-failover\n',
            }));
            return;
          }
          res.writeHead(402, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Payment required' } }));
          return;
        }

        if (auth === `Bearer ${tok2}`) {
          tok2StreamCalls += 1;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (tok2StreamCalls === 1) {
            res.end(sseToolCall('mock-model', 'call-tok2-0', 'write', {
              path: 'src/app.txt',
              content: 'updated-after-failover\n',
            }));
          } else {
            res.end(sseStop('mock-model', JSON.stringify({
              version: 1,
              status: 'completed',
              checks: [],
              reason: 'completed cleanly after hot token failover',
            })));
          }
          return;
        }

        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unexpected token' } }));
      });
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as { port: number }).port;
    let gateServer: Awaited<ReturnType<typeof startLocalCommandGateServer>> | undefined;

    try {
      const repoRoot = join(holder, 'repo');
      const runRoot = join(holder, 'runs');
      await mkdir(join(repoRoot, 'src'), { recursive: true });
      await mkdir(join(repoRoot, '.loopwright', 'checks'), { recursive: true });
      await mkdir(runRoot, { recursive: true, mode: 0o700 });
      await chmod(runRoot, 0o700);
      await writeFile(join(repoRoot, 'src', 'app.txt'), 'initial\n', 'utf8');
      await writeFile(
        join(repoRoot, '.loopwright', 'checks', 'verify.sh'),
        [
          '#!/bin/sh',
          'set -eu',
          'grep -q "updated-after-failover" "$LOOPWRIGHT_CANDIDATE_DIR/src/app.txt"',
          'printf \'{"detail":"verified"}\\n\' > "$LOOPWRIGHT_CHECK_OUT"',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );

      const modelsJsonPath = join(holder, 'models.json');
      const modelsJsonBytes = Buffer.from(JSON.stringify({
        providers: {
          'local-oai': {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: 'POOL_PROVIDER_KEY',
            models: [{ id: 'mock-model', contextWindow: 64_000, maxTokens: 4_096, reasoning: false }],
          },
        },
      }), 'utf8');
      await writeFile(modelsJsonPath, modelsJsonBytes);

      const manifestRaw = {
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'token-pool-turnkey' },
        spec: {
          goal: { candidate: 'Update src/app.txt', noChange: 'Verify' },
          scope: { writable: ['src/**'], protected: [] },
          models: [{ provider: 'local-oai', id: 'mock-model', apiKeyEnv: 'POOL_PROVIDER_KEY' }],
          verification: {
            localChecks: [
              {
                id: 'verify-cmd',
                implementation: 'command.v1',
                parameters: { script: '.loopwright/checks/verify.sh', timeoutSeconds: 20 },
              },
            ],
            externalGates: [],
          },
        },
      };
      await writeFile(join(repoRoot, '.loopwright', 'taskpack.yaml'), serializePrettyYaml(manifestRaw), 'utf8');
      const baseRev = initGitRepo(repoRoot);

      const scrubber = new SecretScrubber();
      const modelsConfig = parsePiModelsJson(modelsJsonBytes);
      const manifest = validateTaskpackV2Manifest(manifestRaw);

      const runtimeEnv: NodeJS.ProcessEnv = {
        ...process.env,
        POOL_PROVIDER_KEY: `${tok0},${tok1},${tok2}`,
      };
      const baseBindings = {
        mode: 'candidate' as const,
        repository: 'local/repo',
        repositoryRoot: repoRoot,
        baseRevision: baseRev,
        sourceRevision: baseRev,
        budgets: DEFAULT_HOST_BUDGETS,
        modelsJsonPath,
        modelsConfig,
        hostPolicy: { policyProfile: 'local' as const, allowPrivileged: false, allowWorkflowWrites: false },
        scrubber,
      };
      const candidates = resolveTaskpackModelCandidates(manifest, baseBindings, {
        modelsConfig,
        env: runtimeEnv,
        scrubber,
      });
      assert.equal(candidates.length, 3);

      const selected = await selectHealthyModelCandidate(candidates, { scrubber });
      assert.equal(selected.index, 1);
      assert.equal(selected.attempts[0]?.reason, 'http_400_1113');

      const tokenPool = buildCandidateTokenPool(candidates, selected.index, {
        probeAttempts: selected.attempts,
        scrubber,
      });
      assert.ok(tokenPool);
      assert.equal(tokenPool.activeSlot, 1);
      assert.equal(tokenPool.getSnapshot().slots[0]?.healthy, false);

      const compileBindings = {
        ...baseBindings,
        candidateIndex: selected.selected.manifestIndex,
        credentialEnvMap: {
          provider: selected.selected.providerEnvName,
          localCommandGate: DEFAULT_LOCAL_COMMAND_GATE_ENV,
        },
      };
      const preview = await compileDeclarativeTaskpack(manifest, compileBindings);
      gateServer = await startLocalCommandGateServer({
        runRoot,
        repositoryRoot: repoRoot,
        gates: preview.localCommandGates ?? [],
        hostPolicy: { policyProfile: 'local', allowPrivileged: false, allowWorkflowWrites: false },
        runtimeEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      });
      const compiled = await compileDeclarativeTaskpack(manifest, {
        ...compileBindings,
        gateEndpoints: [gateServer.endpointPlan],
      });

      const trustedDirectory = join(runRoot, 'trusted');
      const registryDirectory = join(trustedDirectory, 'registry');
      const configDirectory = join(trustedDirectory, 'config');
      await mkdir(registryDirectory, { recursive: true, mode: 0o700 });
      await mkdir(configDirectory, { recursive: true, mode: 0o700 });
      if (compiled.instructionResources !== undefined && compiled.instructionResources.length > 0) {
        await stageCompiledInstructionResources(registryDirectory, compiled.instructionResources);
      }
      const registryPath = join(registryDirectory, 'registry.yaml');
      const configPath = join(configDirectory, 'config.yaml');
      const configBytes = Buffer.from(serializePrettyYaml(compiled.config), 'utf8');
      await writeFile(registryPath, compiled.registryBytes, { mode: 0o600 });
      await writeFile(configPath, configBytes, { mode: 0o600 });

      const written: WrittenCompiledTaskpack = {
        ...compiled,
        configBytes,
        trustedDirectory,
        registryPath,
        configPath,
      };

      const logs: string[] = [];
      const summary = await executeTurnkeyCycle({
        runId: 'pool-hot-failover',
        attemptSeq: 0,
        repositoryRoot: repoRoot,
        taskpack: written,
        runtimeEnv,
        ephemeralEnv: {
          [LOOPWRIGHT_ACTIVE_PROVIDER_TOKEN_ENV]: selected.selected.token!,
          [DEFAULT_LOCAL_COMMAND_GATE_ENV]: gateServer.signingSecret,
        },
        tokenPool,
        scrubber,
        onLog: line => logs.push(line),
      });

      assert.equal(summary.ok, true, `expected turnkey cycle to succeed after mid-run failover, got ${summary.detail}`);
      assert.equal(summary.status, 'completed');
      assert.deepEqual(observedStreamAuth, [
        `Bearer ${tok1}`,
        `Bearer ${tok1}`,
        `Bearer ${tok2}`,
        `Bearer ${tok2}`,
      ]);
      assert.equal(tokenPool.activeSlot, 2);
      assert.equal(tokenPool.getSnapshot().slots[0]?.healthy, false);
      assert.equal(tokenPool.getSnapshot().slots[1]?.healthy, false);
      assert.equal(tokenPool.getSnapshot().slots[2]?.healthy, true);

      assert.ok(logs.some(line => line.includes('token-pool: rotated local-oai slot #1 -> #2')));
      const allLogs = logs.join('\n');
      for (const secret of [tok0, tok1, tok2]) {
        assert.equal(allLogs.includes(secret), false, 'logs must never leak token material');
        assert.equal(scrubber.containsSecret(secret), true);
      }

      // Also verify runTurnkeyTaskpack wires startup probe + buildCandidateTokenPool + manifestIndex end-to-end
      tok1StreamCalls = 0;
      tok2StreamCalls = 0;
      observedStreamAuth.length = 0;
      const turnkeyLogs: string[] = [];
      const turnkeyRes = await runTurnkeyTaskpack({
        taskpackPath: join(repoRoot, '.loopwright', 'taskpack.yaml'),
        repositoryRoot: repoRoot,
        runRoot: join(holder, 'runs-e2e'),
        runId: 'turnkey-e2e-pool',
        baseRevision: baseRev,
        modelsJsonPath,
        runtimeEnv,
        onLog: line => turnkeyLogs.push(line),
      });
      assert.equal(turnkeyRes.kind, 'completed', `runTurnkeyTaskpack failed: ${turnkeyRes.detail}`);
      assert.deepEqual(observedStreamAuth, [
        `Bearer ${tok1}`,
        `Bearer ${tok1}`,
        `Bearer ${tok2}`,
        `Bearer ${tok2}`,
      ]);
      assert.ok(turnkeyLogs.some(line => line.includes('token-pool: rotated local-oai slot #1 -> #2')));
    } finally {
      await gateServer?.close().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      await rm(holder, { recursive: true, force: true });
    }
  });
});
